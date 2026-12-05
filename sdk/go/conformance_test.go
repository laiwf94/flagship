package flagship

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// TestConformance runs every case in packages/conformance/cases, the cases
// the TypeScript core, the Node, browser and edge SDKs and the server's
// evaluate route also pass. Each ruleset is evaluated directly and through a
// Client that received it, with its checksum, over a stream.

var conformanceDir = filepath.Join("..", "..", "packages", "conformance", "cases")

type conformanceExpect struct {
	Reason    Reason    `json:"reason"`
	Variant   string    `json:"variant"`
	Value     any       `json:"value"`
	ErrorCode ErrorCode `json:"errorCode"`
}

type conformanceCase struct {
	Name    string          `json:"name"`
	Ruleset json.RawMessage `json:"ruleset"`
	Tests   []struct {
		Name    string            `json:"name"`
		Flag    string            `json:"flag"`
		Context map[string]any    `json:"context"`
		Expect  conformanceExpect `json:"expect"`
	} `json:"tests"`
}

func loadConformanceCases(t *testing.T) []conformanceCase {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(conformanceDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	if len(files) == 0 {
		t.Fatalf("no conformance cases in %s", conformanceDir)
	}
	out := make([]conformanceCase, 0, len(files))
	for _, f := range files {
		data, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		var c conformanceCase
		if err := json.Unmarshal(data, &c); err != nil {
			t.Fatalf("%s: %v", f, err)
		}
		if c.Name == "" || len(c.Ruleset) == 0 {
			t.Fatalf("%s: a case needs a name and a ruleset", f)
		}
		out = append(out, c)
	}
	return out
}

// conformanceMismatch compares what the case expects with what an evaluator
// returned. Extra fields such as the rule ID are not part of the contract.
func conformanceMismatch(want conformanceExpect, reason Reason, variant string, value any, code ErrorCode) string {
	got := fmt.Sprintf("%s %q %#v", reason, variant, value)
	if reason == ReasonError {
		got = fmt.Sprintf("ERROR %s", code)
	}
	if want.Reason == ReasonError {
		if reason != ReasonError || code != want.ErrorCode {
			return fmt.Sprintf("want ERROR %s, got %s", want.ErrorCode, got)
		}
		return ""
	}
	if reason != want.Reason || variant != want.Variant || !reflect.DeepEqual(value, want.Value) {
		return fmt.Sprintf("want %s %q %#v, got %s", want.Reason, want.Variant, want.Value, got)
	}
	return ""
}

// withChecksum adds the checksum Go computes to a ruleset's JSON, as the
// server sends it.
func withChecksum(t *testing.T, ruleset []byte) string {
	t.Helper()
	sum, err := Checksum(ruleset)
	if err != nil {
		t.Fatal(err)
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, ruleset); err != nil {
		t.Fatal(err)
	}
	body := compact.String()
	return strings.TrimSuffix(body, "}") + fmt.Sprintf(`,"checksum":%q}`, sum)
}

func TestConformance(t *testing.T) {
	cases := loadConformanceCases(t)
	if len(cases) < 6 {
		t.Fatalf("only %d case files", len(cases))
	}
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			if len(c.Tests) == 0 && c.Name != "checksums" {
				t.Fatal("case has no tests")
			}
			rs, err := ParseRuleset(c.Ruleset)
			if err != nil {
				t.Fatalf("ruleset refused: %v", err)
			}

			t.Run("evaluate", func(t *testing.T) {
				for _, tc := range c.Tests {
					got := Evaluate(rs, tc.Flag, Context(tc.Context))
					if m := conformanceMismatch(tc.Expect, got.Reason, got.Variant, got.Value, got.ErrorCode); m != "" {
						t.Errorf("%s: %s", tc.Name, m)
					}
				}
			})

			t.Run("client", func(t *testing.T) {
				s := newFakeServer(t)
				cfg := testConfig(s)
				client := start(t, cfg)
				put := withChecksum(t, c.Ruleset)
				s.nextStream(t).send(fmt.Sprintf("id: %d\nevent: put\ndata: %s\n\n", rs.Version, put))
				ready(t, client)
				if client.Version() != rs.Version || client.Resyncs() != 0 {
					t.Fatalf("version %d, %d resyncs", client.Version(), client.Resyncs())
				}
				for _, tc := range c.Tests {
					d := client.Detail(tc.Flag, Context(tc.Context), nil)
					if m := conformanceMismatch(tc.Expect, d.Reason, d.Variant, d.Value, d.ErrorCode); m != "" {
						t.Errorf("%s: %s", tc.Name, m)
					}
				}
			})
		})
	}
}

func TestConformanceMismatch(t *testing.T) {
	hit := conformanceExpect{Reason: ReasonTargetingMatch, Variant: "on", Value: true}
	if m := conformanceMismatch(hit, ReasonTargetingMatch, "on", true, ""); m != "" {
		t.Error(m)
	}
	for _, got := range []struct {
		reason  Reason
		variant string
		value   any
	}{
		{ReasonDefault, "on", true},
		{ReasonTargetingMatch, "off", true},
		{ReasonTargetingMatch, "on", false},
		{ReasonTargetingMatch, "on", "true"},
	} {
		if conformanceMismatch(hit, got.reason, got.variant, got.value, "") == "" {
			t.Errorf("%+v should not match %+v", got, hit)
		}
	}
	missing := conformanceExpect{Reason: ReasonError, ErrorCode: ErrorFlagNotFound}
	if m := conformanceMismatch(missing, ReasonError, "", nil, ErrorFlagNotFound); m != "" {
		t.Error(m)
	}
	if conformanceMismatch(missing, ReasonError, "", nil, ErrorInvalidContext) == "" ||
		conformanceMismatch(missing, ReasonDefault, "on", true, "") == "" {
		t.Error("a different error or a result should not match an expected error")
	}
	// JSON variant values compare structurally, as decoded from the case.
	obj := conformanceExpect{Reason: ReasonDefault, Variant: "a", Value: map[string]any{"x": 1.0, "y": []any{"b"}}}
	if m := conformanceMismatch(obj, ReasonDefault, "a", map[string]any{"y": []any{"b"}, "x": 1.0}, ""); m != "" {
		t.Error(m)
	}
}
