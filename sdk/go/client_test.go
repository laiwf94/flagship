package flagship

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// --- Rulesets with real checksums ---

func boolFlag(key string, on bool) string {
	serve := "off"
	if on {
		serve = "on"
	}
	return fmt.Sprintf(`{"key":%q,"type":"boolean","variants":[{"key":"on","value":true},{"key":"off","value":false}],`+
		`"enabled":true,"offVariant":"off","prerequisites":[],"rules":[],"fallthrough":{"variant":%q},`+
		`"salt":%q,"clientSide":false,"version":1}`, key, serve, key)
}

func splitFlag(key string) string {
	return fmt.Sprintf(`{"key":%q,"type":"string","variants":[{"key":"a","value":"A"},{"key":"b","value":"B"}],`+
		`"enabled":true,"offVariant":"a","prerequisites":[],"rules":[],`+
		`"fallthrough":{"rollout":{"variants":[{"variant":"a","weight":50000},{"variant":"b","weight":50000}]}},`+
		`"salt":%q,"clientSide":false,"version":1}`, key, key)
}

func segmentRuleFlag(key, segment string) string {
	return fmt.Sprintf(`{"key":%q,"type":"boolean","variants":[{"key":"on","value":true},{"key":"off","value":false}],`+
		`"enabled":true,"offVariant":"off","prerequisites":[],`+
		`"rules":[{"id":"members","clauses":[{"operator":"inSegment","segments":[%q]}],"serve":{"variant":"on"}}],`+
		`"fallthrough":{"variant":"off"},"salt":%q,"clientSide":false,"version":1}`, key, segment, key)
}

func segmentOf(key string, included ...string) string {
	members, _ := json.Marshal(append([]string{}, included...))
	return fmt.Sprintf(`{"key":%q,"included":%s,"excluded":[],"rules":[],"version":1}`, key, members)
}

// fixture is the server's side of a ruleset: it renders snapshots and
// patches with the checksums the server would send.
type fixture struct {
	version  int64
	flags    map[string]string
	segments map[string]string
}

func newFixture(version int64, flags map[string]string) *fixture {
	if flags == nil {
		flags = map[string]string{}
	}
	return &fixture{version: version, flags: flags, segments: map[string]string{}}
}

func object(entries map[string]string) string {
	keys := make([]string, 0, len(entries))
	for k := range entries {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, len(keys))
	for i, k := range keys {
		parts[i] = fmt.Sprintf("%q:%s", k, entries[k])
	}
	return "{" + strings.Join(parts, ",") + "}"
}

func (f *fixture) body(checksum bool) string {
	base := fmt.Sprintf(`{"environment":"test","version":%d,"flags":%s,"segments":%s`,
		f.version, object(f.flags), object(f.segments))
	if !checksum {
		return base + "}"
	}
	sum, err := Checksum([]byte(base + "}"))
	if err != nil {
		panic(err)
	}
	return base + fmt.Sprintf(`,"checksum":%q}`, sum)
}

func (f *fixture) checksum() string {
	sum, err := Checksum([]byte(f.body(false)))
	if err != nil {
		panic(err)
	}
	return sum
}

// patch changes one entry ("" removes it), bumps the version and returns
// the SSE event the server would send.
func (f *fixture) patch(kind, key, value string) string {
	entries := f.flags
	if kind == "segment" {
		entries = f.segments
	}
	jsonValue := "null"
	if value == "" {
		delete(entries, key)
	} else {
		entries[key] = value
		jsonValue = value
	}
	f.version++
	return fmt.Sprintf("id: %d\nevent: patch\ndata: {\"kind\":%q,\"key\":%q,\"value\":%s,\"checksum\":%q}\n\n",
		f.version, kind, key, jsonValue, f.checksum())
}

func (f *fixture) put() string {
	return fmt.Sprintf("id: %d\nevent: put\ndata: %s\n\n", f.version, f.body(true))
}

// --- A fake flagship server ---

type streamConn struct {
	header http.Header
	out    chan string
	done   chan struct{}
	once   sync.Once
}

func (c *streamConn) send(s string) { c.out <- s }
func (c *streamConn) close()        { c.once.Do(func() { close(c.done) }) }

type fakeServer struct {
	*httptest.Server
	t       *testing.T
	streams chan *streamConn

	mu             sync.Mutex
	streamStatus   int
	streamRequests int
	ruleset        string
	etag           string
	rulesetStatus  int
	pollHeaders    []http.Header
	pollURLs       []string
	// deltaFor, when set, answers ?since=<version> with a delta body; ""
	// sends the whole ruleset (with x-flagship-ruleset: full) instead.
	deltaFor         func(since string) string
	eventStatuses    []int
	eventRetryAfter  string
	events           []eventBatch
	eventBodies      []int
	conns            []*streamConn
	streamRetryAfter string
	// heartbeats are the requests received; heartbeatStatus, when set,
	// answers instead of 202, and heartbeatAnswer is the 202 body.
	heartbeats      []heartbeatSeen
	heartbeatStatus int
	heartbeatAnswer string
	// catalogs are the context catalog requests received, answered in turn
	// by catalogAnswers and then with 202.
	catalogs       []catalogSeen
	catalogAnswers []catalogAnswer
	// segmentFiles are the membership files served by SHA-256, and
	// fileRequests the hashes asked for. fileAnswer, when set, answers a
	// request instead (returning true) and fileGate, when set, holds every
	// answer until it is closed.
	segmentFiles map[string][]byte
	fileRequests []string
	fileHeaders  []http.Header
	fileAnswer   func(w http.ResponseWriter, sha string, n int) bool
	fileGate     chan struct{}
}

type catalogSeen struct {
	header http.Header
	body   string
}

type catalogAnswer struct {
	status     int
	retryAfter string
}

type heartbeatSeen struct {
	header   http.Header
	instance heartbeatInstance
	raw      map[string]any
}

func newFakeServer(t *testing.T) *fakeServer {
	s := &fakeServer{t: t, streams: make(chan *streamConn, 64)}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /sdk/v1/stream", s.stream)
	mux.HandleFunc("GET /sdk/v1/ruleset", s.rulesetHandler)
	mux.HandleFunc("POST /sdk/v1/events", s.eventsHandler)
	mux.HandleFunc("POST /sdk/v1/heartbeat", s.heartbeatHandler)
	mux.HandleFunc("POST /sdk/v1/contexts", s.catalogHandler)
	mux.HandleFunc("GET /sdk/v1/segment-files/{sha}", s.segmentFileHandler)
	s.Server = httptest.NewServer(mux)
	t.Cleanup(func() {
		s.mu.Lock()
		for _, c := range s.conns {
			c.close()
		}
		s.mu.Unlock()
		s.Server.Close()
	})
	return s
}

func (s *fakeServer) stream(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	s.streamRequests++
	status, retry := s.streamStatus, s.streamRetryAfter
	c := &streamConn{header: r.Header.Clone(), out: make(chan string, 64), done: make(chan struct{})}
	if status == 0 {
		s.conns = append(s.conns, c)
	}
	s.mu.Unlock()
	if status != 0 {
		if retry != "" {
			w.Header().Set("Retry-After", retry)
		}
		w.WriteHeader(status)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte("retry: 2000\n\n"))
	w.(http.Flusher).Flush()
	s.streams <- c
	for {
		select {
		case m := <-c.out:
			_, _ = w.Write([]byte(m))
			w.(http.Flusher).Flush()
		case <-c.done:
			// send then close must deliver the message before the stream
			// ends, even when select picks done over a queued message.
			for {
				select {
				case m := <-c.out:
					_, _ = w.Write([]byte(m))
				default:
					w.(http.Flusher).Flush()
					return
				}
			}
		case <-r.Context().Done():
			return
		}
	}
}

func (s *fakeServer) rulesetHandler(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pollHeaders = append(s.pollHeaders, r.Header.Clone())
	s.pollURLs = append(s.pollURLs, r.URL.RequestURI())
	if s.rulesetStatus != 0 {
		w.WriteHeader(s.rulesetStatus)
		return
	}
	w.Header().Set("ETag", s.etag)
	if r.Header.Get("If-None-Match") == s.etag {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	if s.deltaFor != nil {
		if since := r.URL.Query().Get("since"); since != "" {
			if body := s.deltaFor(since); body != "" {
				w.Header().Set("X-Flagship-Ruleset", "delta")
				_, _ = w.Write([]byte(body))
				return
			}
		}
		w.Header().Set("X-Flagship-Ruleset", "full")
	}
	_, _ = w.Write([]byte(s.ruleset))
}

func (s *fakeServer) eventsHandler(w http.ResponseWriter, r *http.Request) {
	var b eventBatch
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&b); err != nil {
		s.t.Errorf("events body: %v", err)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	status := http.StatusAccepted
	if len(s.eventStatuses) > 0 {
		status, s.eventStatuses = s.eventStatuses[0], s.eventStatuses[1:]
	}
	if status == http.StatusAccepted {
		s.events = append(s.events, b)
		s.eventBodies = append(s.eventBodies, int(r.ContentLength))
	}
	if s.eventRetryAfter != "" {
		w.Header().Set("Retry-After", s.eventRetryAfter)
	}
	w.WriteHeader(status)
}

func (s *fakeServer) heartbeatHandler(w http.ResponseWriter, r *http.Request) {
	var raw struct {
		Instances []map[string]any `json:"instances"`
	}
	if err := json.NewDecoder(r.Body).Decode(&raw); err != nil || len(raw.Instances) != 1 {
		s.t.Errorf("heartbeat body: %v %v", err, raw)
		return
	}
	text, _ := json.Marshal(raw.Instances[0])
	var instance heartbeatInstance
	dec := json.NewDecoder(strings.NewReader(string(text)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&instance); err != nil {
		s.t.Errorf("heartbeat instance: %v", err)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.heartbeats = append(s.heartbeats, heartbeatSeen{header: r.Header.Clone(), instance: instance, raw: raw.Instances[0]})
	if s.heartbeatStatus != 0 {
		w.WriteHeader(s.heartbeatStatus)
		return
	}
	w.WriteHeader(http.StatusAccepted)
	answer := s.heartbeatAnswer
	if answer == "" {
		answer = `{"accepted":1,"intervalSeconds":60}`
	}
	_, _ = w.Write([]byte(answer))
}

func (s *fakeServer) catalogHandler(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.catalogs = append(s.catalogs, catalogSeen{header: r.Header.Clone(), body: string(body)})
	answer := catalogAnswer{status: http.StatusAccepted}
	if len(s.catalogAnswers) > 0 {
		answer, s.catalogAnswers = s.catalogAnswers[0], s.catalogAnswers[1:]
	}
	if answer.retryAfter != "" {
		w.Header().Set("Retry-After", answer.retryAfter)
	}
	w.WriteHeader(answer.status)
}

func (s *fakeServer) catalogBodies() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]string, len(s.catalogs))
	for i, c := range s.catalogs {
		out[i] = c.body
	}
	return out
}

func (s *fakeServer) beats() []heartbeatSeen {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]heartbeatSeen(nil), s.heartbeats...)
}

func (s *fakeServer) serve(f *fixture, etag string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ruleset, s.etag = f.body(true), etag
}

func (s *fakeServer) set(fn func(s *fakeServer)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	fn(s)
}

func (s *fakeServer) nextStream(t *testing.T) *streamConn {
	t.Helper()
	select {
	case c := <-s.streams:
		return c
	case <-time.After(5 * time.Second):
		t.Fatal("no stream connection")
		return nil
	}
}

func (s *fakeServer) noStream(t *testing.T, wait time.Duration) {
	t.Helper()
	select {
	case <-s.streams:
		t.Fatal("unexpected stream connection")
	case <-time.After(wait):
	}
}

// --- Helpers ---

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

type recorder struct {
	mu       sync.Mutex
	changes  []ChangeEvent
	statuses []Status
	errs     []error
}

func record(c *Client) *recorder {
	r := &recorder{}
	c.OnChange(func(e ChangeEvent) { r.mu.Lock(); r.changes = append(r.changes, e); r.mu.Unlock() })
	c.OnStatus(func(s Status) { r.mu.Lock(); r.statuses = append(r.statuses, s); r.mu.Unlock() })
	c.OnError(func(err error) { r.mu.Lock(); r.errs = append(r.errs, err); r.mu.Unlock() })
	return r
}

func (r *recorder) changeList() []ChangeEvent {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]ChangeEvent(nil), r.changes...)
}

func (r *recorder) errorList() []error {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]error(nil), r.errs...)
}

func (r *recorder) statusList() []Status {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]Status(nil), r.statuses...)
}

func testConfig(s *fakeServer) Config {
	return Config{
		SDKKey:            "fss_test",
		BaseURL:           s.URL + "/",
		PollInterval:      50 * time.Millisecond,
		RequestTimeout:    2 * time.Second,
		StreamIdleTimeout: 5 * time.Second,
		ReconnectInitial:  5 * time.Millisecond,
		ReconnectMax:      20 * time.Millisecond,
		FlushInterval:     time.Hour,
	}
}

func start(t *testing.T, cfg Config) *Client {
	t.Helper()
	c, err := NewClient(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		c.Close(ctx)
	})
	return c
}

func ready(t *testing.T, c *Client) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if !c.WaitForReady(ctx) {
		t.Fatal("client never became ready")
	}
}

var user = Context{"key": "user-1"}

// --- Tests ---

func TestNewClientChecksConfig(t *testing.T) {
	if _, err := NewClient(Config{SDKKey: "fsc_browser", BaseURL: "http://x"}); err == nil {
		t.Fatal("a client key was accepted")
	}
	if _, err := NewClient(Config{SDKKey: "fss_x", BaseURL: "ftp://x"}); err == nil {
		t.Fatal("a non-http base URL was accepted")
	}
}

func TestStreamPutPatchesAndResume(t *testing.T) {
	s := newFakeServer(t)
	f := newFixture(1, map[string]string{"a": boolFlag("a", true)})
	c := start(t, testConfig(s))
	r := record(c)
	if d := c.BoolDetail("a", user, false); d.ErrorCode != ErrorProviderNotReady || d.Value != false {
		t.Fatalf("before the first ruleset: %+v", d)
	}
	if c.Status() != StatusInitializing || c.Version() != -1 || c.Checksum() != "" || c.Ruleset() != nil {
		t.Fatal("a client with no ruleset reports one")
	}

	conn := s.nextStream(t)
	for k, want := range map[string]string{
		"Authorization": "Bearer fss_test", "Accept": "text/event-stream", "User-Agent": userAgent, "Last-Event-ID": "",
	} {
		if got := conn.header.Get(k); got != want {
			t.Errorf("%s: %q, want %q", k, got, want)
		}
	}
	conn.send(f.put())
	ready(t, c)
	if !c.BoolVariation("a", user, false) || c.Version() != 1 || c.Checksum() != f.checksum() {
		t.Fatalf("after the put: version %d checksum %s", c.Version(), c.Checksum())
	}
	waitFor(t, "ready", func() bool { return c.Status() == StatusReady })

	conn.send(f.patch("flag", "a", boolFlag("a", false)))
	waitFor(t, "the patch", func() bool { return !c.BoolVariation("a", user, true) })
	if c.Version() != 2 || c.Checksum() != f.checksum() {
		t.Fatalf("after the patch: version %d", c.Version())
	}
	if ch := r.changeList(); len(ch) != 1 || ch[0].Version != 2 || strings.Join(ch[0].Flags, ",") != "a" || len(ch[0].Segments) != 0 {
		t.Fatalf("changes: %+v", ch)
	}

	// The connection drops; the next one resumes after version 2.
	conn.close()
	conn = s.nextStream(t)
	if got := conn.header.Get("Last-Event-ID"); got != "2" {
		t.Fatalf("Last-Event-ID %q, want 2", got)
	}
	conn.send(f.patch("segment", "staff", segmentOf("staff", "user-1")) +
		f.patch("flag", "b", segmentRuleFlag("b", "staff")))
	waitFor(t, "the resumed patches", func() bool { return c.Version() == 4 })
	if d := c.BoolDetail("b", user, false); d.Value != true || d.Reason != ReasonTargetingMatch || d.RuleID != "members" {
		t.Fatalf("segment rule: %+v", d)
	}
	if got := strings.Join(c.Ruleset().keys(), ","); got != "a,b" {
		t.Fatalf("flag order %q", got)
	}
	conn.send(f.patch("flag", "b", ""))
	waitFor(t, "the removal", func() bool { return c.Version() == 5 })
	if d := c.BoolDetail("b", user, false); d.ErrorCode != ErrorFlagNotFound {
		t.Fatalf("removed flag: %+v", d)
	}
	if c.Checksum() != f.checksum() || c.Resyncs() != 0 || len(r.errorList()) != 0 {
		t.Fatalf("checksum %s, resyncs %d, errors %v", c.Checksum(), c.Resyncs(), r.errorList())
	}
}

func TestStreamBurstIsOneSwap(t *testing.T) {
	for _, tc := range []struct {
		maxBatch int
		swaps    int
	}{{0, 1}, {2, 3}} {
		t.Run(fmt.Sprintf("max %d", tc.maxBatch), func(t *testing.T) {
			s := newFakeServer(t)
			f := newFixture(1, map[string]string{"a": boolFlag("a", true)})
			cfg := testConfig(s)
			cfg.MaxStreamBatch = tc.maxBatch
			c := start(t, cfg)
			r := record(c)
			conn := s.nextStream(t)
			conn.send(f.put())
			ready(t, c)
			var burst strings.Builder
			for i := 0; i < 5; i++ {
				key := fmt.Sprintf("f%d", i)
				burst.WriteString(f.patch("flag", key, boolFlag(key, true)))
			}
			conn.send(burst.String())
			waitFor(t, "the burst", func() bool { return c.Version() == 6 })
			changes := r.changeList()
			if len(changes) != tc.swaps {
				t.Fatalf("%d change events, want %d: %+v", len(changes), tc.swaps, changes)
			}
			var flags []string
			for _, ch := range changes {
				flags = append(flags, ch.Flags...)
			}
			if strings.Join(flags, ",") != "f0,f1,f2,f3,f4" || changes[len(changes)-1].Version != 6 {
				t.Fatalf("changes %+v", changes)
			}
			if c.Checksum() != f.checksum() {
				t.Fatal("checksum after the burst")
			}
		})
	}
}

func TestPatchChecksumMismatchResyncs(t *testing.T) {
	s := newFakeServer(t)
	f := newFixture(1, map[string]string{"a": boolFlag("a", true)})
	c := start(t, testConfig(s))
	r := record(c)
	conn := s.nextStream(t)
	conn.send(f.put())
	ready(t, c)
	before := c.Checksum()

	// A patch whose checksum is wrong, then a good one in the same write:
	// neither may be applied, since the second builds on the first.
	wrong := regexp.MustCompile(`"checksum":"[0-9a-f]{64}"`)
	bad := wrong.ReplaceAllString(f.patch("flag", "a", boolFlag("a", false)), `"checksum":"`+strings.Repeat("1", 64)+`"`)
	conn.send(bad + f.patch("flag", "c", boolFlag("c", true)))
	next := s.nextStream(t)
	if got := next.header.Get("Last-Event-ID"); got != "" {
		t.Fatalf("resync resumed from %q", got)
	}
	if c.Resyncs() != 1 || !c.BoolVariation("a", user, false) || c.Checksum() != before || c.Version() != 1 {
		t.Fatalf("after a bad patch: resyncs %d version %d", c.Resyncs(), c.Version())
	}
	if d := c.BoolDetail("c", user, false); d.ErrorCode != ErrorFlagNotFound {
		t.Fatal("a patch after the bad one was applied")
	}
	var ce *ChecksumError
	if errs := r.errorList(); len(errs) != 1 || !errors.As(errs[0], &ce) {
		t.Fatalf("errors %v", errs)
	}

	// The full snapshot that follows puts things right.
	next.send(f.put())
	waitFor(t, "the snapshot", func() bool { return c.Version() == f.version })
	if c.Checksum() != f.checksum() || c.BoolVariation("a", user, true) {
		t.Fatal("snapshot after resync")
	}
	if ch := r.changeList(); len(ch) != 1 || strings.Join(ch[0].Flags, ",") != "a,c" {
		t.Fatalf("changes %+v", ch)
	}

	// An invalid patch is a resync too, and so is a snapshot that fails its checksum.
	f.version++
	next.send(fmt.Sprintf("id: %d\nevent: patch\ndata: {\"kind\":\"flag\",\"key\":\"a\",\"value\":{\"key\":\"a\"}}\n\n", f.version))
	third := s.nextStream(t)
	if c.Resyncs() != 2 || third.header.Get("Last-Event-ID") != "" {
		t.Fatalf("invalid patch: resyncs %d", c.Resyncs())
	}
	f.flags["a"] = boolFlag("a", true)
	tampered := strings.Replace(f.put(), `"fallthrough":{"variant":"on"}`, `"fallthrough":{"variant":"off"}`, 1)
	third.send(tampered)
	s.nextStream(t)
	if c.Resyncs() != 3 || c.BoolVariation("a", user, true) {
		t.Fatalf("tampered snapshot: resyncs %d", c.Resyncs())
	}
}

func TestInvalidSnapshotKeepsStream(t *testing.T) {
	s := newFakeServer(t)
	f := newFixture(1, map[string]string{"a": boolFlag("a", true)})
	c := start(t, testConfig(s))
	r := record(c)
	conn := s.nextStream(t)
	conn.send("id: 1\nevent: put\ndata: {\"environment\":\"x\"}\n\nevent: put\ndata: not json\n\nevent: other\ndata: {}\n\n" +
		"id: x\nevent: patch\ndata: {}\n\n" + f.put())
	ready(t, c)
	if c.Resyncs() != 0 || len(r.errorList()) != 1 || c.Version() != 1 {
		t.Fatalf("resyncs %d errors %v", c.Resyncs(), r.errorList())
	}
	// A patch for an unknown kind is skipped, and its id still counts.
	conn.send("id: 2\nevent: patch\ndata: {\"kind\":\"widget\",\"key\":\"a\",\"value\":null}\n\n")
	conn.close()
	if got := s.nextStream(t).header.Get("Last-Event-ID"); got != "2" {
		t.Fatalf("Last-Event-ID %q", got)
	}
}

func TestPollsWhileStreamIsDown(t *testing.T) {
	s := newFakeServer(t)
	s.set(func(s *fakeServer) { s.streamStatus = http.StatusServiceUnavailable })
	f := newFixture(7, map[string]string{"a": boolFlag("a", true)})
	s.serve(f, `"test-7"`)
	c := start(t, testConfig(s))
	r := record(c)
	ready(t, c)
	if c.Version() != 7 || c.Status() != StatusReady {
		t.Fatalf("version %d status %s", c.Version(), c.Status())
	}
	waitFor(t, "a conditional poll", func() bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		n := len(s.pollHeaders)
		return n >= 2 && s.pollHeaders[n-1].Get("If-None-Match") == `"test-7"`
	})
	if c.Status() != StatusReady {
		t.Fatal("a 304 is a successful poll")
	}
	// A new version arrives by polling.
	f.flags["a"] = boolFlag("a", false)
	f.version = 8
	s.serve(f, `"test-8"`)
	waitFor(t, "the polled change", func() bool { return c.Version() == 8 })
	if ch := r.changeList(); len(ch) != 1 || ch[0].Flags[0] != "a" {
		t.Fatalf("changes %+v", ch)
	}
	// The server fails: the ruleset stays, the status goes stale.
	s.set(func(s *fakeServer) { s.rulesetStatus = http.StatusInternalServerError })
	waitFor(t, "stale", func() bool { return c.Status() == StatusStale })
	if c.BoolVariation("a", user, true) {
		t.Fatal("a stale client must keep its ruleset")
	}
	// Then the stream comes back.
	s.set(func(s *fakeServer) { s.streamStatus = 0 })
	conn := s.nextStream(t)
	if conn.header.Get("Last-Event-ID") != "" {
		t.Fatal("a polled ruleset has no stream position")
	}
	// Listeners run after the status changes, so wait for the event too.
	waitFor(t, "ready on the stream", func() bool {
		st := r.statusList()
		return c.Status() == StatusReady && len(st) > 0 && st[len(st)-1] == StatusReady
	})
	// NewClient starts polling at once, so the first ready can come before
	// record subscribes; it was checked through Status() above. What must be
	// seen is the client going stale and then ready again.
	st := r.statusList()
	stale := slices.Index(st, StatusStale)
	if stale < 0 || !slices.Contains(st[stale+1:], StatusReady) || slices.Contains(st[:stale], StatusStale) {
		t.Fatalf("statuses %v", st)
	}
	if stale > 0 && st[0] != StatusReady {
		t.Fatalf("statuses %v", st)
	}
}

func TestStreamHonoursRetryAfter(t *testing.T) {
	s := newFakeServer(t)
	s.set(func(s *fakeServer) { s.streamStatus = http.StatusTooManyRequests; s.streamRetryAfter = "1" })
	s.serve(newFixture(1, nil), `"e-1"`)
	c := start(t, testConfig(s))
	ready(t, c)
	time.Sleep(300 * time.Millisecond)
	s.mu.Lock()
	n := s.streamRequests
	s.mu.Unlock()
	if n != 1 {
		t.Fatalf("%d stream requests within the Retry-After", n)
	}
}

func TestPollingOnly(t *testing.T) {
	s := newFakeServer(t)
	f := newFixture(1, map[string]string{"a": boolFlag("a", true)})
	s.serve(f, `"e-1"`)
	cfg := testConfig(s)
	cfg.DisableStreaming = true
	c := start(t, cfg)
	ready(t, c)
	f.flags["b"] = splitFlag("b")
	f.version = 2
	s.serve(f, `"e-2"`)
	waitFor(t, "the second version", func() bool { return c.Version() == 2 })
	s.noStream(t, 20*time.Millisecond)
	// A ruleset that fails its checksum is refused and the ETag forgotten.
	s.set(func(s *fakeServer) {
		s.ruleset = strings.Replace(s.ruleset, `"version":2`, `"version":3`, 1)
		s.ruleset = strings.Replace(s.ruleset, `"value":"A"`, `"value":"Z"`, 1)
		s.etag = `"e-3"`
	})
	waitFor(t, "a resync", func() bool { return c.Resyncs() > 0 })
	if c.Version() != 2 {
		t.Fatal("a tampered ruleset was taken")
	}
}

func TestAuthErrorStopsSyncing(t *testing.T) {
	for _, streaming := range []bool{true, false} {
		t.Run(fmt.Sprintf("streaming %v", streaming), func(t *testing.T) {
			s := newFakeServer(t)
			s.set(func(s *fakeServer) {
				s.streamStatus = http.StatusUnauthorized
				s.rulesetStatus = http.StatusForbidden
			})
			cfg := testConfig(s)
			cfg.DisableStreaming = !streaming
			c := start(t, cfg)
			r := record(c)
			waitFor(t, "the auth error", func() bool { return len(r.errorList()) > 0 })
			time.Sleep(100 * time.Millisecond)
			s.mu.Lock()
			requests := s.streamRequests + len(s.pollHeaders)
			s.mu.Unlock()
			var ae *AuthError
			if errs := r.errorList(); len(errs) != 1 || !errors.As(errs[0], &ae) || requests != 1 {
				t.Fatalf("errors %v after %d requests", errs, requests)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
			defer cancel()
			if c.WaitForReady(ctx) || c.Status() != StatusInitializing {
				t.Fatal("ready without a ruleset")
			}
		})
	}
}

func TestSilentStreamIsReopened(t *testing.T) {
	s := newFakeServer(t)
	f := newFixture(3, nil)
	cfg := testConfig(s)
	cfg.StreamIdleTimeout = 300 * time.Millisecond
	c := start(t, cfg)
	conn := s.nextStream(t)
	conn.send(f.put())
	ready(t, c)
	// Pings keep it open past the timeout.
	for i := 0; i < 8; i++ {
		time.Sleep(50 * time.Millisecond)
		conn.send(": ping\n\n")
	}
	if len(s.streams) != 0 {
		t.Fatal("reconnected although pings arrived")
	}
	next := s.nextStream(t)
	if got := next.header.Get("Last-Event-ID"); got != "3" {
		t.Fatalf("Last-Event-ID %q", got)
	}
}

func TestOversizedLineEndsStream(t *testing.T) {
	s := newFakeServer(t)
	cfg := testConfig(s)
	cfg.MaxMessageBytes = 1024
	start(t, cfg)
	conn := s.nextStream(t)
	conn.send("data: " + strings.Repeat("x", 2048))
	s.nextStream(t)
}

func TestConformanceChecksumsOverStream(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "packages", "conformance", "cases", "checksums.json"))
	if err != nil {
		t.Fatal(err)
	}
	var cases struct {
		Ruleset  json.RawMessage `json:"ruleset"`
		Checksum string          `json:"checksum"`
		Patches  []struct {
			Version  int64           `json:"version"`
			Kind     string          `json:"kind"`
			Key      string          `json:"key"`
			Value    json.RawMessage `json:"value"`
			Checksum string          `json:"checksum"`
		} `json:"patches"`
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	s := newFakeServer(t)
	c := start(t, testConfig(s))
	conn := s.nextStream(t)
	put := strings.Replace(string(cases.Ruleset), "\n", "", -1)
	put = put[:strings.LastIndex(put, "}")] + fmt.Sprintf(`,"checksum":%q}`, cases.Checksum)
	conn.send("id: 40\nevent: put\ndata: " + put + "\n\n")
	ready(t, c)
	if c.Checksum() != cases.Checksum {
		t.Fatalf("checksum %s", c.Checksum())
	}
	for _, p := range cases.Patches {
		value := strings.Replace(string(p.Value), "\n", "", -1)
		conn.send(fmt.Sprintf("id: %d\nevent: patch\ndata: {\"kind\":%q,\"key\":%q,\"value\":%s,\"checksum\":%q}\n\n",
			p.Version, p.Kind, p.Key, value, p.Checksum))
		waitFor(t, fmt.Sprintf("version %d", p.Version), func() bool { return c.Version() == p.Version })
		if c.Checksum() != p.Checksum {
			t.Fatalf("after version %d: %s, want %s", p.Version, c.Checksum(), p.Checksum)
		}
	}
	if c.Resyncs() != 0 {
		t.Fatal("a conformance patch failed its checksum")
	}
}

func TestTypedVariations(t *testing.T) {
	s := newFakeServer(t)
	f := newFixture(1, map[string]string{
		"a": boolFlag("a", true),
		"s": splitFlag("s"),
		"n": `{"key":"n","type":"number","variants":[{"key":"low","value":1.5},{"key":"high","value":10}],` +
			`"enabled":true,"offVariant":"low","prerequisites":[],"rules":[],"fallthrough":{"variant":"high"},` +
			`"salt":"n","clientSide":false,"version":1}`,
		"j": `{"key":"j","type":"json","variants":[{"key":"x","value":{"limit":3,"tags":["a"]}},{"key":"y","value":null}],` +
			`"enabled":true,"offVariant":"y","prerequisites":[],"rules":[],"fallthrough":{"variant":"x"},` +
			`"salt":"j","clientSide":false,"version":1}`,
	})
	c := start(t, testConfig(s))
	s.nextStream(t).send(f.put())
	ready(t, c)
	if v := c.NumberVariation("n", user, 0); v != 10 {
		t.Errorf("number %v", v)
	}
	if v := c.StringVariation("s", user, ""); v != "A" && v != "B" {
		t.Errorf("string %q", v)
	}
	if v, ok := c.JSONVariation("j", user, nil).(map[string]any); !ok || v["limit"] != 3.0 {
		t.Errorf("json %#v", v)
	}
	if v := c.JSONVariation("missing", user, "dflt"); v != "dflt" {
		t.Errorf("missing json %#v", v)
	}
	if d := c.StringDetail("a", user, "x"); d.Value != "x" || d.ErrorCode != ErrorTypeMismatch || d.Reason != ReasonError {
		t.Errorf("type mismatch %+v", d)
	}
	if d := c.NumberDetail("a", Context{}, 2); d.Value != 2.0 || d.ErrorCode != ErrorInvalidContext {
		t.Errorf("invalid context %+v", d)
	}
	if d := c.Detail("s", user, "x"); d.Reason != ReasonSplit || (d.Variant != "a" && d.Variant != "b") {
		t.Errorf("detail %+v", d)
	}
	if d := c.Detail("zzz", user, "x"); d.Value != "x" || d.ErrorCode != ErrorFlagNotFound {
		t.Errorf("missing detail %+v", d)
	}
	if !c.BoolVariation("a", user, false) {
		t.Error("bool")
	}
}

// A clock tests can move.
type clock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *clock) advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

func TestEventsAreBatchedAndSent(t *testing.T) {
	s := newFakeServer(t)
	f := newFixture(1, map[string]string{"a": boolFlag("a", true), "s": splitFlag("s")})
	clk := &clock{now: time.UnixMilli(1_700_000_000_000)}
	cfg := testConfig(s)
	cfg.now = clk.Now
	c := start(t, cfg)
	s.nextStream(t).send(f.put())
	ready(t, c)
	u2 := Context{"key": "user-2"}
	for i := 0; i < 3; i++ {
		c.BoolVariation("a", user, false)
	}
	c.StringVariation("s", user, "")
	clk.advance(time.Second)
	c.StringVariation("s", user, "")
	c.StringVariation("s", u2, "")
	c.BoolVariation("missing", user, false) // errors are not exposures
	if !c.Track("purchase", user) || !c.TrackValue("purchase", u2, 9.5) {
		t.Fatal("track refused a valid event")
	}
	if c.Track("Not a key!", user) || c.Track("purchase", Context{"key": ""}) || c.TrackValue("purchase", user, 2e15) {
		t.Fatal("track took an invalid event")
	}
	c.Flush(context.Background())
	s.mu.Lock()
	sent := append([]eventBatch(nil), s.events...)
	s.mu.Unlock()
	if len(sent) != 1 {
		t.Fatalf("%d requests", len(sent))
	}
	b := sent[0]
	counts := map[string]int64{}
	for _, e := range b.Events {
		counts[e.Flag+"/"+e.Variant] += e.Count
		if e.At != 1_700_000_000_000 {
			t.Errorf("count window starts at %d", e.At)
		}
	}
	if counts["a/on"] != 3 || counts["s/a"]+counts["s/b"] != 3 || len(counts) > 3 {
		t.Fatalf("counts %v", counts)
	}
	if len(b.Exposures) != 2 {
		t.Fatalf("first exposures %+v", b.Exposures)
	}
	for _, e := range b.Exposures {
		if e.Flag != "s" || (e.Key == "user-1" && e.At != 1_700_000_000_000) {
			t.Errorf("first exposure %+v", e)
		}
	}
	idPattern := regexp.MustCompile(`^[A-Za-z0-9_-]{8,64}$`)
	if len(b.Conversions) != 2 || b.Conversions[0].Value != nil || *b.Conversions[1].Value != 9.5 ||
		!idPattern.MatchString(b.Conversions[0].ID) || b.Conversions[0].ID == b.Conversions[1].ID {
		t.Fatalf("conversions %+v", b.Conversions)
	}
	// Nothing new: no request. A context already reported is not reported again.
	c.Flush(context.Background())
	c.StringVariation("s", user, "")
	c.Flush(context.Background())
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.events) != 2 || len(s.events[1].Exposures) != 0 || len(s.events[1].Events) != 1 {
		t.Fatalf("later requests %+v", s.events[1:])
	}
}

func TestEventsRetryAndDrop(t *testing.T) {
	s := newFakeServer(t)
	s.set(func(s *fakeServer) {
		s.eventStatuses = []int{http.StatusServiceUnavailable, http.StatusTooManyRequests, http.StatusBadRequest}
		s.eventRetryAfter = "5"
	})
	clk := &clock{now: time.UnixMilli(1_000_000)}
	cfg := testConfig(s)
	cfg.now = clk.Now
	c := start(t, cfg)
	c.Track("signup", user)
	c.Flush(context.Background()) // 503: kept, retry in 5 s
	c.Track("signup", Context{"key": "user-2"})
	c.Flush(context.Background()) // too soon: nothing sent
	clk.advance(5 * time.Second)
	c.Flush(context.Background()) // 429: kept again
	clk.advance(5 * time.Second)
	c.Flush(context.Background()) // 400: dropped, not retried
	clk.advance(5 * time.Second)
	c.Flush(context.Background())
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.events) != 0 || len(s.eventStatuses) != 0 {
		t.Fatalf("sent %+v, statuses left %v", s.events, s.eventStatuses)
	}
}

func TestEventsBackOffWithoutRetryAfter(t *testing.T) {
	s := newFakeServer(t)
	s.set(func(s *fakeServer) { s.eventStatuses = []int{500, 500} })
	clk := &clock{now: time.UnixMilli(1_000_000)}
	cfg := testConfig(s)
	cfg.now = clk.Now
	c := start(t, cfg)
	c.Track("signup", user)
	c.Flush(context.Background()) // first failure: 2 s
	clk.advance(1900 * time.Millisecond)
	c.Flush(context.Background()) // too soon
	clk.advance(100 * time.Millisecond)
	c.Flush(context.Background()) // second failure: 4 s
	clk.advance(4 * time.Second)
	c.Flush(context.Background())
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.events) != 1 || len(s.events[0].Conversions) != 1 {
		t.Fatalf("sent %+v", s.events)
	}
}

func TestEventBounds(t *testing.T) {
	s := newFakeServer(t)
	f := newFixture(1, map[string]string{"a": boolFlag("a", true), "b": boolFlag("b", true), "s": splitFlag("s")})
	cfg := testConfig(s)
	cfg.MaxExposureKeys = 1
	cfg.MaxEvents = 1
	cfg.MaxSeenContexts = 1
	c := start(t, cfg)
	s.nextStream(t).send(f.put())
	ready(t, c)
	c.BoolVariation("a", user, false)
	c.BoolVariation("b", user, false)
	c.BoolVariation("b", user, false)
	c.StringVariation("s", user, "")
	if c.Track("purchase", user) {
		t.Fatal("track went past MaxEvents")
	}
	if exp, ev := c.Dropped(); exp != 3 || ev != 1 {
		t.Fatalf("dropped %d exposures, %d events", exp, ev)
	}
}

func TestDisableExposuresStillSendsConversions(t *testing.T) {
	s := newFakeServer(t)
	f := newFixture(1, map[string]string{"s": splitFlag("s")})
	cfg := testConfig(s)
	cfg.DisableExposures = true
	cfg.FlushInterval = 20 * time.Millisecond
	c := start(t, cfg)
	s.nextStream(t).send(f.put())
	ready(t, c)
	c.StringVariation("s", user, "")
	c.Track("purchase", user)
	waitFor(t, "the timed flush", func() bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		return len(s.events) == 1
	})
	s.mu.Lock()
	defer s.mu.Unlock()
	if b := s.events[0]; len(b.Events) != 0 || len(b.Exposures) != 0 || len(b.Conversions) != 1 {
		t.Fatalf("sent %+v", b)
	}
}

func TestCloseFlushesAndStops(t *testing.T) {
	s := newFakeServer(t)
	f := newFixture(1, map[string]string{"a": boolFlag("a", true)})
	c, err := NewClient(testConfig(s))
	if err != nil {
		t.Fatal(err)
	}
	r := record(c)
	conn := s.nextStream(t)
	conn.send(f.put())
	ready(t, c)
	c.BoolVariation("a", user, false)
	c.Track("purchase", user)
	c.Close(context.Background())
	c.Close(context.Background())
	if c.Status() != StatusClosed {
		t.Fatalf("status %s", c.Status())
	}
	s.mu.Lock()
	n := len(s.events)
	s.mu.Unlock()
	if n != 1 {
		t.Fatalf("%d event requests at close", n)
	}
	if c.Track("purchase", user) {
		t.Fatal("track after close")
	}
	if !c.BoolVariation("a", user, false) {
		t.Fatal("a closed client keeps answering from its last ruleset")
	}
	if st := r.statusList(); st[len(st)-1] != StatusClosed {
		t.Fatalf("statuses %v", st)
	}
	s.noStream(t, 30*time.Millisecond)

	// A client that never got a ruleset is not ready once closed.
	c2, _ := NewClient(Config{SDKKey: "fss_x", BaseURL: "http://127.0.0.1:1", ReconnectInitial: time.Millisecond})
	go c2.Close(context.Background())
	if c2.WaitForReady(context.Background()) {
		t.Fatal("ready after close")
	}
}

func TestListenerPanicIsContained(t *testing.T) {
	s := newFakeServer(t)
	f := newFixture(1, map[string]string{"a": boolFlag("a", true)})
	c := start(t, testConfig(s))
	var calls atomic.Int32
	off := c.OnChange(func(ChangeEvent) { panic("boom") })
	c.OnChange(func(ChangeEvent) { calls.Add(1) })
	conn := s.nextStream(t)
	conn.send(f.put())
	ready(t, c)
	conn.send(f.patch("flag", "a", boolFlag("a", false)))
	waitFor(t, "the second listener", func() bool { return calls.Load() == 1 })
	off()
	conn.send(f.patch("flag", "a", boolFlag("a", true)))
	waitFor(t, "the next change", func() bool { return calls.Load() == 2 })
}

func TestConcurrentEvaluationDuringPatches(t *testing.T) {
	s := newFakeServer(t)
	f := newFixture(1, map[string]string{"a": boolFlag("a", true), "s": splitFlag("s")})
	c := start(t, testConfig(s))
	conn := s.nextStream(t)
	conn.send(f.put())
	ready(t, c)
	stop := make(chan struct{})
	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(g int) {
			defer wg.Done()
			ctx := Context{"key": fmt.Sprintf("user-%d", g)}
			for {
				select {
				case <-stop:
					return
				default:
				}
				c.BoolVariation("a", ctx, false)
				c.StringVariation("s", ctx, "")
				c.Track("purchase", ctx)
			}
		}(g)
	}
	for i := 0; i < 50; i++ {
		conn.send(f.patch("flag", "a", boolFlag("a", i%2 == 0)))
	}
	waitFor(t, "every patch", func() bool { return c.Version() == 51 })
	close(stop)
	wg.Wait()
	c.Flush(context.Background())
	if c.Checksum() != f.checksum() {
		t.Fatal("checksum after concurrent patches")
	}
}

func TestPackEvents(t *testing.T) {
	var all eventBatch
	for i := 0; i < 2500; i++ {
		all.Conversions = append(all.Conversions, conversion{ID: fmt.Sprintf("id-%08d", i), Event: "e", Key: "k", At: 1})
	}
	all.Events = []countEvent{{Flag: "f", Variant: "v", Count: 2_500_000, At: 1}}
	packed := packEvents(all)
	items, counts := 0, int64(0)
	for _, b := range packed {
		if b.items() > maxBatchItems {
			t.Fatalf("%d items in one request", b.items())
		}
		items += b.items()
		for _, e := range b.Events {
			if e.Count > maxCount {
				t.Fatalf("count %d", e.Count)
			}
			counts += e.Count
		}
	}
	if items != 2503 || counts != 2_500_000 || len(packed) != 3 {
		t.Fatalf("%d requests, %d items, %d counted", len(packed), items, counts)
	}

	// Long context keys are packed by size.
	long := strings.Repeat("k", 1024)
	all = eventBatch{}
	for i := 0; i < 1000; i++ {
		all.Exposures = append(all.Exposures, firstExposure{Flag: "f", Variant: "v", Key: long, At: 1})
	}
	packed = packEvents(all)
	if len(packed) < 6 {
		t.Fatalf("%d requests for about 1 MB", len(packed))
	}
	for _, b := range packed {
		body, _ := json.Marshal(b)
		if len(body) > maxBatchBytes+2 {
			t.Fatalf("a %d byte request", len(body))
		}
	}
	if packEvents(eventBatch{}) != nil {
		t.Fatal("nothing to send is no request")
	}
}

func TestEventBufferMergeKeepsBounds(t *testing.T) {
	b := newEventBuffer(2, 2, 100)
	b.count("f", "v", math9())
	b.count("f", "v", math9())
	b.merge(eventBatch{
		Events:      []countEvent{{Flag: "g", Variant: "v", Count: 2}, {Flag: "h", Variant: "v", Count: 3}},
		Exposures:   []firstExposure{{Flag: "f", Key: "k", At: 50}, {Flag: "f", Key: "k", At: 40}, {Flag: "f", Key: "k", At: 60}},
		Conversions: []conversion{{ID: "a"}, {ID: "b"}},
	}, 10)
	if b.counts[variantKey{"f", "v"}] != 1<<63-1 || b.droppedExposures != 3 || b.droppedEvents != 1 || b.since != 10 {
		t.Fatalf("buffer %+v", b)
	}
	if b.first[exposureKey{"f", "k"}].At != 40 || len(b.conversions) != 1 {
		t.Fatalf("first %+v conversions %d", b.first, len(b.conversions))
	}
	s := newSeenSet(2)
	for _, k := range []string{"a", "b", "c"} {
		s.add(exposureKey{"f", k})
	}
	if s.has(exposureKey{"f", "a"}) || !s.has(exposureKey{"f", "b"}) || !s.has(exposureKey{"f", "c"}) {
		t.Fatal("seen set did not forget the oldest")
	}
	newSeenSet(0).add(exposureKey{"f", "a"})
}

func TestPatchKeyOrderAndLogger(t *testing.T) {
	s := newFakeServer(t)
	f := newFixture(1, map[string]string{"b": boolFlag("b", true)})
	var logs strings.Builder
	var logMu sync.Mutex
	cfg := testConfig(s)
	cfg.Logger = slog.New(slog.NewTextHandler(writerFunc(func(p []byte) (int, error) {
		logMu.Lock()
		defer logMu.Unlock()
		return logs.Write(p)
	}), nil))
	c := start(t, cfg)
	conn := s.nextStream(t)
	conn.send(f.put())
	ready(t, c)
	// Object.keys lists array-index keys first, in numeric order.
	conn.send(f.patch("flag", "a", boolFlag("a", true)) + f.patch("flag", "10", boolFlag("10", true)) +
		f.patch("flag", "9", boolFlag("9", true)) + f.patch("flag", "zz", "") + f.patch("flag", "b", ""))
	waitFor(t, "the patches", func() bool { return c.Version() == 6 })
	if got := strings.Join(c.Ruleset().keys(), ","); got != "9,10,a" {
		t.Fatalf("flag order %q", got)
	}
	conn.send("event: patch\nid: 7\ndata: {\"kind\":\"flag\",\"key\":\"a\",\"value\":null,\"checksum\":\"" + strings.Repeat("2", 64) + "\"}\n\n")
	waitFor(t, "the resync", func() bool { return c.Resyncs() == 1 })
	logMu.Lock()
	defer logMu.Unlock()
	if !strings.Contains(logs.String(), "a patch does not match its checksum; fetching the whole ruleset again") {
		t.Fatalf("log %q", logs.String())
	}
	if (&AuthError{Status: 401}).Error() != "the server refused the SDK key (401)" {
		t.Fatal("AuthError message")
	}
}

type writerFunc func([]byte) (int, error)

func (w writerFunc) Write(p []byte) (int, error) { return w(p) }

func math9() int64 { return 1<<63 - 1 - 5 }

// --- Heartbeats ---

// logLines collects warnings for tests that count them.
type logLines struct {
	mu    sync.Mutex
	warns []string
}

func (l *logLines) Warn(msg string, _ ...any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.warns = append(l.warns, msg)
}

func (l *logLines) Error(string, ...any) {}

func (l *logLines) count(msg string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	n := 0
	for _, w := range l.warns {
		if w == msg {
			n++
		}
	}
	return n
}

var uuidPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

func TestHeartbeatWithFirstRuleset(t *testing.T) {
	s := newFakeServer(t)
	f := newFixture(10, map[string]string{"checkout": boolFlag("checkout", true)})
	cfg := testConfig(s)
	cfg.HeartbeatInterval = time.Hour
	before := time.Now().UnixMilli()
	c := start(t, cfg)
	conn := s.nextStream(t)
	conn.send(f.put())
	ready(t, c)
	waitFor(t, "the first heartbeat", func() bool { return c.Heartbeats() == 1 })
	beats := s.beats()
	if len(beats) != 1 {
		t.Fatalf("beats %d", len(beats))
	}
	b := beats[0]
	if b.header.Get("Authorization") != "Bearer fss_test" || b.header.Get("User-Agent") != "flagship-go/"+SDKVersion {
		t.Fatalf("headers %v", b.header)
	}
	if b.header.Get("Content-Type") != "application/json" {
		t.Fatalf("content type %q", b.header.Get("Content-Type"))
	}
	in := b.instance
	if in.ID != c.InstanceID() || !uuidPattern.MatchString(in.ID) {
		t.Fatalf("id %q, client %q", in.ID, c.InstanceID())
	}
	if in.SDK != "go" || in.Version != SDKVersion || in.Connection != "stream" {
		t.Fatalf("instance %+v", in)
	}
	if !regexp.MustCompile(`^go [0-9][\x20-\x7e]{0,60}$`).MatchString(in.Runtime) {
		t.Fatalf("runtime %q", in.Runtime)
	}
	if in.RulesetVersion == nil || *in.RulesetVersion != 10 {
		t.Fatalf("ruleset version %v", in.RulesetVersion)
	}
	if in.StartedAt < before || in.StartedAt > time.Now().UnixMilli() {
		t.Fatalf("startedAt %d", in.StartedAt)
	}
	// Exactly the fields the server takes.
	if len(b.raw) != 7 {
		t.Fatalf("fields %v", b.raw)
	}
	other := start(t, testConfig(s))
	if other.InstanceID() == c.InstanceID() {
		t.Fatal("two clients share an instance id")
	}
}

func TestHeartbeatSaysItPolls(t *testing.T) {
	s := newFakeServer(t)
	s.serve(newFixture(3, nil), `"3"`)
	cfg := testConfig(s)
	cfg.DisableStreaming = true
	c := start(t, cfg)
	ready(t, c)
	waitFor(t, "a heartbeat", func() bool { return c.Heartbeats() == 1 })
	in := s.beats()[0].instance
	if in.Connection != "poll" || in.RulesetVersion == nil || *in.RulesetVersion != 3 {
		t.Fatalf("instance %+v", in)
	}
}

func TestHeartbeatKeepsTheServersInterval(t *testing.T) {
	s := newFakeServer(t)
	s.serve(newFixture(1, nil), `"1"`)
	s.set(func(s *fakeServer) { s.heartbeatAnswer = `{"accepted":1}` })
	cfg := testConfig(s)
	cfg.DisableStreaming = true
	cfg.HeartbeatInterval = 20 * time.Millisecond
	c := start(t, cfg)
	// Without an interval in the answer, the configured one applies.
	waitFor(t, "beats at the configured interval", func() bool { return c.Heartbeats() >= 3 })
	// The server asks for 10 s, the shortest kept, so no beat follows soon.
	s.set(func(s *fakeServer) { s.heartbeatAnswer = `{"accepted":1,"intervalSeconds":10}` })
	waitFor(t, "a beat with the new answer", func() bool { return len(s.beats()) >= 4 })
	n := len(s.beats())
	time.Sleep(200 * time.Millisecond)
	if got := len(s.beats()); got != n {
		t.Fatalf("beats went from %d to %d inside the server's interval", n, got)
	}
}

func TestHeartbeatWithoutRulesetWarnsOncePerOutage(t *testing.T) {
	s := newFakeServer(t)
	s.set(func(s *fakeServer) {
		s.streamStatus = http.StatusServiceUnavailable
		s.rulesetStatus = http.StatusServiceUnavailable
		s.heartbeatStatus = http.StatusServiceUnavailable
	})
	logs := &logLines{}
	cfg := testConfig(s)
	cfg.Logger = logs
	cfg.HeartbeatInterval = 20 * time.Millisecond
	c := start(t, cfg)
	waitFor(t, "failed beats", func() bool { return len(s.beats()) >= 3 })
	if c.Heartbeats() != 0 {
		t.Fatalf("accepted %d", c.Heartbeats())
	}
	if got := logs.count("could not send heartbeat"); got != 1 {
		t.Fatalf("warned %d times", got)
	}
	if in := s.beats()[0].instance; in.RulesetVersion != nil {
		t.Fatalf("ruleset version %v before any ruleset", *in.RulesetVersion)
	}
	if v, ok := s.beats()[0].raw["rulesetVersion"]; !ok || v != nil {
		t.Fatalf("rulesetVersion sent as %v", v)
	}
	s.set(func(s *fakeServer) { s.heartbeatStatus = 0; s.heartbeatAnswer = `{"accepted":1}` })
	waitFor(t, "a beat once the server is back", func() bool { return c.Heartbeats() >= 1 })
	s.set(func(s *fakeServer) { s.heartbeatStatus = http.StatusServiceUnavailable })
	n := len(s.beats())
	waitFor(t, "the next outage", func() bool { return len(s.beats()) >= n+2 })
	if got := logs.count("could not send heartbeat"); got != 2 {
		t.Fatalf("warned %d times over two outages", got)
	}
}

func TestHeartbeatUnreachableServer(t *testing.T) {
	logs := &logLines{}
	c, err := NewClient(Config{
		SDKKey: "fss_x", BaseURL: "http://127.0.0.1:1", ReconnectInitial: time.Millisecond,
		HeartbeatInterval: 10 * time.Millisecond, Logger: logs, RequestTimeout: time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "a failed beat", func() bool { return logs.count("could not send heartbeat") == 1 })
	c.Close(context.Background())
	if c.Heartbeats() != 0 {
		t.Fatal("a beat to nowhere was accepted")
	}
}

func TestHeartbeatOffAndAfterClose(t *testing.T) {
	s := newFakeServer(t)
	s.serve(newFixture(1, nil), `"1"`)
	s.set(func(s *fakeServer) { s.heartbeatAnswer = `{"accepted":1}` })
	cfg := testConfig(s)
	cfg.DisableStreaming = true
	cfg.DisableHeartbeats = true
	cfg.HeartbeatInterval = 10 * time.Millisecond
	off := start(t, cfg)
	ready(t, off)
	time.Sleep(80 * time.Millisecond)
	if n := len(s.beats()); n != 0 {
		t.Fatalf("%d beats with heartbeats off", n)
	}

	cfg.DisableHeartbeats = false
	on := start(t, cfg)
	waitFor(t, "a beat", func() bool { return on.Heartbeats() >= 1 })
	on.Close(context.Background())
	n := len(s.beats())
	time.Sleep(80 * time.Millisecond)
	if got := len(s.beats()); got != n {
		t.Fatalf("beats went from %d to %d after Close", n, got)
	}
}

func TestHeartbeatInterval(t *testing.T) {
	f := func(v float64) *float64 { return &v }
	cases := []struct {
		in   *float64
		want time.Duration
	}{
		{nil, 5 * time.Second},
		{f(60), time.Minute},
		{f(1), 10 * time.Second},
		{f(-5), 10 * time.Second},
		{f(7200), time.Hour},
		{f(1e300), time.Hour},
		{f(math.NaN()), 5 * time.Second},
		{f(math.Inf(1)), 5 * time.Second},
		{f(12.5), 12500 * time.Millisecond},
	}
	for _, tc := range cases {
		if got := heartbeatInterval(tc.in, 5*time.Second); got != tc.want {
			t.Errorf("heartbeatInterval(%v) = %v, want %v", tc.in, got, tc.want)
		}
	}
}

func TestEventsIdentifyMultiKindContextsByCanonicalKey(t *testing.T) {
	s := newFakeServer(t)
	f := newFixture(1, map[string]string{"s": splitFlag("s")})
	c := start(t, testConfig(s))
	s.nextStream(t).send(f.put())
	ready(t, c)
	both := Context{
		"kind":         "multi",
		"user":         map[string]any{"key": "u:1"},
		"organization": Context{"key": "acme"},
	}
	c.StringVariation("s", both, "")
	c.StringVariation("s", Context{"kind": "multi", "user": Context{"key": "user-1"}}, "")
	c.StringVariation("s", user, "") // the same context as the one before
	if !c.Track("purchase", both) {
		t.Fatal("track refused a multi-kind context")
	}
	if c.Track("purchase", Context{"kind": "multi", "user": Context{"key": ""}}) {
		t.Fatal("track took a context with an empty key")
	}
	c.Flush(context.Background())
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.events) != 1 {
		t.Fatalf("%d requests", len(s.events))
	}
	b := s.events[0]
	var keys []string
	for _, e := range b.Exposures {
		keys = append(keys, e.Key)
	}
	sort.Strings(keys) // exposures come in no set order
	for _, e := range b.Conversions {
		keys = append(keys, e.Key)
	}
	want := []string{"organization:acme:user:u%3A1", "user-1", "organization:acme:user:u%3A1"}
	if !reflect.DeepEqual(keys, want) {
		t.Fatalf("keys %q, want %q", keys, want)
	}
}
