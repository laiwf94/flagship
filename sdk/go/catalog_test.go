package flagship

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// Hand-written cases for the context catalog. goSdk.test.ts in packages/core
// checks it against the TypeScript one on generated steps (TestVectors/catalogs).

// deliver takes the next report, marks it sent and decodes it, or returns
// nil when there is nothing new.
func deliver(t *testing.T, c *contextCatalog) []map[string]any {
	t.Helper()
	p := c.report()
	if p == nil {
		return nil
	}
	p.sent()
	return decodeReport(t, string(p.report.encode()))
}

func decodeReport(t *testing.T, body string) []map[string]any {
	t.Helper()
	var r struct {
		Kinds []struct {
			Kind       string
			Attributes []map[string]any
		}
	}
	dec := json.NewDecoder(strings.NewReader(body))
	dec.UseNumber()
	if err := dec.Decode(&r); err != nil {
		t.Fatalf("report %s: %v", body, err)
	}
	var out []map[string]any
	for _, k := range r.Kinds {
		if len(k.Attributes) == 0 {
			t.Fatalf("kind %s without attributes", k.Kind)
		}
		for _, a := range k.Attributes {
			a["kind"] = k.Kind
			out = append(out, a)
		}
	}
	return out
}

// attr is one decoded attribute: types and samples as JSON reads them.
func attr(kind, name string, types []string, samples []any, private bool) map[string]any {
	a := map[string]any{"kind": kind, "name": name}
	ts := make([]any, len(types))
	for i, t := range types {
		ts[i] = t
	}
	a["types"] = ts
	if samples != nil {
		a["samples"] = samples
	}
	if private {
		a["private"] = true
	}
	return a
}

func expectAttrs(t *testing.T, got, want []map[string]any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		g, _ := json.Marshal(got)
		w, _ := json.Marshal(want)
		t.Fatalf("\n got %s\nwant %s", g, w)
	}
}

var str = []string{"string"}

func TestCatalogReportsKindsTypesAndSamples(t *testing.T) {
	c := newContextCatalog(nil, false, 0)
	c.observe(Context{"key": "u1", "plan": "pro", "seats": 3, "beta": true, "groups": []string{"a", "b"}})
	c.observe(Context{
		"kind":         "multi",
		"user":         Context{"key": "u2", "plan": "free"},
		"organization": map[string]any{"key": "acme", "tier": "enterprise", "size": int64(40)},
	})
	expectAttrs(t, deliver(t, c), []map[string]any{
		attr("user", "beta", []string{"boolean"}, []any{true}, false),
		attr("user", "groups", []string{"list"}, []any{"a", "b"}, false),
		attr("user", "key", str, nil, false),
		attr("user", "plan", str, []any{"pro", "free"}, false),
		attr("user", "seats", []string{"number"}, []any{json.Number("3")}, false),
		attr("organization", "key", str, nil, false),
		attr("organization", "size", []string{"number"}, []any{json.Number("40")}, false),
		attr("organization", "tier", str, []any{"enterprise"}, false),
	})
	if deliver(t, c) != nil {
		t.Fatal("nothing new should mean no report")
	}
}

func TestCatalogNeverSendsPrivateValues(t *testing.T) {
	c := newContextCatalog([]string{"phone"}, false, 0)
	c.observe(Context{
		"kind":   "multi",
		"user":   Context{"key": "u1", "email": "a@example.com", "phone": "555", "privateAttributes": []string{"email", "key"}},
		"device": Context{"key": "d1", "phone": "555", "os": "ios"},
	})
	p := c.report()
	body := string(p.report.encode())
	if strings.Contains(body, "a@example.com") || strings.Contains(body, "555") || strings.Contains(body, "privateAttributes") {
		t.Fatalf("private value or list sent: %s", body)
	}
	expectAttrs(t, decodeReport(t, body), []map[string]any{
		attr("device", "key", str, nil, false),
		attr("device", "os", str, []any{"ios"}, false),
		attr("device", "phone", str, nil, true),
		attr("user", "email", str, nil, true),
		attr("user", "key", str, nil, false),
		attr("user", "phone", str, nil, true),
	})

	all := newContextCatalog(nil, true, 0)
	all.observe(Context{"key": "u1", "plan": "pro", "seats": 2})
	expectAttrs(t, deliver(t, all), []map[string]any{
		attr("user", "key", str, nil, false),
		attr("user", "plan", str, nil, true),
		attr("user", "seats", []string{"number"}, nil, true),
	})
}

func TestCatalogForgetsSamplesOnceAttributeTurnsPrivate(t *testing.T) {
	c := newContextCatalog(nil, false, 0)
	c.observe(Context{"key": "u1", "email": "a@example.com"})
	pending := c.report()
	c.observe(Context{"key": "u2", "email": "b@example.com", "privateAttributes": []any{"email", 7}})
	c.observe(Context{"key": "u3", "email": "c@example.com"})
	// The first answer lands after the attribute turned private.
	pending.sent()
	p := c.report()
	body := string(p.report.encode())
	if strings.Contains(body, "@example") {
		t.Fatalf("sample of a private attribute: %s", body)
	}
	expectAttrs(t, decodeReport(t, body), []map[string]any{attr("user", "email", str, nil, true)})
	p.sent()
	c.resend()
	if body := string(c.report().report.encode()); strings.Contains(body, "@example") {
		t.Fatalf("sample after resend: %s", body)
	}
}

func TestCatalogReportsOnlyWhatIsNew(t *testing.T) {
	c := newContextCatalog(nil, false, 0)
	c.observe(Context{"key": "u1", "plan": "pro"})
	deliver(t, c)
	c.observe(Context{"key": "u2", "plan": "pro"})
	if c.report() != nil {
		t.Fatal("a sample already sent is not new")
	}
	c.observe(Context{"key": "u3", "plan": "free", "seats": 1.5})
	expectAttrs(t, deliver(t, c), []map[string]any{
		attr("user", "plan", str, []any{"free"}, false),
		attr("user", "seats", []string{"number"}, []any{json.Number("1.5")}, false),
	})
	c.observe(Context{"key": "u4", "plan": 7})
	expectAttrs(t, deliver(t, c), []map[string]any{
		attr("user", "plan", []string{"string", "number"}, []any{json.Number("7")}, false),
	})
	// A report not marked sent is offered again, with what came meanwhile.
	c.observe(Context{"key": "u5", "plan": "team"})
	c.report()
	c.observe(Context{"key": "u6", "plan": "solo"})
	expectAttrs(t, deliver(t, c), []map[string]any{
		attr("user", "plan", []string{"string", "number"}, []any{"team", "solo"}, false),
	})
	c.resend()
	expectAttrs(t, deliver(t, c), []map[string]any{
		attr("user", "key", str, nil, false),
		attr("user", "plan", []string{"string", "number"}, []any{"pro", "free", json.Number("7"), "team", "solo"}, false),
		attr("user", "seats", []string{"number"}, []any{json.Number("1.5")}, false),
	})
}

func TestCatalogSamples(t *testing.T) {
	c := newContextCatalog(nil, false, 1000)
	c.observe(Context{
		"key":                   "u1",
		"long":                  strings.Repeat("x", 65),
		"exact":                 strings.Repeat("😀", 32), // 64 UTF-16 units
		"wide":                  strings.Repeat("😀", 33),
		"empty":                 "",
		"inf":                   math.Inf(1),
		"nan":                   math.NaN(),
		"none":                  nil,
		"obj":                   map[string]any{"a": 1},
		"bytes":                 []byte("abc"),
		"mixed":                 []any{"a", 1, true, nil, []any{2}, math.Inf(-1), "a"},
		"ints":                  []int{1, 2},
		"bools":                 []bool{false},
		"nums":                  []float64{0.1, 1e21},
		"neg":                   math.Copysign(0, -1),
		strings.Repeat("n", 65): "too long a name",
	})
	expectAttrs(t, deliver(t, c), []map[string]any{
		attr("user", "bools", []string{"list"}, []any{false}, false),
		attr("user", "empty", str, nil, false),
		attr("user", "exact", str, []any{strings.Repeat("😀", 32)}, false),
		attr("user", "ints", []string{"list"}, []any{json.Number("1"), json.Number("2")}, false),
		attr("user", "key", str, nil, false),
		attr("user", "long", str, nil, false),
		attr("user", "mixed", []string{"list"}, []any{"a", json.Number("1"), true}, false),
		attr("user", "neg", []string{"number"}, []any{json.Number("0")}, false),
		attr("user", "nums", []string{"list"}, []any{json.Number("0.1"), json.Number("1e+21")}, false),
		attr("user", "wide", str, nil, false),
	})
	// Samples of different types stay apart; at most five are kept; 0 is -0.
	c.observe(Context{"key": "u0", "v": "1"})
	for i := 1; i < 10; i++ {
		c.observe(Context{"key": "u", "v": i % 3, "neg": 0})
	}
	expectAttrs(t, deliver(t, c), []map[string]any{
		attr("user", "v", []string{"string", "number"}, []any{"1", json.Number("1"), json.Number("2"), json.Number("0")}, false),
	})
}

func TestCatalogIgnoresRefusedContextsAndCountsRounds(t *testing.T) {
	c := newContextCatalog(nil, false, 2)
	for _, bad := range []Context{nil, {"plan": "pro"}, {"key": ""}, {"key": 7}, {"kind": "multi"}, {"kind": "multi", "Org": Context{"key": "a"}}} {
		c.observe(bad)
	}
	if c.report() != nil || c.size() != 0 {
		t.Fatal("a context evaluation refuses was read")
	}
	c.observe(Context{"key": "u1", "a": 1})
	c.observe(Context{"key": "u2", "b": 1})
	if !c.full() {
		t.Fatal("two contexts fill a round of two")
	}
	c.observe(Context{"key": "u3", "c": 1})
	names := func(attrs []map[string]any) (out []string) {
		for _, a := range attrs {
			out = append(out, a["name"].(string))
		}
		return out
	}
	if got := names(deliver(t, c)); !reflect.DeepEqual(got, []string{"a", "key", "b"}) {
		t.Fatalf("first round read %v", got)
	}
	c.observe(Context{"key": "u3", "c": 1})
	if got := names(deliver(t, c)); !reflect.DeepEqual(got, []string{"c"}) {
		t.Fatalf("second round read %v", got)
	}
}

func TestCatalogBounds(t *testing.T) {
	c := newContextCatalog(nil, false, 10_000)
	for i := 0; i < catalogKinds+3; i++ {
		c.observe(Context{"kind": "multi", "k" + string(rune('a'+i)): Context{"key": "x"}})
	}
	if c.dropped != 3 {
		t.Fatalf("dropped %d kinds", c.dropped)
	}
	wide := Context{"key": "u1"}
	for i := 0; i < 110; i++ {
		wide["a"+strings.Repeat("0", 3-len(itoa(i)))+itoa(i)] = "v"
	}
	c.observe(Context{"kind": "multi", "ka": wide})
	if c.size() != catalogKinds+maxContextAttributes-1 || c.dropped != 3+11 {
		t.Fatalf("size %d dropped %d", c.size(), c.dropped)
	}

	// 500 attributes go out as two reports of 250.
	c = newContextCatalog(nil, false, 10_000)
	for k := 0; k < 5; k++ {
		attrs := Context{"key": "x"}
		for i := 0; i < 99; i++ {
			attrs["a"+itoa(i)] = "v" + itoa(i)
		}
		c.observe(Context{"kind": "multi", "k" + itoa(k)[:1] + "x": attrs})
	}
	var sizes []int
	for r := deliver(t, c); r != nil; r = deliver(t, c) {
		sizes = append(sizes, len(r))
	}
	if !reflect.DeepEqual(sizes, []int{250, 250}) {
		t.Fatalf("report sizes %v", sizes)
	}

	// Samples full of escapes and 4-byte characters: bytes split the reports.
	c = newContextCatalog(nil, false, 10_000)
	fills := []string{"\x01", "😀", "ü", `"`}
	for k := 0; k < 5; k++ {
		for round := 0; round < 5; round++ {
			attrs := Context{"key": "x"}
			for i := 0; i < 99; i++ {
				s := itoa(round) + strings.Repeat(fills[(i+round)%len(fills)], 63)
				for utf16Len(s) > 64 {
					_, size := lastRune(s)
					s = s[:len(s)-size]
				}
				attrs["a"+itoa(i)] = s
			}
			c.observe(Context{"kind": "multi", "k" + itoa(k)[:1] + "x": attrs})
		}
	}
	delivered, reports := 0, 0
	for p := c.report(); p != nil; p = c.report() {
		body := p.report.encode()
		if len(body) > catalogReportBytes {
			t.Fatalf("report of %d bytes", len(body))
		}
		p.sent()
		delivered += len(decodeReport(t, string(body)))
		reports++
	}
	if delivered != 500 || reports <= 2 {
		t.Fatalf("%d attributes in %d reports", delivered, reports)
	}
}

func itoa(i int) string {
	b, _ := json.Marshal(i)
	return string(b)
}

func lastRune(s string) (rune, int) {
	for i := len(s) - 1; i >= 0; i-- {
		if s[i]&0xc0 != 0x80 {
			r := []rune(s[i:])
			return r[0], len(s) - i
		}
	}
	return 0, 0
}

func TestCatalogJSONMatchesJavaScript(t *testing.T) {
	cases := map[string]string{
		"plain":                  `"plain"`,
		"q\"b\\":                 `"q\"b\\"`,
		"\b\f\n\r\t\x01\x1f\x7f": `"\b\f\n\r\t\u0001\u001f` + "\x7f\"",
		"<&> \u2028\u2029 ü 😀":   "\"<&> \u2028\u2029 ü 😀\"",
		"bad \xff byte":          "\"bad \uFFFD byte\"",
		"cut \xf0\x9f\x98 emoji": "\"cut \uFFFD\uFFFD\uFFFD emoji\"",
	}
	for in, want := range cases {
		got := string(appendJSString(nil, in))
		if got != want {
			t.Errorf("appendJSString(%q) = %s, want %s", in, got, want)
		}
		var back string
		if err := json.Unmarshal([]byte(got), &back); err != nil {
			t.Errorf("%s is not JSON: %v", got, err)
		}
	}
}

// --- The client ---

func catalogClient(t *testing.T, s *fakeServer, clk *clock, edit func(*Config)) *Client {
	t.Helper()
	cfg := testConfig(s)
	cfg.DisableHeartbeats = true
	cfg.now = clk.Now
	if edit != nil {
		edit(&cfg)
	}
	c := start(t, cfg)
	s.nextStream(t).send(newFixture(1, map[string]string{"a": boolFlag("a", true)}).put())
	ready(t, c)
	return c
}

func TestClientSendsTheCatalogWithTheFlush(t *testing.T) {
	s := newFakeServer(t)
	clk := &clock{now: time.UnixMilli(1_700_000_000_000)}
	c := catalogClient(t, s, clk, func(cfg *Config) { cfg.PrivateAttributes = []string{"email"} })
	c.BoolVariation("a", Context{"key": "u1", "email": "a@example.com", "plan": "pro"}, false)
	c.BoolVariation("missing", Context{"key": "u2", "plan": "free"}, false) // errors still say what is evaluated
	c.Track("purchase", Context{"kind": "multi", "organization": Context{"key": "acme", "tier": "gold"}})
	c.Flush(context.Background())
	s.mu.Lock()
	seen := append([]catalogSeen(nil), s.catalogs...)
	s.mu.Unlock()
	if len(seen) != 1 {
		t.Fatalf("%d catalog requests", len(seen))
	}
	h := seen[0].header
	if h.Get("Authorization") != "Bearer fss_test" || h.Get("Content-Type") != "application/json" {
		t.Fatalf("headers %v", h)
	}
	if strings.Contains(seen[0].body, "a@example.com") {
		t.Fatalf("private value sent: %s", seen[0].body)
	}
	expectAttrs(t, decodeReport(t, seen[0].body), []map[string]any{
		attr("user", "email", str, nil, true),
		attr("user", "key", str, nil, false),
		attr("user", "plan", str, []any{"pro", "free"}, false),
		attr("organization", "key", str, nil, false),
		attr("organization", "tier", str, []any{"gold"}, false),
	})
	// Nothing new: no request. Something new: only that.
	c.Flush(context.Background())
	c.BoolVariation("a", Context{"key": "u3", "plan": "team"}, false)
	c.Flush(context.Background())
	bodies := s.catalogBodies()
	if len(bodies) != 2 {
		t.Fatalf("%d catalog requests", len(bodies))
	}
	expectAttrs(t, decodeReport(t, bodies[1]), []map[string]any{attr("user", "plan", str, []any{"team"}, false)})
	if c.CatalogDropped() != 0 {
		t.Fatal("nothing should be dropped")
	}
}

// failingTransport fails requests for one path while fail is set.
type failingTransport struct {
	path string
	fail atomic.Bool
}

func (f *failingTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if f.fail.Load() && r.URL.Path == f.path {
		return nil, errors.New("connection refused")
	}
	return http.DefaultTransport.RoundTrip(r)
}

func TestClientKeepsTheCatalogThroughFailures(t *testing.T) {
	s := newFakeServer(t)
	s.set(func(s *fakeServer) {
		s.catalogAnswers = []catalogAnswer{
			{status: http.StatusTooManyRequests, retryAfter: "5"},
			{status: http.StatusServiceUnavailable},
			{status: http.StatusBadRequest},
		}
	})
	clk := &clock{now: time.UnixMilli(1_000_000)}
	transport := &failingTransport{path: "/sdk/v1/contexts"}
	logs := &logLines{}
	c := catalogClient(t, s, clk, func(cfg *Config) {
		cfg.HTTPClient = &http.Client{Transport: transport}
		cfg.Logger = logs
	})
	count := func() int { return len(s.catalogBodies()) }
	c.BoolVariation("a", Context{"key": "u1", "plan": "pro"}, false)
	c.Flush(context.Background()) // 429: kept, retry in 5 s
	c.BoolVariation("a", Context{"key": "u2", "seats": 2}, false)
	c.Flush(context.Background()) // too soon
	if count() != 1 {
		t.Fatalf("%d requests before Retry-After passed", count())
	}
	clk.advance(5 * time.Second)
	c.Flush(context.Background()) // 503 without Retry-After: kept for the next flush
	transport.fail.Store(true)
	c.Flush(context.Background()) // outage: kept
	transport.fail.Store(false)
	if count() != 2 || logs.count("could not send the context catalog; keeping it") != 3 {
		t.Fatalf("%d requests, %d warnings", count(), logs.count("could not send the context catalog; keeping it"))
	}
	c.Flush(context.Background()) // 400: would be refused again, so counts as sent
	bodies := s.catalogBodies()
	if len(bodies) != 3 || bodies[1] != bodies[2] {
		t.Fatalf("requests %v", bodies)
	}
	expectAttrs(t, decodeReport(t, bodies[2]), []map[string]any{
		attr("user", "key", str, nil, false),
		attr("user", "plan", str, []any{"pro"}, false),
		attr("user", "seats", []string{"number"}, []any{json.Number("2")}, false),
	})
	if logs.count("server refused the context catalog") != 1 {
		t.Fatal("a refusal should be logged")
	}
	c.Flush(context.Background())
	if count() != 3 {
		t.Fatalf("%d requests after a refusal", count())
	}
	// Events are sent while the catalog waits, and the other way round.
	c.Track("purchase", user)
	s.set(func(s *fakeServer) { s.eventStatuses = []int{http.StatusServiceUnavailable} })
	c.BoolVariation("a", Context{"key": "u4", "beta": true}, false)
	c.Flush(context.Background())
	if count() != 4 {
		t.Fatal("failing events should not hold the catalog back")
	}
}

func TestClientStopsReportingWhenTheServerHasNoCatalog(t *testing.T) {
	s := newFakeServer(t)
	s.set(func(s *fakeServer) { s.catalogAnswers = []catalogAnswer{{status: http.StatusNotFound}} })
	clk := &clock{now: time.UnixMilli(1_000_000)}
	logs := &logLines{}
	c := catalogClient(t, s, clk, func(cfg *Config) { cfg.Logger = logs })
	c.BoolVariation("a", Context{"key": "u1", "plan": "pro"}, false)
	c.Flush(context.Background())
	c.BoolVariation("a", Context{"key": "u2", "seats": 2}, false)
	clk.advance(48 * time.Hour)
	c.Flush(context.Background())
	if n := len(s.catalogBodies()); n != 1 || logs.count("the server takes no context catalog; not reporting it") != 1 {
		t.Fatalf("%d requests after a 404", n)
	}
}

func TestClientOffersTheWholeCatalogDaily(t *testing.T) {
	s := newFakeServer(t)
	clk := &clock{now: time.UnixMilli(1_000_000)}
	c := catalogClient(t, s, clk, nil)
	ctx := Context{"key": "u1", "plan": "pro"}
	c.BoolVariation("a", ctx, false)
	c.Flush(context.Background())
	clk.advance(23 * time.Hour)
	c.BoolVariation("a", ctx, false)
	c.Flush(context.Background())
	if n := len(s.catalogBodies()); n != 1 {
		t.Fatalf("%d requests within a day", n)
	}
	clk.advance(time.Hour)
	c.Flush(context.Background())
	bodies := s.catalogBodies()
	if len(bodies) != 2 || bodies[0] != bodies[1] {
		t.Fatalf("requests %v", bodies)
	}
	c.Flush(context.Background())
	if n := len(s.catalogBodies()); n != 2 {
		t.Fatalf("%d requests after the daily offer", n)
	}
}

func TestClientCatalogOptions(t *testing.T) {
	s := newFakeServer(t)
	clk := &clock{now: time.UnixMilli(1_000_000)}
	off := catalogClient(t, s, clk, func(cfg *Config) { cfg.DisableContextCatalog = true })
	off.BoolVariation("a", Context{"key": "u1", "plan": "pro"}, false)
	off.Flush(context.Background())
	if n := len(s.catalogBodies()); n != 0 {
		t.Fatalf("%d requests with the catalog off", n)
	}

	s2 := newFakeServer(t)
	all := catalogClient(t, s2, clk, func(cfg *Config) { cfg.AllAttributesPrivate = true })
	all.BoolVariation("a", Context{"key": "u1", "plan": "pro", "seats": 3}, false)
	all.Close(context.Background()) // Close flushes the catalog too
	all.BoolVariation("a", Context{"key": "u2", "late": true}, false)
	bodies := s2.catalogBodies()
	if len(bodies) != 1 {
		t.Fatalf("%d requests", len(bodies))
	}
	expectAttrs(t, decodeReport(t, bodies[0]), []map[string]any{
		attr("user", "key", str, nil, false),
		attr("user", "plan", str, nil, true),
		attr("user", "seats", []string{"number"}, nil, true),
	})
}

func TestClientCatalogUnderConcurrentEvaluation(t *testing.T) {
	s := newFakeServer(t)
	clk := &clock{now: time.UnixMilli(1_000_000)}
	c := catalogClient(t, s, clk, nil)
	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(g int) {
			defer wg.Done()
			for i := 0; i < 2000; i++ {
				c.BoolVariation("a", Context{"key": "u", "g" + itoa(g): i % 7}, false)
			}
		}(g)
	}
	for i := 0; i < 20; i++ {
		c.Flush(context.Background())
	}
	wg.Wait()
	// A round may have filled before some goroutine evaluated: one more each.
	c.Flush(context.Background())
	for g := 0; g < 8; g++ {
		c.BoolVariation("a", Context{"key": "u", "g" + itoa(g): 1}, false)
		c.Flush(context.Background())
	}
	seen := map[string]bool{}
	for _, body := range s.catalogBodies() {
		for _, a := range decodeReport(t, body) {
			seen[a["name"].(string)] = true
		}
	}
	if len(seen) != 9 {
		t.Fatalf("attributes reported %v", seen)
	}
}
