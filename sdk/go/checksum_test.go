package flagship

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"sort"
	"testing"
	"unicode/utf16"
)

// checksumCases decodes packages/conformance/cases/checksums.json with the
// JavaScript-compatible decoder, so key order and numbers are as the
// TypeScript core saw them.
func checksumCases(t *testing.T) *jsObject {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "packages", "conformance", "cases", "checksums.json"))
	if err != nil {
		t.Fatal(err)
	}
	v, err := parseJSValue(data)
	if err != nil {
		t.Fatal(err)
	}
	return v.(*jsObject)
}

func TestChecksumVectors(t *testing.T) {
	cases := checksumCases(t)
	ruleset := cases.vals["ruleset"].(*jsObject)
	d, ok := digestOf(ruleset)
	if !ok {
		t.Fatal("ruleset has no JSON form")
	}
	if got, want := d.checksum(), cases.vals["checksum"].(string); got != want {
		t.Fatalf("ruleset checksum %s, want %s", got, want)
	}
	for i, p := range cases.vals["patches"].([]any) {
		patch := p.(*jsObject)
		kind, key := patch.vals["kind"].(string), patch.vals["key"].(string)
		var after *digest256
		if value := patch.vals["value"]; value != nil {
			e, ok := entryDigest(kind, key, value)
			if !ok {
				t.Fatalf("patch %d has no JSON form", i)
			}
			after = &e
		}
		id := entryID{kind, key}
		sum := d.prepare(id, after)
		if got, want := sum.hex(), patch.vals["checksum"].(string); got != want {
			t.Fatalf("patch %d (%s %s): checksum %s, want %s", i, kind, key, got, want)
		}
		d.apply(id, after, sum)
	}
	canonical := cases.vals["canonical"].([]any)
	if len(canonical) < 8 {
		t.Fatalf("only %d canonical cases", len(canonical))
	}
	for i, c := range canonical {
		entry := c.(*jsObject)
		got, ok := appendCanonical(nil, entry.vals["value"])
		if !ok || string(got) != entry.vals["json"].(string) {
			t.Fatalf("canonical %d: %s, want %s", i, got, entry.vals["json"])
		}
		sum := sha256.Sum256(got)
		if hex.EncodeToString(sum[:]) != entry.vals["sha256"].(string) {
			t.Fatalf("canonical %d: wrong SHA-256", i)
		}
	}
}

func TestChecksumOfRulesetJSON(t *testing.T) {
	if got, err := Checksum([]byte(`{"environment":"e","version":1,"flags":{},"segments":{}}`)); err != nil || got != emptyChecksum {
		t.Fatalf("empty ruleset: %q %v", got, err)
	}
	if _, err := Checksum([]byte(`{"environment":"e"}`)); err == nil {
		t.Fatal("an invalid ruleset has no checksum")
	}
	if _, err := Checksum([]byte(`{`)); err == nil {
		t.Fatal("invalid JSON has no checksum")
	}
	// Adding and removing the same entry returns to where it started.
	d := &rulesetDigest{entries: map[entryID]digest256{}}
	e, _ := entryDigest("flag", "a", &jsObject{})
	id := entryID{"flag", "a"}
	d.apply(id, &e, d.prepare(id, &e))
	if d.checksum() == emptyChecksum {
		t.Fatal("adding an entry left the sum at zero")
	}
	d.apply(id, nil, d.prepare(id, nil))
	if d.checksum() != emptyChecksum {
		t.Fatalf("removing the only entry left %s", d.checksum())
	}
}

func TestCanonicalJSON(t *testing.T) {
	for _, c := range []struct {
		in   string
		want string
	}{
		{`{"b":1,"a":[true,false,null]}`, `{"a":[true,false,null],"b":1}`},
		{`"\u0000\u001f\b\f\n\r\t\"\\/ "`, "\"\\u0000\\u001f\\b\\f\\n\\r\\t\\\"\\\\/ \""},
		{`[-0, 1E2, 0.000001, 1e-7, 123e18, 1e21]`, `[0,100,0.000001,1e-7,123000000000000000000,1e+21]`},
		{`{"__proto__":1,"10":2,"2":3}`, `{"10":2,"2":3,"__proto__":1}`},
	} {
		v, err := parseJSValue([]byte(c.in))
		if err != nil {
			t.Fatal(err)
		}
		got, ok := appendCanonical(nil, v)
		if !ok || string(got) != c.want {
			t.Errorf("%s: %s, want %s", c.in, got, c.want)
		}
	}
	v, _ := parseJSValue([]byte(`[1e400]`))
	if _, ok := appendCanonical(nil, v); ok {
		t.Error("Infinity has no JSON form")
	}
	if _, ok := appendCanonical(nil, struct{}{}); ok {
		t.Error("a Go struct is not a decoded value")
	}
}

func TestUTF16Order(t *testing.T) {
	keys := []string{"～", "😀", "é", "Z", "a", "", "ab", "", "\U0001F600x", "\U00010000", "￿"}
	got := append([]string(nil), keys...)
	sort.Slice(got, func(i, j int) bool { return utf16Less(got[i], got[j]) })
	want := append([]string(nil), keys...)
	sort.Slice(want, func(i, j int) bool {
		a, b := utf16.Encode([]rune(want[i])), utf16.Encode([]rune(want[j]))
		for k := 0; k < len(a) && k < len(b); k++ {
			if a[k] != b[k] {
				return a[k] < b[k]
			}
		}
		return len(a) < len(b)
	})
	for i := range got {
		if got[i] != want[i] {
			t.Fatalf("order %q, want %q", got, want)
		}
	}
}
