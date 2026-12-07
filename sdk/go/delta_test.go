package flagship

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
	"testing"
	"time"
)

// clone copies a fixture, so the server can keep every version it served.
func (f *fixture) clone() *fixture {
	c := &fixture{version: f.version, flags: map[string]string{}, segments: map[string]string{}}
	for k, v := range f.flags {
		c.flags[k] = v
	}
	for k, v := range f.segments {
		c.segments[k] = v
	}
	return c
}

func diffEntries(before, after map[string]string) map[string]string {
	out := map[string]string{}
	for k, v := range after {
		if before[k] != v {
			out[k] = v
		}
	}
	for k := range before {
		if _, ok := after[k]; !ok {
			out[k] = "null"
		}
	}
	return out
}

// deltaBody is what the server sends for ?since=<from.version>.
func deltaBody(from, to *fixture) string {
	return fmt.Sprintf(`{"environment":"test","from":%d,"version":%d,"flags":%s,"segments":%s,"checksum":%q}`,
		from.version, to.version, object(diffEntries(from.flags, to.flags)),
		object(diffEntries(from.segments, to.segments)), to.checksum())
}

// history serves fixtures by version and answers ?since= from them, with
// an optional rewrite of every delta body.
type history struct {
	s        *fakeServer
	versions map[int64]*fixture
	current  *fixture
	mangle   func(string) string
}

func newHistory(s *fakeServer, f *fixture) *history {
	h := &history{s: s, versions: map[int64]*fixture{}}
	h.publish(f)
	s.set(func(s *fakeServer) {
		s.deltaFor = func(since string) string {
			n, err := strconv.ParseInt(since, 10, 64)
			from, ok := h.versions[n]
			if err != nil || !ok {
				return ""
			}
			body := deltaBody(from, h.current)
			if h.mangle != nil {
				body = h.mangle(body)
			}
			return body
		}
	})
	return h
}

// publish makes f the current version. The server's lock guards the history.
func (h *history) publish(f *fixture) {
	c := f.clone()
	h.s.set(func(s *fakeServer) {
		h.versions[c.version] = c
		h.current = c
		s.ruleset, s.etag = c.body(true), fmt.Sprintf(`"test-%d"`, c.version)
	})
}

func (s *fakeServer) urls() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.pollURLs...)
}

func pollingConfig(s *fakeServer) Config {
	cfg := testConfig(s)
	cfg.DisableStreaming = true
	cfg.PollInterval = 20 * time.Millisecond
	return cfg
}

func TestPollsWithDeltas(t *testing.T) {
	s := newFakeServer(t)
	f := newFixture(10, map[string]string{"a": boolFlag("a", true), "b": boolFlag("b", true), "old": boolFlag("old", true)})
	h := newHistory(s, f)
	c := start(t, pollingConfig(s))
	r := record(c)
	ready(t, c)

	f.flags["a"] = boolFlag("a", false)
	delete(f.flags, "old")
	f.flags["new"] = splitFlag("new")
	f.segments["beta"] = segmentOf("beta", "user-1")
	f.version = 13
	h.publish(f)
	waitFor(t, "the delta", func() bool { return c.Version() == 13 })

	urls := s.urls()
	if urls[0] != "/sdk/v1/ruleset" {
		t.Fatalf("first poll %q", urls[0])
	}
	found := false
	for _, u := range urls {
		found = found || u == "/sdk/v1/ruleset?since=10"
	}
	if !found {
		t.Fatalf("no delta request in %v", urls)
	}
	if c.Deltas() != 1 || c.Resyncs() != 0 {
		t.Fatalf("deltas %d resyncs %d", c.Deltas(), c.Resyncs())
	}
	if c.Checksum() != f.checksum() {
		t.Fatalf("checksum %s, want %s", c.Checksum(), f.checksum())
	}
	if c.BoolVariation("a", user, true) {
		t.Fatal("a should be off")
	}
	rs := c.Ruleset()
	if got := strings.Join(rs.flagOrder, ","); got != "a,b,new" || len(rs.Flags) != 3 || len(rs.Segments) != 1 {
		t.Fatalf("flag keys %s, %d flags, %d segments", got, len(rs.Flags), len(rs.Segments))
	}
	ch := r.changeList()
	if len(ch) != 1 || strings.Join(ch[0].Flags, ",") != "a,new,old" ||
		strings.Join(ch[0].Segments, ",") != "beta" || ch[0].Version != 13 {
		t.Fatalf("changes %+v", ch)
	}
	// Current now: the next polls ask from 13 and get 304s.
	waitFor(t, "a poll from 13", func() bool {
		u := s.urls()
		return u[len(u)-1] == "/sdk/v1/ruleset?since=13"
	})
	if c.Deltas() != 1 {
		t.Fatalf("deltas %d after 304s", c.Deltas())
	}
}

func TestEmptyDeltaMovesTheVersionQuietly(t *testing.T) {
	s := newFakeServer(t)
	f := newFixture(1, map[string]string{"a": boolFlag("a", true)})
	h := newHistory(s, f)
	c := start(t, pollingConfig(s))
	r := record(c)
	ready(t, c)
	// Changed and changed back: the delta lists a with the value it already has.
	f.version = 3
	h.mangle = func(body string) string {
		return strings.Replace(body, `"flags":{}`, `"flags":{"a":`+boolFlag("a", true)+`}`, 1)
	}
	h.publish(f)
	waitFor(t, "version 3", func() bool { return c.Version() == 3 })
	if c.Deltas() != 1 || len(r.changeList()) != 0 {
		t.Fatalf("deltas %d changes %+v", c.Deltas(), r.changeList())
	}
}

func TestRefusedDeltaFallsBackInTheSamePoll(t *testing.T) {
	cases := map[string]func(string) string{
		"wrong checksum": func(b string) string {
			i := strings.Index(b, `"checksum":"`) + len(`"checksum":"`)
			return b[:i] + strings.Repeat("e", 64) + b[i+64:]
		},
		"another start":       func(b string) string { return strings.Replace(b, `"from":1,`, `"from":0,`, 1) },
		"another environment": func(b string) string { return strings.Replace(b, `"environment":"test"`, `"environment":"x"`, 1) },
		"invalid flag":        func(b string) string { return strings.Replace(b, `"flags":{`, `"flags":{"z":{"key":"z"},`, 1) },
		"flag under another key": func(b string) string {
			return strings.Replace(b, `"flags":{`, `"flags":{"z":`+boolFlag("y", true)+`,`, 1)
		},
		"bad key":         func(b string) string { return strings.Replace(b, `"flags":{`, `"flags":{"no spaces":null,`, 1) },
		"not an object":   func(string) string { return `[1,2]` },
		"fractional from": func(b string) string { return strings.Replace(b, `"from":1,`, `"from":1.5,`, 1) },
		"short checksum": func(b string) string {
			i := strings.Index(b, `"checksum":"`) + len(`"checksum":"`)
			return b[:i] + "abc" + b[i+64:]
		},
	}
	for name, mangle := range cases {
		t.Run(name, func(t *testing.T) {
			s := newFakeServer(t)
			f := newFixture(1, map[string]string{"a": boolFlag("a", true)})
			h := newHistory(s, f)
			c := start(t, pollingConfig(s))
			r := record(c)
			ready(t, c)
			h.mangle = mangle
			f.flags["a"] = boolFlag("a", false)
			f.version = 2
			h.publish(f)
			waitFor(t, "version 2", func() bool { return c.Version() == 2 })
			urls := s.urls()
			at := -1
			for i, u := range urls {
				if u == "/sdk/v1/ruleset?since=1" {
					at = i
					break
				}
			}
			if at < 0 || at+1 >= len(urls) || urls[at+1] != "/sdk/v1/ruleset" {
				t.Fatalf("polls %v", urls)
			}
			s.mu.Lock()
			inm := s.pollHeaders[at+1].Get("If-None-Match")
			s.mu.Unlock()
			if inm != "" {
				t.Fatalf("the fallback sent If-None-Match %q", inm)
			}
			if c.Resyncs() != 1 || c.Deltas() != 0 {
				t.Fatalf("resyncs %d deltas %d", c.Resyncs(), c.Deltas())
			}
			var ce *ChecksumError
			if errs := r.errorList(); len(errs) == 0 || !errors.As(errs[0], &ce) {
				t.Fatalf("errors %v", errs)
			}
			if c.Checksum() != f.checksum() || c.BoolVariation("a", user, true) {
				t.Fatal("the whole ruleset was not taken")
			}
			if c.Status() != StatusReady {
				t.Fatalf("status %s", c.Status())
			}
		})
	}
}

func TestDeltaAndFallbackBothFailingKeepsTheRuleset(t *testing.T) {
	s := newFakeServer(t)
	f := newFixture(1, map[string]string{"a": boolFlag("a", true)})
	h := newHistory(s, f)
	c := start(t, pollingConfig(s))
	ready(t, c)
	h.mangle = func(b string) string { return strings.Replace(b, `"from":1,`, `"from":0,`, 1) }
	f.flags["a"] = boolFlag("a", false)
	f.version = 2
	h.publish(f)
	// The whole ruleset is tampered with too.
	s.set(func(s *fakeServer) { s.ruleset = strings.Replace(s.ruleset, `"salt":"a"`, `"salt":"z"`, 1) })
	waitFor(t, "two resyncs", func() bool { return c.Resyncs() >= 2 })
	waitFor(t, "stale", func() bool { return c.Status() == StatusStale })
	if c.Version() != 1 || !c.BoolVariation("a", user, false) {
		t.Fatal("a refused update replaced the ruleset")
	}
	h.mangle = nil
	h.publish(f)
	waitFor(t, "version 2", func() bool { return c.Version() == 2 })
	waitFor(t, "ready", func() bool { return c.Status() == StatusReady })
}

func TestPrunedHistoryAndOldServersGetTheWholeRuleset(t *testing.T) {
	s := newFakeServer(t)
	f := newFixture(1, map[string]string{"a": boolFlag("a", true)})
	h := newHistory(s, f)
	c := start(t, pollingConfig(s))
	ready(t, c)
	// The server no longer has version 1's history.
	s.set(func(s *fakeServer) { delete(h.versions, 1) })
	f.flags["a"] = boolFlag("a", false)
	f.version = 2
	h.publish(f)
	waitFor(t, "version 2", func() bool { return c.Version() == 2 })
	// A server from before deltas ignores since and sends no header.
	s.set(func(s *fakeServer) { s.deltaFor = nil })
	f.version = 3
	h.publish(f)
	waitFor(t, "version 3", func() bool { return c.Version() == 3 })
	if c.Deltas() != 0 || c.Resyncs() != 0 || c.Checksum() != f.checksum() {
		t.Fatalf("deltas %d resyncs %d", c.Deltas(), c.Resyncs())
	}
}
