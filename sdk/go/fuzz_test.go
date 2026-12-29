package flagship

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// Fuzz tests for the ruleset decoder: the JavaScript-compatible JSON parser
// and ParseRuleset, ParseFlag and ParseSegment on top of it. `go test` runs
// each target on its seed corpus (the conformance cases, the checksum
// vectors, the benchmark rulesets and the inputs in testdata/fuzz); `go test
// -fuzz FuzzParseRuleset` and the others search for new inputs.
//
// None of them may panic. Beyond that:
//
//   - the parser accepts exactly the documents encoding/json accepts, except
//     ones nested deeper than maxJSONDepth, and decodes the same values, once
//     invalid UTF-8 is replaced as JavaScript replaces it;
//   - canonical JSON of an accepted value parses back to itself;
//   - parsing is deterministic, issues included, though Go randomises map
//     order;
//   - an accepted ruleset has a checksum and every flag in it evaluates
//     without panicking to one of its own variants, or to an error that a
//     caller falls back on.

// fuzzSeeds are inputs worth starting from: valid documents and their
// pieces, plus JSON the parser treats unusually.
func fuzzSeeds(f *testing.F) (rulesets, flags, segments [][]byte) {
	f.Helper()
	files, err := filepath.Glob(filepath.Join(conformanceDir, "*.json"))
	if err != nil || len(files) == 0 {
		f.Fatalf("no conformance cases in %s", conformanceDir)
	}
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			f.Fatal(err)
		}
		var c struct {
			Ruleset json.RawMessage `json:"ruleset"`
			Snap    json.RawMessage `json:"snapshot"`
		}
		if err := json.Unmarshal(data, &c); err != nil {
			f.Fatalf("%s: %v", file, err)
		}
		for _, raw := range []json.RawMessage{c.Ruleset, c.Snap} {
			if len(raw) == 0 {
				continue
			}
			rulesets = append(rulesets, raw)
			var parts struct {
				Flags    map[string]json.RawMessage `json:"flags"`
				Segments map[string]json.RawMessage `json:"segments"`
			}
			if json.Unmarshal(raw, &parts) == nil {
				for _, v := range parts.Flags {
					flags = append(flags, v)
				}
				for _, v := range parts.Segments {
					segments = append(segments, v)
				}
			}
		}
	}
	for _, c := range benchCases()[:3] {
		rulesets = append(rulesets, c.json)
	}
	return rulesets, flags, segments
}

var oddJSON = []string{
	``, ` `, `null`, `0`, `-0`, `1e400`, `-1e400`, `1E-400`, `0.5e+3`, `01`, `1.`, `.5`, `-`, `+1`,
	`"😀"`, `"\ud83d"`, `"\ude00\ud83d"`, `"é\/\b\f\n\r\t"`, "\"\xff\xfe\"", "\"\x01\"",
	`"\x"`, `"\u12"`, `"`, `[`, `[1,]`, `{"a":1,}`, `{"a" 1}`, `{1:2}`, `[] []`, `tru`, `nul`,
	`{"b":1,"a":2,"1":3,"0":4,"4294967295":5,"4294967294":6,"01":7}`, `{"a":1,"a":2}`,
	`{"__proto__":{"x":1}}`, `[[[[[[[[[[]]]]]]]]]]`, `{"a":[{"b":{"c":[null,true,false]}}]}`,
}

func FuzzParseJSON(f *testing.F) {
	rulesets, flags, segments := fuzzSeeds(f)
	for _, seed := range append(append(rulesets, flags...), segments...) {
		f.Add(seed)
	}
	for _, s := range oddJSON {
		f.Add([]byte(s))
	}
	f.Add(bytes.Repeat([]byte("["), maxJSONDepth+1))
	f.Add(append(bytes.Repeat([]byte("["), maxJSONDepth), bytes.Repeat([]byte("]"), maxJSONDepth)...))
	f.Fuzz(func(t *testing.T, data []byte) {
		v, err := parseJSValue(data)
		// JavaScript decodes the bytes before JSON.parse sees them, so
		// encoding/json gets the text with invalid UTF-8 already replaced.
		text := []byte(decodeUTF8(data))
		valid := json.Valid(text)
		if err != nil {
			if valid && !errors.Is(err, errJSONDepth) {
				t.Fatalf("encoding/json accepts %q, this parser says %v", data, err)
			}
			return
		}
		if !valid {
			t.Fatalf("encoding/json rejects %q, this parser accepted %#v", data, plain(v))
		}
		if !isJSONValue(v) {
			// Only a number too large for a double, decoded as ±Infinity
			// as JSON.parse does, has no JSON form; encoding/json refuses it.
			var std any
			if json.Unmarshal(text, &std) == nil {
				t.Fatalf("%q decoded to a value with no JSON form", data)
			}
			if _, ok := appendCanonical(nil, v); ok {
				t.Fatalf("canonical JSON written for an infinite number in %q", data)
			}
			return
		}
		var std any
		if err := json.Unmarshal(text, &std); err != nil {
			t.Fatalf("encoding/json fails on %q: %v", data, err)
		}
		if got := plain(v); !reflect.DeepEqual(got, std) {
			t.Fatalf("%q decodes to %#v, encoding/json to %#v", data, got, std)
		}
		canonical, ok := appendCanonical(nil, v)
		if !ok {
			t.Fatalf("no canonical JSON for %q", data)
		}
		again, err := parseJSValue(canonical)
		if err != nil {
			t.Fatalf("canonical JSON %q of %q does not parse: %v", canonical, data, err)
		}
		if twice, _ := appendCanonical(nil, again); !bytes.Equal(twice, canonical) {
			t.Fatalf("canonical JSON is not stable for %q: %q then %q", data, canonical, twice)
		}
		if !reflect.DeepEqual(plain(again), std) {
			t.Fatalf("canonical JSON %q of %q decodes to a different value", canonical, data)
		}
	})
}

// sameOutcome fails unless two parses of the same input agree exactly.
func sameOutcome(t *testing.T, data []byte, err1, err2 error) {
	t.Helper()
	if (err1 == nil) != (err2 == nil) || (err1 != nil && err1.Error() != err2.Error()) {
		t.Fatalf("parsing %q twice gave %v and %v", data, err1, err2)
	}
	if err1 == nil {
		return
	}
	var ve *ValidationError
	if !errors.As(err1, &ve) || len(ve.Issues) == 0 {
		t.Fatalf("%q: want a *ValidationError with issues, got %#v", data, err1)
	}
	for _, issue := range ve.Issues {
		if issue.Message == "" {
			t.Fatalf("%q: an issue at %q has no message", data, issue.Path)
		}
	}
}

// fuzzContexts reach rules, splits by key and by attribute, and an invalid
// context.
var fuzzContexts = []Context{
	{"key": "user-1"},
	{"key": "user-2", "email": "a@example.com", "plan": "pro", "seats": 10, "appVersion": "1.2.3",
		"country": "de", "tags": []any{"a", "b"}, "beta": true},
	{"key": "member-7", "email": "ab.7@example.io", "plan": "p7", "seats": 70.5},
	{"email": "no-key@example.com"},
}

// checkEvaluations evaluates every flag of rs and fails on a result that a
// caller could not use.
func checkEvaluations(t *testing.T, data []byte, rs *Ruleset) {
	t.Helper()
	for key, flag := range rs.Flags {
		for _, ctx := range fuzzContexts {
			e := Evaluate(rs, key, ctx)
			if e.Reason == ReasonError {
				if e.ErrorCode == "" || e.Message == "" {
					t.Fatalf("%q: flag %q gave an error without a code or message: %+v", data, key, e)
				}
				if e.ErrorCode == ErrorMalformedFlag || e.ErrorCode == ErrorPrerequisiteCycle {
					t.Fatalf("%q: validation passed a flag %q that evaluates to %s", data, key, e.ErrorCode)
				}
				continue
			}
			found := false
			for _, v := range flag.Variants {
				if v.Key == e.Variant {
					found = reflect.DeepEqual(v.Value, e.Value)
					break
				}
			}
			if !found {
				t.Fatalf("%q: flag %q served %q, not one of its variants", data, key, e.Variant)
			}
		}
	}
	all := EvaluateAll(rs, fuzzContexts[1], nil)
	if len(all) != len(rs.Flags) {
		t.Fatalf("%q: EvaluateAll returned %d of %d flags", data, len(all), len(rs.Flags))
	}
}

func FuzzParseRuleset(f *testing.F) {
	rulesets, _, _ := fuzzSeeds(f)
	for _, seed := range rulesets {
		f.Add(seed)
	}
	f.Add([]byte(`{"environment":"e","version":1,"flags":{},"segments":{}}`))
	f.Add([]byte(`{"environment":"e","version":1,"flags":{"a":` + boolFlag("b", true) + `},"segments":{}}`))
	f.Add([]byte(`{"environment":"e","version":1e400,"flags":[],"segments":null}`))
	f.Fuzz(func(t *testing.T, data []byte) {
		rs, err := ParseRuleset(data)
		_, err2 := ParseRuleset(data)
		sameOutcome(t, data, err, err2)
		if err != nil {
			return
		}
		if _, err := Checksum(data); err != nil {
			t.Fatalf("%q was accepted but has no checksum: %v", data, err)
		}
		checkEvaluations(t, data, rs)
	})
}

func FuzzParseFlag(f *testing.F) {
	_, flags, _ := fuzzSeeds(f)
	for _, seed := range flags {
		f.Add(seed)
	}
	f.Add([]byte(boolFlag("a", true)))
	f.Add([]byte(splitFlag("s")))
	f.Add([]byte(segmentRuleFlag("m", "beta")))
	f.Fuzz(func(t *testing.T, data []byte) {
		flag, err := ParseFlag(data)
		_, err2 := ParseFlag(data)
		sameOutcome(t, data, err, err2)
		if err != nil {
			return
		}
		// A patch may refer to segments and prerequisites the ruleset does
		// not have; evaluation must still cope.
		rs := &Ruleset{Flags: map[string]*Flag{flag.Key: flag}, Segments: map[string]*Segment{}}
		for _, ctx := range fuzzContexts {
			e := Evaluate(rs, flag.Key, ctx)
			if e.Reason == ReasonError && (e.ErrorCode == "" || e.Message == "") {
				t.Fatalf("%q: an error without a code or message: %+v", data, e)
			}
		}
	})
}

func FuzzParseSegment(f *testing.F) {
	_, _, segments := fuzzSeeds(f)
	for _, seed := range segments {
		f.Add(seed)
	}
	f.Add([]byte(segmentOf("beta", "a", "b")))
	f.Fuzz(func(t *testing.T, data []byte) {
		seg, err := ParseSegment(data)
		_, err2 := ParseSegment(data)
		sameOutcome(t, data, err, err2)
		if err != nil {
			return
		}
		// A member is a context of the segment's kind with that key.
		member := func(key string) *evalContext {
			ctx := Context{"key": key}
			if seg.ContextKind != "" {
				ctx = Context{"kind": "multi", seg.ContextKind: map[string]any{"key": key}}
			}
			ec, ok := readContext(ctx)
			if !ok {
				t.Fatalf("%q: no context for member %q", data, key)
			}
			return &ec
		}
		for _, key := range seg.Included {
			if !seg.isExcluded(key) && !inSegment(seg, member(key)) {
				t.Fatalf("%q: included key %q is not in the segment", data, key)
			}
		}
		for _, key := range seg.Excluded {
			if inSegment(seg, member(key)) {
				t.Fatalf("%q: excluded key %q is in the segment", data, key)
			}
		}
		for _, ctx := range fuzzContexts {
			if ec, ok := readContext(ctx); ok {
				inSegment(seg, &ec)
			}
		}
	})
}
