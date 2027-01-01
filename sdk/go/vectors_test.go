package flagship

import (
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"strings"
	"testing"
)

// TestVectors replays vectors that packages/core/src/goSdk.test.ts generates
// from the TypeScript core and writes to $FLAGSHIP_GO_VECTORS. That test
// runs this one as part of the repository's test suite; a plain `go test`
// without the variable skips it.

type vectors struct {
	Murmur []struct {
		Input string
		Seed  uint32
		Hash  uint32
	}
	Buckets []struct {
		Salt, Value string
		Bucket      int
	}
	Numbers []struct {
		Value float64
		Text  string
	}
	Semver []struct {
		Input  string
		Parsed *struct {
			Major, Minor, Patch uint64
			Prerelease          []json.RawMessage
		}
	}
	SemverOrder []struct {
		A, B string
		Sign int
	}
	Timestamps []struct {
		Input  string
		Millis *float64
	}
	Zones []struct {
		Rule    string
		Offsets [][2]int64
	}
	Windows []struct {
		Text   string
		Window *struct {
			Days       int
			Start, End int64
		}
		Rule   string
		Inside [][2]any
	}
	Patterns []struct {
		Pattern string
		Problem *string
		Inputs  []struct {
			Input string
			Match bool
		}
	}
	Validation []struct {
		Kind   string
		JSON   string `json:"json"`
		Issues []ValidationIssue
	}
	Evaluations []struct {
		Ruleset string
		// Files holds membership files by SHA-256, to attach to the segments that name them.
		Files map[string][]byte
		Tests []struct {
			Flag    string
			Context any
			Result  struct {
				Reason    Reason
				Variant   string
				Value     any
				RuleID    string `json:"ruleId"`
				ErrorCode ErrorCode
				Message   string
			}
		}
	}
	ContextKeys []struct {
		Context any
		Key     *string
	}
	Catalogs []struct {
		PrivateAttributes    []string
		AllAttributesPrivate bool
		MaxContexts          int
		Steps                []struct {
			Op      string
			Context any
		}
		Reports []*string
		Dropped int64
		Size    int
	}
	BigSegments []struct {
		File     []byte
		Error    *string
		Size     int
		Checksum uint32
		Probes   []struct {
			Key    string
			Member bool
		}
	}
}

// mismatches stops a subtest after a screenful of differences.
type mismatches struct {
	t *testing.T
	n int
}

func (m *mismatches) report(format string, args ...any) {
	m.t.Helper()
	m.t.Errorf(format, args...)
	m.n++
	if m.n >= 20 {
		m.t.FailNow()
	}
}

func TestVectors(t *testing.T) {
	file := os.Getenv("FLAGSHIP_GO_VECTORS")
	if file == "" {
		t.Skip("FLAGSHIP_GO_VECTORS is not set; goSdk.test.ts in packages/core sets it")
	}
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(data, &v); err != nil {
		t.Fatal(err)
	}

	t.Run("murmur", func(t *testing.T) {
		m := &mismatches{t: t}
		for _, c := range v.Murmur {
			if got := murmur3(c.Seed, c.Input); got != c.Hash {
				m.report("murmur3(%q, %d) = %d, want %d", c.Input, c.Seed, got, c.Hash)
			}
		}
	})

	t.Run("buckets", func(t *testing.T) {
		m := &mismatches{t: t}
		for _, c := range v.Buckets {
			if got := bucketOf(c.Salt, c.Value); got != c.Bucket {
				m.report("bucketOf(%q, %q) = %d, want %d", c.Salt, c.Value, got, c.Bucket)
			}
		}
	})

	t.Run("numbers", func(t *testing.T) {
		m := &mismatches{t: t}
		for _, c := range v.Numbers {
			if got := jsNumberString(c.Value); got != c.Text {
				m.report("jsNumberString(%v) = %q, want %q", c.Value, got, c.Text)
			}
		}
	})

	t.Run("timestamps", func(t *testing.T) {
		m := &mismatches{t: t}
		for _, c := range v.Timestamps {
			got, ok := parseTimestamp(c.Input)
			switch {
			case ok != (c.Millis != nil):
				m.report("parseTimestamp(%q) ok = %v, want %v", c.Input, ok, c.Millis != nil)
			case ok && got != *c.Millis:
				m.report("parseTimestamp(%q) = %v, want %v", c.Input, got, *c.Millis)
			}
		}
	})

	t.Run("zones", func(t *testing.T) {
		m := &mismatches{t: t}
		for _, c := range v.Zones {
			zone, ok := parseZoneRule(c.Rule)
			if ok != (c.Offsets != nil) {
				m.report("parseZoneRule(%q) ok = %v, want %v", c.Rule, ok, c.Offsets != nil)
				continue
			}
			for _, o := range c.Offsets {
				if got := zone.offset(o[0]); got != o[1] {
					m.report("offset of %q at %d = %d, want %d", c.Rule, o[0], got, o[1])
				}
			}
		}
	})

	t.Run("windows", func(t *testing.T) {
		m := &mismatches{t: t}
		for _, c := range v.Windows {
			w, ok := parseWindow(c.Text)
			if ok != (c.Window != nil) {
				m.report("parseWindow(%q) ok = %v, want %v", c.Text, ok, c.Window != nil)
				continue
			}
			if !ok {
				continue
			}
			if w.days != c.Window.Days || w.start != c.Window.Start || w.end != c.Window.End {
				m.report("parseWindow(%q) = %+v, want %+v", c.Text, w, *c.Window)
			}
			zone, _ := parseZoneRule(c.Rule)
			for _, in := range c.Inside {
				ms := in[0].(float64)
				if got := w.contains(zone, ms); got != in[1].(bool) {
					m.report("%q in %q at %v = %v, want %v", c.Text, c.Rule, ms, got, in[1])
				}
			}
		}
	})

	t.Run("semver", func(t *testing.T) {
		m := &mismatches{t: t}
		for _, c := range v.Semver {
			got, ok := parseSemver(c.Input)
			if ok != (c.Parsed != nil) {
				m.report("parseSemver(%q) ok = %v, want %v", c.Input, ok, c.Parsed != nil)
				continue
			}
			if !ok {
				continue
			}
			ids := make([]string, len(c.Parsed.Prerelease))
			for i, id := range c.Parsed.Prerelease {
				// Numbers as written, so large identifiers keep every digit.
				ids[i] = string(id)
				_ = json.Unmarshal(id, &ids[i])
			}
			p := c.Parsed
			if got.major != p.Major || got.minor != p.Minor || got.patch != p.Patch || got.prerelease != strings.Join(ids, ".") {
				m.report("parseSemver(%q) = %+v, want %+v", c.Input, got, *p)
			}
		}
	})

	t.Run("semverOrder", func(t *testing.T) {
		m := &mismatches{t: t}
		for _, c := range v.SemverOrder {
			a, _ := parseSemver(c.A)
			b, _ := parseSemver(c.B)
			if got := compareSemver(a, b); got != c.Sign {
				m.report("compareSemver(%q, %q) = %d, want %d", c.A, c.B, got, c.Sign)
			}
		}
	})

	t.Run("patterns", func(t *testing.T) {
		m := &mismatches{t: t}
		for _, c := range v.Patterns {
			want := ""
			if c.Problem != nil {
				want = *c.Problem
			}
			if got := patternProblem(c.Pattern); got != want {
				m.report("patternProblem(%q) = %q, want %q", c.Pattern, got, want)
			}
			for _, in := range c.Inputs {
				if got := matchesPattern(c.Pattern, in.Input); got != in.Match {
					m.report("matches(%q, %q) = %v, want %v", c.Pattern, in.Input, got, in.Match)
				}
			}
		}
	})

	t.Run("validation", func(t *testing.T) {
		m := &mismatches{t: t}
		for _, c := range v.Validation {
			var err error
			switch c.Kind {
			case "ruleset":
				_, err = ParseRuleset([]byte(c.JSON))
			case "flag":
				_, err = ParseFlag([]byte(c.JSON))
			case "segment":
				_, err = ParseSegment([]byte(c.JSON))
			}
			var got []ValidationIssue
			var verr *ValidationError
			if errors.As(err, &verr) {
				got = verr.Issues
			}
			if (err == nil) != (c.Issues == nil) || !reflect.DeepEqual(got, c.Issues) {
				m.report("%s %.300s\n got %v\nwant %v", c.Kind, c.JSON, got, c.Issues)
			}
		}
	})

	t.Run("evaluations", func(t *testing.T) {
		m := &mismatches{t: t}
		for _, e := range v.Evaluations {
			rs, err := ParseRuleset([]byte(e.Ruleset))
			if err != nil {
				m.report("ruleset refused: %v", err)
				continue
			}
			for _, s := range rs.Segments {
				if data, ok := e.Files[s.MemberFile]; ok && s.MemberFile != "" {
					b, err := parseBigSegment(data)
					if err != nil {
						m.report("membership file refused: %v", err)
						continue
					}
					s.attachMemberFile(b)
				}
			}
			for _, c := range e.Tests {
				ctx, _ := c.Context.(map[string]any)
				got := Evaluate(rs, c.Flag, Context(ctx))
				w := c.Result
				if got.Reason != w.Reason || got.Variant != w.Variant || got.RuleID != w.RuleID ||
					got.ErrorCode != w.ErrorCode || got.Message != w.Message || !reflect.DeepEqual(got.Value, w.Value) {
					m.report("%s for %v\n got %+v\nwant %+v", c.Flag, c.Context, got, w)
				}
			}
		}
	})

	t.Run("bigSegments", func(t *testing.T) {
		m := &mismatches{t: t}
		for n, c := range v.BigSegments {
			b, err := parseBigSegment(c.File)
			if c.Error != nil {
				var e *bigSegmentError
				if !errors.As(err, &e) || e.Code != *c.Error {
					m.report("file %d: error %v, want %s", n, err, *c.Error)
				}
				continue
			}
			if err != nil {
				m.report("file %d: %v", n, err)
				continue
			}
			if b.size != c.Size || b.checksum != c.Checksum {
				m.report("file %d: size %d checksum %d, want %d %d", n, b.size, b.checksum, c.Size, c.Checksum)
			}
			for _, p := range c.Probes {
				if got := b.has(p.Key); got != p.Member {
					m.report("file %d: has(%q) = %v, want %v", n, p.Key, got, p.Member)
				}
			}
		}
	})

	t.Run("catalogs", func(t *testing.T) {
		m := &mismatches{t: t}
		for n, c := range v.Catalogs {
			cat := newContextCatalog(c.PrivateAttributes, c.AllAttributesPrivate, c.MaxContexts)
			var got []*string
			var held *pendingCatalog
			for _, step := range c.Steps {
				switch step.Op {
				case "observe":
					ctx, _ := step.Context.(map[string]any)
					cat.observe(Context(ctx))
				case "resend":
					cat.resend()
				case "release":
					if held != nil {
						held.sent()
					}
					held = nil
				default:
					p := cat.report()
					if p == nil {
						got = append(got, nil)
					} else {
						text := string(p.report.encode())
						got = append(got, &text)
					}
					if step.Op == "report" && p != nil {
						p.sent()
					}
					if step.Op == "hold" {
						held = p
					}
				}
			}
			if len(got) != len(c.Reports) {
				m.report("scenario %d: %d reports, want %d", n, len(got), len(c.Reports))
				continue
			}
			for i := range got {
				if (got[i] == nil) != (c.Reports[i] == nil) || (got[i] != nil && *got[i] != *c.Reports[i]) {
					g, w := "nil", "nil"
					if got[i] != nil {
						g = *got[i]
					}
					if c.Reports[i] != nil {
						w = *c.Reports[i]
					}
					d := 0
					for d < len(g) && d < len(w) && g[d] == w[d] {
						d++
					}
					m.report("scenario %d report %d differs at byte %d of %d and %d\n got %.600s\nwant %.600s", n, i, d, len(g), len(w), g[max(0, d-100):], w[max(0, d-100):])
					break
				}
			}
			if cat.dropped != c.Dropped || cat.size() != c.Size {
				m.report("scenario %d: dropped %d size %d, want %d and %d", n, cat.dropped, cat.size(), c.Dropped, c.Size)
			}
		}
	})

	t.Run("contextKeys", func(t *testing.T) {
		m := &mismatches{t: t}
		for _, c := range v.ContextKeys {
			ctx, _ := c.Context.(map[string]any)
			got := CanonicalContextKey(Context(ctx))
			want := ""
			if c.Key != nil {
				want = *c.Key
			}
			if got != want {
				m.report("%v: got %q, want %q", c.Context, got, want)
			}
		}
	})
}
