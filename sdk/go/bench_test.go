package flagship

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// Benchmarks and allocation counts for the evaluator and the client's
// variation calls. The rulesets are the ones bench/evaluate.mjs times for
// the TypeScript core, and the contexts match no rule, so every clause is
// checked. Run them with `pnpm bench:go`.
//
// TestEvaluationAllocations holds the typical path to zero allocations in
// the normal test run; the benchmarks only report.

func benchVariants() []any {
	return []any{
		map[string]any{"key": "on", "value": true},
		map[string]any{"key": "off", "value": false},
	}
}

func benchFlag(key string, extra map[string]any) map[string]any {
	f := map[string]any{
		"key":           key,
		"type":          "boolean",
		"variants":      benchVariants(),
		"enabled":       true,
		"offVariant":    "off",
		"prerequisites": []any{},
		"rules":         []any{},
		"fallthrough":   map[string]any{"variant": "on"},
		"salt":          key,
		"clientSide":    true,
		"version":       1,
	}
	for k, v := range extra {
		f[k] = v
	}
	return f
}

func benchRollout(on int) map[string]any {
	return map[string]any{"rollout": map[string]any{"variants": []any{
		map[string]any{"variant": "on", "weight": on},
		map[string]any{"variant": "off", "weight": 100_000 - on},
	}}}
}

func benchTypicalRules() []any {
	rules := make([]any, 0, 5)
	for i := 0; i < 5; i++ {
		rules = append(rules, map[string]any{
			"id": fmt.Sprintf("r%d", i),
			"clauses": []any{
				map[string]any{"attribute": "country", "operator": "in", "values": []any{"us", "ca", "gb", fmt.Sprintf("x%d", i)}},
				map[string]any{"attribute": "email", "operator": "endsWith", "values": []any{fmt.Sprintf("@corp%d.com", i)}},
				map[string]any{"attribute": "appVersion", "operator": "semverGt", "values": []any{"4.2.0"}},
			},
			"serve": map[string]any{"variant": "on"},
		})
	}
	return rules
}

func benchLargeRules() []any {
	rules := make([]any, 0, 50)
	for i := 0; i < 50; i++ {
		variant := "on"
		if i%2 == 1 {
			variant = "off"
		}
		rules = append(rules, map[string]any{
			"id": fmt.Sprintf("r%d", i),
			"clauses": []any{
				map[string]any{"attribute": "email", "operator": "matches", "values": []any{fmt.Sprintf(`^[a-z]+\.%d@example\.(?:com|io)$`, i)}},
				map[string]any{"attribute": "plan", "operator": "in", "values": []any{"free", "pro", fmt.Sprintf("p%d", i)}},
				map[string]any{"attribute": "seats", "operator": "gte", "values": []any{i * 10}},
			},
			"serve": map[string]any{"variant": variant},
		})
	}
	return rules
}

func benchSegment() map[string]any {
	members := make([]any, 1000)
	for i := range members {
		members[i] = fmt.Sprintf("member-%d", i)
	}
	return map[string]any{
		"key":      "beta",
		"included": members,
		"excluded": []any{},
		"rules": []any{map[string]any{"id": "s", "clauses": []any{
			map[string]any{"attribute": "email", "operator": "endsWith", "values": []any{"@acme.com"}},
		}}},
		"version": 1,
	}
}

func benchRulesetJSON(flags []map[string]any, segments ...map[string]any) []byte {
	fm := map[string]any{}
	for _, f := range flags {
		fm[f["key"].(string)] = f
	}
	sm := map[string]any{}
	for _, s := range segments {
		sm[s["key"].(string)] = s
	}
	data, err := json.Marshal(map[string]any{"environment": "bench", "version": 1, "flags": fm, "segments": sm})
	if err != nil {
		panic(err)
	}
	return data
}

type benchCase struct {
	name string
	json []byte
}

func benchCases() []benchCase {
	typicalRules := append([]any{map[string]any{
		"id":      "seg",
		"clauses": []any{map[string]any{"operator": "inSegment", "segments": []any{"beta"}}},
		"serve":   map[string]any{"variant": "on"},
	}}, benchTypicalRules()...)
	many := make([]map[string]any, 200)
	for i := range many {
		many[i] = benchFlag(fmt.Sprintf("f%d", i), map[string]any{"rules": benchTypicalRules(), "fallthrough": benchRollout(i * 500)})
	}
	return []benchCase{
		{"small", benchRulesetJSON([]map[string]any{benchFlag("f", nil)})},
		{"typical", benchRulesetJSON([]map[string]any{benchFlag("f", map[string]any{
			"rules": typicalRules, "fallthrough": benchRollout(10_000),
		})}, benchSegment())},
		{"large", benchRulesetJSON([]map[string]any{
			benchFlag("p1", nil),
			benchFlag("p2", map[string]any{"prerequisites": []any{map[string]any{"flag": "p1", "variant": "on"}}}),
			benchFlag("f", map[string]any{
				"prerequisites": []any{
					map[string]any{"flag": "p2", "variant": "on"},
					map[string]any{"flag": "p1", "variant": "on"},
				},
				"rules":       benchLargeRules(),
				"fallthrough": benchRollout(50_000),
			}),
		})},
		{"many", benchRulesetJSON(many)},
	}
}

func benchRuleset(tb testing.TB, name string) *Ruleset {
	tb.Helper()
	for _, c := range benchCases() {
		if c.name == name {
			rs, err := ParseRuleset(c.json)
			if err != nil {
				tb.Fatal(err)
			}
			return rs
		}
	}
	tb.Fatalf("no bench case %q", name)
	return nil
}

// benchContexts match no rule of any bench ruleset.
var benchContexts = func() []Context {
	out := make([]Context, 1024)
	for i := range out {
		out[i] = Context{
			"key":        fmt.Sprintf("user-%d", i),
			"country":    "de",
			"email":      fmt.Sprintf("person.%d@shop.example", i),
			"appVersion": "4.1.9",
			"plan":       "enterprise",
			"seats":      3,
		}
	}
	return out
}()

// benchClient is a client that polled rulesetJSON once from a local server.
func benchClient(tb testing.TB, rulesetJSON []byte) *Client {
	tb.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("GET /sdk/v1/ruleset", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(rulesetJSON)
	})
	mux.HandleFunc("POST /sdk/v1/events", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusAccepted)
	})
	srv := httptest.NewServer(mux)
	c, err := NewClient(Config{
		SDKKey:           "fss_bench",
		BaseURL:          srv.URL,
		DisableStreaming: true,
		PollInterval:     time.Hour,
		FlushInterval:    time.Hour,
	})
	if err != nil {
		tb.Fatal(err)
	}
	tb.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		c.Close(ctx)
		srv.Close()
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if !c.WaitForReady(ctx) {
		tb.Fatal("client never became ready")
	}
	return c
}

const benchClientFlags = `{"environment":"bench","version":1,"segments":{},"flags":{` +
	`"b":{"key":"b","type":"boolean","variants":[{"key":"on","value":true},{"key":"off","value":false}],` +
	`"enabled":true,"offVariant":"off","prerequisites":[],"rules":[],"fallthrough":{"variant":"on"},` +
	`"salt":"b","clientSide":false,"version":1},` +
	`"s":{"key":"s","type":"string","variants":[{"key":"a","value":"A"},{"key":"b","value":"B"}],` +
	`"enabled":true,"offVariant":"a","prerequisites":[],"rules":[],` +
	`"fallthrough":{"rollout":{"variants":[{"variant":"a","weight":50000},{"variant":"b","weight":50000}]}},` +
	`"salt":"s","clientSide":false,"version":1},` +
	`"n":{"key":"n","type":"number","variants":[{"key":"low","value":1.5},{"key":"high","value":10}],` +
	`"enabled":true,"offVariant":"low","prerequisites":[],"rules":[],"fallthrough":{"variant":"high"},` +
	`"salt":"n","clientSide":false,"version":1}}}`

// TestEvaluationAllocations: once a ruleset is parsed, evaluating a flag
// allocates nothing, whether it is served by a rule, a segment or a split,
// and the client's variation calls allocate nothing for a context whose
// exposure was already counted.
func TestEvaluationAllocations(t *testing.T) {
	if testing.CoverMode() != "" {
		t.Skip("coverage counters allocate")
	}
	for _, name := range []string{"small", "typical", "large"} {
		rs := benchRuleset(t, name)
		for _, ctx := range []Context{
			benchContexts[0],
			{"key": "member-7"},
			{"key": "x", "email": "a@acme.com"},
			{"key": "y", "email": "ab.7@example.io", "plan": "p7", "seats": 70},
		} {
			e := Evaluate(rs, "f", ctx)
			if e.Reason == ReasonError {
				t.Fatalf("%s: %+v", name, e)
			}
			if n := testing.AllocsPerRun(200, func() { Evaluate(rs, "f", ctx) }); n != 0 {
				t.Errorf("%s, context %v (%s %s): %v allocations per evaluation", name, ctx, e.Reason, e.RuleID, n)
			}
		}
	}

	c := benchClient(t, []byte(benchClientFlags))
	ctx := Context{"key": "user-1"}
	checks := map[string]func(){
		"BoolVariation":   func() { c.BoolVariation("b", ctx, false) },
		"StringVariation": func() { c.StringVariation("s", ctx, "") },
		"NumberVariation": func() { c.NumberVariation("n", ctx, 0) },
		"BoolDetail":      func() { c.BoolDetail("b", ctx, false) },
	}
	for name, fn := range checks {
		fn()
		if n := testing.AllocsPerRun(200, fn); n != 0 {
			t.Errorf("%s: %v allocations per call", name, n)
		}
	}
}

func BenchmarkEvaluate(b *testing.B) {
	for _, name := range []string{"small", "typical", "large"} {
		rs := benchRuleset(b, name)
		b.Run(name, func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				Evaluate(rs, "f", benchContexts[i&1023])
			}
		})
	}
}

func BenchmarkEvaluateParallel(b *testing.B) {
	rs := benchRuleset(b, "typical")
	b.ReportAllocs()
	b.RunParallel(func(pb *testing.PB) {
		i := 0
		for pb.Next() {
			Evaluate(rs, "f", benchContexts[i&1023])
			i++
		}
	})
}

func BenchmarkEvaluateAll(b *testing.B) {
	rs := benchRuleset(b, "many")
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		EvaluateAll(rs, benchContexts[i&1023], nil)
	}
}

func BenchmarkVariation(b *testing.B) {
	c := benchClient(b, []byte(benchClientFlags))
	b.Run("bool", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			c.BoolVariation("b", benchContexts[i&1023], false)
		}
	})
	// A split records a first exposure per context; after the first 1,024
	// calls each context has been seen.
	b.Run("split", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			c.StringVariation("s", benchContexts[i&1023], "")
		}
	})
	b.Run("parallel", func(b *testing.B) {
		b.ReportAllocs()
		b.RunParallel(func(pb *testing.PB) {
			i := 0
			for pb.Next() {
				c.BoolVariation("b", benchContexts[i&1023], false)
				i++
			}
		})
	})
}

func BenchmarkParseRuleset(b *testing.B) {
	for _, c := range benchCases() {
		b.Run(c.name, func(b *testing.B) {
			b.ReportAllocs()
			b.SetBytes(int64(len(c.json)))
			for i := 0; i < b.N; i++ {
				if _, err := ParseRuleset(c.json); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

func BenchmarkChecksum(b *testing.B) {
	data := benchCases()[1].json
	b.ReportAllocs()
	b.SetBytes(int64(len(data)))
	for i := 0; i < b.N; i++ {
		if _, err := Checksum(data); err != nil {
			b.Fatal(err)
		}
	}
}
