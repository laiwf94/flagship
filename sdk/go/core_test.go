package flagship

import (
	"encoding/hex"
	"errors"
	"math"
	"strings"
	"testing"
)

// Hand-written cases that run with a plain `go test`. The exhaustive
// comparison with the TypeScript core is vectors_test.go.

func TestMurmur3PublishedVectors(t *testing.T) {
	cases := []struct {
		in   string
		seed uint32
		want uint32
	}{
		{"", 0, 0x00000000},
		{"", 1, 0x514e28b7},
		{"", 0xffffffff, 0x81f16f39},
		{"test", 0, 0xba6bd213},
		{"hello", 0, 0x248bfa47},
		{"Hello, world!", 0, 0xc0363e43},
		{"The quick brown fox jumps over the lazy dog", 0, 0x2e4ff723},
	}
	for _, c := range cases {
		if got := murmur3(c.seed, c.in); got != c.want {
			t.Errorf("murmur3(%q, %d) = %#x, want %#x", c.in, c.seed, got, c.want)
		}
	}
	// Parts hash as their concatenation, whatever the split.
	whole := murmur3(0, "flag-salt:user-12345")
	for i := 0; i <= len("flag-salt:user-12345"); i++ {
		s := "flag-salt:user-12345"
		if got := murmur3(0, s[:i], s[i:]); got != whole {
			t.Fatalf("split at %d: %#x, want %#x", i, got, whole)
		}
	}
	// Invalid UTF-8 hashes as U+FFFD, as a lone surrogate does in TypeScript.
	if murmur3(0, "\xffx") != murmur3(0, "�x") {
		t.Error("invalid UTF-8 should hash as U+FFFD")
	}
}

func TestJSNumberString(t *testing.T) {
	cases := map[float64]string{
		0: "0", math.Copysign(0, -1): "0", 1: "1", -1: "-1", 1.5: "1.5", 0.1: "0.1",
		100: "100", 1e21: "1e+21", 1e20: "100000000000000000000", 123e-20: "1.23e-18",
		0.000001: "0.000001", 0.0000001: "1e-7", 5e-324: "5e-324",
		1.7976931348623157e308: "1.7976931348623157e+308", 9007199254740993: "9007199254740992",
		-1.5e-10: "-1.5e-10", 123456789012: "123456789012", math.Inf(1): "Infinity",
	}
	for f, want := range cases {
		if got := jsNumberString(f); got != want {
			t.Errorf("jsNumberString(%v) = %q, want %q", f, got, want)
		}
	}
}

func TestSemver(t *testing.T) {
	v, ok := parseSemver("1.2.3-beta.11+sha.5114f85")
	if !ok || v.major != 1 || v.minor != 2 || v.patch != 3 || v.prerelease != "beta.11" {
		t.Fatalf("parse: %+v %v", v, ok)
	}
	if v, ok := parseSemver("v2.1"); !ok || v.major != 2 || v.minor != 1 || v.patch != 0 {
		t.Fatalf("v2.1: %+v %v", v, ok)
	}
	for _, bad := range []string{
		"", "1.", "01.2.3", "1.02.3", "1.2.3-", "1.2.3-01", "1.2.3+", "x.y.z", "1.2.3.4",
		"99999999999999999999.0.0", "1.0.0-99999999999999999999", "1.0.0-" + strings.Repeat("a", 300),
		"9007199254740992", "1.2.3-a..b", "1.2.3+a..b", "v", " 1.2.3",
	} {
		if _, ok := parseSemver(bad); ok {
			t.Errorf("parseSemver(%q) accepted", bad)
		}
	}
	if _, ok := parseSemver("9007199254740991.0.0-0.a-b.-"); !ok {
		t.Error("largest safe major and odd identifiers should parse")
	}
	chain := []string{
		"1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2",
		"1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.1", "1.1.0", "2.0.0",
	}
	sign := func(n int) int {
		switch {
		case n < 0:
			return -1
		case n > 0:
			return 1
		}
		return 0
	}
	for i, a := range chain {
		for j, b := range chain {
			va, _ := parseSemver(a)
			vb, _ := parseSemver(b)
			if got := sign(compareSemver(va, vb)); got != sign(i-j) {
				t.Errorf("compare(%s, %s) = %d, want %d", a, b, got, sign(i-j))
			}
		}
	}
	a, _ := parseSemver("1.0.0+a")
	b, _ := parseSemver("1.0.0+b")
	if compareSemver(a, b) != 0 {
		t.Error("build metadata should not affect precedence")
	}
}

func TestPatterns(t *testing.T) {
	matches := []struct {
		pattern, input string
		want           bool
	}{
		{"@acme\\.com$", "ann@acme.com", true},
		{"@acme\\.com$", "ann@acme.com.evil", false},
		{"^[a-m]", "kate", true},
		{"^[a-m]", "zed", false},
		{"colou?r", "my colour", true},
		{"^(ab|cd){2}$", "abcd", true},
		{"^(ab|cd){2}$", "abc", false},
		{"^\\d{3}-\\d{4}$", "555-1234", true},
		{"^.$", "😀", true},
		{"^..$", "😀", false},
		{"^[^\\d\\s]+$", "abc", true},
		{"^[^\\d\\s]+$", "ab c", false},
		{"\\s", "a　b", true},
		{"^.*$", "a\nb", false},
		{"a{2,}", "caab", true},
		{"(a+)+$", strings.Repeat("a", 1000) + "!", false},
		{"x", strings.Repeat("a", 1024) + "x", false},
		{"x", strings.Repeat("a", 1023) + "x", true},
		{"[\\-a]", "-", true},
		{"[a-]", "-", true},
		{"$", "", true},
		{"^$", "", true},
		{"", "anything", true},
	}
	for _, m := range matches {
		if got := matchesPattern(m.pattern, m.input); got != m.want {
			t.Errorf("matches(%q, %.20q) = %v, want %v", m.pattern, m.input, got, m.want)
		}
	}
	problems := map[string]string{
		"(a":                     `missing ")" at position 0`,
		"a)":                     `unmatched ")" at position 1`,
		"*a":                     "nothing to repeat at position 0",
		"a**":                    "quantifier after quantifier at position 2",
		"^*":                     "nothing to repeat at position 0",
		"a{2,1}":                 "repeat range is backwards at position 1",
		"a{101}":                 "repeat counts are limited to 100 at position 1",
		"a{x}":                   "expected a number at position 2",
		"a{1":                    `expected "}" at position 3`,
		"(?=a)":                  "lookaround and named groups are not supported at position 0",
		"\\1":                    "backreferences are not supported at position 0",
		"\\b":                    `unsupported escape "\b" at position 0`,
		"[\\1]":                  `unsupported escape "\1" at position 1`,
		"[]":                     "empty character class at position 0",
		"[a":                     `missing "]" at position 0`,
		"[z-a]":                  "range out of order at position 3",
		"[\\d-z]":                "a range needs single characters at both ends at position 4",
		"]":                      `unescaped "]" at position 0`,
		"a\\":                    `pattern ends with "\" at position 1`,
		"😀]":                     `unescaped "]" at position 1`,
		"(a{100}){100}":          "pattern is too complex at position 0",
		strings.Repeat("a", 257): "patterns are limited to 256 characters at position 256",
	}
	for pattern, want := range problems {
		if got := patternProblem(pattern); got != want {
			t.Errorf("patternProblem(%q) = %q, want %q", pattern, got, want)
		}
		if matchesPattern(pattern, "a") {
			t.Errorf("an invalid pattern %q matched", pattern)
		}
	}
	if p := patternProblem("a{1000001}"); p != "number too large at position 2" {
		t.Errorf("large repeat: %q", p)
	}
}

const sample = `{
  "environment": "production",
  "version": 3,
  "flags": {
    "checkout": {
      "key": "checkout", "type": "string",
      "variants": [{"key": "old", "value": "v1"}, {"key": "new", "value": "v2", "name": "New"}],
      "enabled": true, "offVariant": "old",
      "prerequisites": [{"flag": "kill", "variant": "on"}],
      "rules": [
        {"id": "staff", "clauses": [{"attribute": "email", "operator": "matches", "values": ["@acme\\.com$"]}], "serve": {"variant": "new"}},
        {"id": "beta", "clauses": [{"operator": "inSegment", "segments": ["beta"]}], "serve": {"variant": "new"}},
        {"id": "apps", "clauses": [{"attribute": "app", "operator": "semverGt", "values": ["2.0.0"]}, {"attribute": "groups", "operator": "in", "values": ["eu"], "negate": true}], "serve": {"variant": "new"}}
      ],
      "fallthrough": {"rollout": {"bucketBy": "org", "variants": [{"variant": "new", "weight": 50000}, {"variant": "old", "weight": 50000}]}},
      "salt": "checkout", "clientSide": true, "version": 7
    },
    "kill": {
      "key": "kill", "type": "boolean",
      "variants": [{"key": "on", "value": true}, {"key": "off", "value": false}],
      "enabled": true, "offVariant": "off", "prerequisites": [], "rules": [],
      "fallthrough": {"variant": "on"}, "salt": "kill", "clientSide": false, "version": 1
    }
  },
  "segments": {
    "beta": {"key": "beta", "included": ["bob"], "excluded": ["eve"], "version": 1,
      "rules": [{"id": "r", "clauses": [{"attribute": "age", "operator": "gte", "values": [65]}]}]}
  }
}`

func mustParse(t *testing.T, data string) *Ruleset {
	t.Helper()
	rs, err := ParseRuleset([]byte(data))
	if err != nil {
		t.Fatal(err)
	}
	return rs
}

func TestEvaluate(t *testing.T) {
	rs := mustParse(t, sample)
	cases := []struct {
		name   string
		ctx    Context
		reason Reason
		value  any
		rule   string
	}{
		{"regex rule", Context{"key": "a", "email": "ann@acme.com"}, ReasonTargetingMatch, "v2", "staff"},
		{"included", Context{"key": "bob"}, ReasonTargetingMatch, "v2", "beta"},
		{"segment rule with a Go int", Context{"key": "carl", "age": 70}, ReasonTargetingMatch, "v2", "beta"},
		{"excluded wins", Context{"key": "eve", "age": 70, "org": "o1"}, ReasonSplit, nil, ""},
		{"semver and negated list", Context{"key": "x", "app": "2.1.0", "groups": []string{"us"}}, ReasonTargetingMatch, "v2", "apps"},
		{"negated list hit", Context{"key": "x", "app": "2.1.0", "groups": []any{"eu"}, "org": "o2"}, ReasonSplit, nil, ""},
	}
	for _, c := range cases {
		got := Evaluate(rs, "checkout", c.ctx)
		if got.Reason != c.reason || got.RuleID != c.rule || (c.value != nil && got.Value != c.value) {
			t.Errorf("%s: %+v", c.name, got)
		}
	}
	// The split is sticky per bucketBy value and falls back to the key.
	a := Evaluate(rs, "checkout", Context{"key": "u1", "org": "same"})
	b := Evaluate(rs, "checkout", Context{"key": "u2", "org": "same"})
	if a.Variant != b.Variant {
		t.Error("contexts in one org should share a bucket")
	}
	if Evaluate(rs, "missing", Context{"key": "a"}).ErrorCode != ErrorFlagNotFound {
		t.Error("missing flag")
	}
	for _, ctx := range []Context{nil, {}, {"key": ""}, {"key": 5}} {
		if Evaluate(rs, "checkout", ctx).ErrorCode != ErrorInvalidContext {
			t.Errorf("context %v should be invalid", ctx)
		}
	}
	rs.Flags["kill"].Enabled = false
	if got := Evaluate(rs, "checkout", Context{"key": "a"}); got.Reason != ReasonPrerequisiteFailed || got.Value != "v1" {
		t.Errorf("prerequisite off: %+v", got)
	}
	if got := Evaluate(rs, "kill", Context{"key": "a"}); got.Reason != ReasonDisabled || got.Value != false {
		t.Errorf("kill switch: %+v", got)
	}
	all := EvaluateAll(rs, Context{"key": "a"}, func(f *Flag) bool { return f.ClientSide })
	if len(all) != 1 || all["checkout"].Reason == "" {
		t.Errorf("EvaluateAll: %+v", all)
	}
	if len(EvaluateAll(rs, Context{"key": "a"}, nil)) != 2 {
		t.Error("EvaluateAll with no filter")
	}
}

func TestEvaluateHandBuiltRuleset(t *testing.T) {
	// Built in Go rather than parsed: no indexes and no compiled patterns.
	flag := &Flag{
		Key: "f", Type: "boolean", Enabled: true, OffVariant: "off", Salt: "f",
		Variants: []Variant{{Key: "on", Value: true}, {Key: "off", Value: false}},
		Rules: []Rule{{ID: "r", Clauses: []Clause{
			{Operator: "matches", Attribute: "email", Values: []ClauseValue{{Kind: KindString, String: "@x\\.io$"}}},
			{Operator: "inSegment", Segments: []string{"s"}},
		}, Serve: Serve{Variant: "on"}}},
		Fallthrough: Serve{Variant: "off"},
	}
	rs := &Ruleset{
		Flags:    map[string]*Flag{"f": flag},
		Segments: map[string]*Segment{"s": {Key: "s", Included: []string{"a"}}},
	}
	if got := Evaluate(rs, "f", Context{"key": "a", "email": "a@x.io"}); got.Value != true {
		t.Errorf("hand-built: %+v", got)
	}
	if got := Evaluate(rs, "f", Context{"key": "b", "email": "b@x.io"}); got.Value != false {
		t.Errorf("hand-built, not in segment: %+v", got)
	}
	flag.Fallthrough = Serve{Variant: "gone"}
	if got := Evaluate(rs, "f", Context{"key": "b"}); got.ErrorCode != ErrorMalformedFlag {
		t.Errorf("missing variant: %+v", got)
	}
	flag.Prerequisites = []Prerequisite{{Flag: "f", Variant: "on"}}
	if got := Evaluate(rs, "f", Context{"key": "b"}); got.ErrorCode != ErrorPrerequisiteCycle {
		t.Errorf("cycle: %+v", got)
	}
}

func issuesOf(t *testing.T, err error) []ValidationIssue {
	t.Helper()
	var verr *ValidationError
	if !errors.As(err, &verr) {
		t.Fatalf("want a *ValidationError, got %v", err)
	}
	return verr.Issues
}

func TestValidation(t *testing.T) {
	bad := strings.Replace(sample, `"version": 3,`, `"version": 3, "extra": 1,`, 1)
	_, err := ParseRuleset([]byte(bad))
	if got := issuesOf(t, err); len(got) != 1 || got[0] != (ValidationIssue{"", `unknown field "extra"`}) {
		t.Errorf("extra field: %+v", got)
	}
	cycle := strings.Replace(sample, `"prerequisites": [], "rules": [],`,
		`"prerequisites": [{"flag": "checkout", "variant": "new"}], "rules": [],`, 1)
	_, err = ParseRuleset([]byte(cycle))
	want := []ValidationIssue{
		{"flags.kill.prerequisites", "prerequisites form a cycle: checkout -> kill -> checkout"},
	}
	if got := issuesOf(t, err); len(got) != 1 || got[0] != want[0] {
		t.Errorf("cycle: %+v", got)
	}
	_, err = ParseRuleset([]byte(`{"environment": "e", "version": 1, "flags": {}, "segments": {}, "checksum": "abc"}`))
	if got := issuesOf(t, err); got[0].Message != "must be 64 lowercase hex digits" {
		t.Errorf("checksum: %+v", got)
	}
	if _, err := ParseRuleset([]byte(`{"environment": "e", `)); err == nil || !strings.Contains(err.Error(), "invalid JSON") {
		t.Errorf("truncated JSON: %v", err)
	}
	if _, err := ParseFlag([]byte(`[]`)); err == nil {
		t.Error("ParseFlag accepted an array")
	}
	f, err := ParseFlag([]byte(`{"key": "f", "type": "number", "variants": [{"key": "a", "value": 1}, {"key": "b", "value": 2.5}],
		"enabled": true, "offVariant": "a", "prerequisites": [], "rules": [], "fallthrough": {"variant": "b"},
		"salt": "s", "clientSide": false, "version": 0}`))
	if err != nil || f.Variants[1].Value != 2.5 {
		t.Fatalf("ParseFlag: %v %+v", err, f)
	}
	seg, err := ParseSegment([]byte(`{"key": "s", "included": ["a"], "excluded": [], "version": 0,
		"rules": [{"id": "r", "clauses": [{"attribute": "x", "operator": "lt", "values": [1, 2]}]}]}`))
	if seg != nil || issuesOf(t, err)[0] != (ValidationIssue{"rules[0].clauses[0].values", `"lt" takes exactly one value`}) {
		t.Errorf("ParseSegment: %v", err)
	}
	if !strings.Contains(err.Error(), `rules[0].clauses[0].values: "lt" takes exactly one value`) {
		t.Errorf("error text: %v", err)
	}
}

func TestJSONDecoding(t *testing.T) {
	v, err := parseJSValue([]byte(`{"b": 1, "10": 2, "a": {"x": [true, null, "😀é\n"]}, "2": 3, "b": 4, "4294967295": 5}`))
	if err != nil {
		t.Fatal(err)
	}
	o := v.(*jsObject)
	if strings.Join(o.keys, ",") != "2,10,b,a,4294967295" || o.vals["b"] != 4.0 {
		t.Errorf("key order or last value: %v %v", o.keys, o.vals)
	}
	inner := o.vals["a"].(*jsObject).vals["x"].([]any)
	if inner[2] != "😀é\n" {
		t.Errorf("escapes: %q", inner[2])
	}
	// {"x":[true,null,"😀é\n"]}: "😀" counts 2 UTF-16 units, "é" 1, the escape 2.
	if n := jsonLen(o.vals["a"]); n != 25 {
		t.Errorf("jsonLen: %d", n)
	}
	if v, _ := parseJSValue([]byte(`"\ud800x"`)); v != "�x" {
		t.Errorf("lone surrogate: %q", v)
	}
	if v, _ := parseJSValue([]byte(`1e400`)); !math.IsInf(v.(float64), 1) {
		t.Errorf("overflow should be +Inf like JSON.parse, got %v", v)
	}
	for _, bad := range []string{``, `{`, `[1,]`, `{"a" 1}`, `01`, `1.`, `"a`, "\"\x01\"", `nul`, `{"a":1}x`, `"\x"`, `"\u12"`, `-`, `1e`} {
		if _, err := parseJSValue([]byte(bad)); err == nil {
			t.Errorf("parseJSValue(%q) accepted", bad)
		}
	}
	deep := strings.Repeat("[", 600) + strings.Repeat("]", 600)
	if _, err := parseJSValue([]byte(deep)); err == nil {
		t.Error("deep nesting accepted")
	}
}

// TestDecodeUTF8 holds invalid UTF-8 to what Node's TextDecoder makes of
// it: one U+FFFD per maximal subpart, in JSON strings and in stream lines.
func TestDecodeUTF8(t *testing.T) {
	const r = "efbfbd"
	for _, c := range []struct{ in, want string }{
		{"ff", r}, {"fffe", r + r}, {"e282", r}, {"e282ac", "e282ac"}, {"e2", r}, {"e228", r + "28"},
		{"c0af", r + r}, {"c1bf", r + r}, {"eda080", r + r + r}, {"edbfbf", r + r + r},
		{"f4908080", r + r + r + r}, {"f5", r}, {"f08f8080", r + r + r + r}, {"f0908080", "f0908080"},
		{"f0", r}, {"f090", r}, {"f09080", r}, {"f09080e282ac", r + "e282ac"}, {"80", r}, {"bf80", r + r},
		{"e0", r}, {"e09f80", r + r + r}, {"e0a080", "e0a080"}, {"c2", r}, {"c241", r + "41"},
		{"61ff62", "61" + r + "62"}, {"f48fbfbf", "f48fbfbf"}, {"f8888080", r + r + r + r},
		{"eebfbf", "eebfbf"}, {"dfbf", "dfbf"},
	} {
		in, _ := hex.DecodeString(c.in)
		want, _ := hex.DecodeString(c.want)
		if got := decodeUTF8(in); got != string(want) {
			t.Errorf("decodeUTF8(%s) = %x, want %s", c.in, got, c.want)
		}
		// In a JSON string, on the fast path and after an escape.
		for _, doc := range [][]byte{
			append(append([]byte(`"`), in...), '"'),
			append(append([]byte(`"\n`), in...), '"'),
		} {
			v, err := parseJSValue(doc)
			if err != nil {
				t.Fatalf("%q: %v", doc, err)
			}
			if s := strings.TrimPrefix(v.(string), "\n"); s != string(want) {
				t.Errorf("JSON string %q decodes to %x, want %s", doc, s, c.want)
			}
		}
		if got := text(in); got != string(want) {
			t.Errorf("stream text %s = %x, want %s", c.in, got, c.want)
		}
	}
}
