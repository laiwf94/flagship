package flagship

import (
	"crypto/sha256"
	"encoding/hex"
	"math"
	"math/bits"
	"sort"
	"unicode/utf8"
)

// Ruleset checksums, as packages/core/src/checksum.ts defines them. Every
// flag and segment has an entry digest, SHA-256 of kind, newline, key,
// newline and the entry's canonical JSON (RFC 8785). The ruleset's checksum
// is the sum of its entry digests modulo 2^256 as 64 hex digits, so a patch
// is checked by hashing one entry, never the whole ruleset.

// emptyChecksum is the checksum of a ruleset with no flags and no segments.
const emptyChecksum = "0000000000000000000000000000000000000000000000000000000000000000"

// appendCanonical writes v, a value from parseJSValue, as canonical JSON:
// no whitespace, object keys sorted by UTF-16 code units, and numbers and
// strings as JSON.stringify writes them. It reports false for a value JSON
// cannot hold (an infinite number), which JSON.stringify would refuse too.
func appendCanonical(out []byte, v any) ([]byte, bool) {
	switch x := v.(type) {
	case nil:
		return append(out, "null"...), true
	case bool:
		if x {
			return append(out, "true"...), true
		}
		return append(out, "false"...), true
	case float64:
		if math.IsInf(x, 0) || math.IsNaN(x) {
			return out, false
		}
		return append(out, jsNumberString(x)...), true
	case string:
		return appendJSONString(out, x), true
	case []any:
		out = append(out, '[')
		for i, item := range x {
			if i > 0 {
				out = append(out, ',')
			}
			var ok bool
			if out, ok = appendCanonical(out, item); !ok {
				return out, false
			}
		}
		return append(out, ']'), true
	case *jsObject:
		keys := x.keys
		if !sort.SliceIsSorted(keys, func(i, j int) bool { return utf16Less(keys[i], keys[j]) }) {
			keys = append([]string(nil), keys...)
			sort.Slice(keys, func(i, j int) bool { return utf16Less(keys[i], keys[j]) })
		}
		out = append(out, '{')
		for i, k := range keys {
			if i > 0 {
				out = append(out, ',')
			}
			out = appendJSONString(out, k)
			out = append(out, ':')
			var ok bool
			if out, ok = appendCanonical(out, x.vals[k]); !ok {
				return out, false
			}
		}
		return append(out, '}'), true
	}
	return out, false
}

const lowerHex = "0123456789abcdef"

// appendJSONString writes s as JSON.stringify does: quote, backslash and the
// short escapes for \b \f \n \r \t, \u00XX for other control characters,
// and everything else as it is.
func appendJSONString(out []byte, s string) []byte {
	out = append(out, '"')
	start := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 0x20 && c != '"' && c != '\\' {
			continue
		}
		out = append(out, s[start:i]...)
		switch c {
		case '"':
			out = append(out, '\\', '"')
		case '\\':
			out = append(out, '\\', '\\')
		case '\b':
			out = append(out, '\\', 'b')
		case '\f':
			out = append(out, '\\', 'f')
		case '\n':
			out = append(out, '\\', 'n')
		case '\r':
			out = append(out, '\\', 'r')
		case '\t':
			out = append(out, '\\', 't')
		default:
			out = append(out, '\\', 'u', '0', '0', lowerHex[c>>4], lowerHex[c&15])
		}
		start = i + 1
	}
	out = append(out, s[start:]...)
	return append(out, '"')
}

// utf16Less orders strings by UTF-16 code units, as JavaScript's default
// sort does. That differs from byte (code point) order only where a
// character above U+FFFF, a surrogate pair, meets one from U+E000 to U+FFFF.
func utf16Less(a, b string) bool {
	for a != "" && b != "" {
		ra, na := utf8.DecodeRuneInString(a)
		rb, nb := utf8.DecodeRuneInString(b)
		if ra != rb {
			return utf16Lead(ra) < utf16Lead(rb) || (utf16Lead(ra) == utf16Lead(rb) && ra < rb)
		}
		a, b = a[na:], b[nb:]
	}
	return a == "" && b != ""
}

// utf16Lead is the first UTF-16 unit of r, the one a comparison meets first.
func utf16Lead(r rune) rune {
	if r >= 0x10000 {
		return 0xD800 + (r-0x10000)>>10
	}
	return r
}

// digest256 is a SHA-256 digest read as a 256-bit big-endian number.
type digest256 [4]uint64

func toDigest256(sum [32]byte) digest256 {
	var d digest256
	for i := range d {
		for j := 0; j < 8; j++ {
			d[i] = d[i]<<8 | uint64(sum[i*8+j])
		}
	}
	return d
}

func (d digest256) add(e digest256) digest256 {
	var carry uint64
	for i := 3; i >= 0; i-- {
		d[i], carry = bits.Add64(d[i], e[i], carry)
	}
	return d
}

func (d digest256) sub(e digest256) digest256 {
	var borrow uint64
	for i := 3; i >= 0; i-- {
		d[i], borrow = bits.Sub64(d[i], e[i], borrow)
	}
	return d
}

func (d digest256) hex() string {
	var b [32]byte
	for i, w := range d {
		for j := 0; j < 8; j++ {
			b[i*8+j] = byte(w >> (56 - 8*j))
		}
	}
	return hex.EncodeToString(b[:])
}

// entryDigest is SHA-256 of kind, newline, key, newline and the canonical
// JSON of value, a decoded flag or segment. ok is false when value has no
// JSON form.
func entryDigest(kind, key string, value any) (d digest256, ok bool) {
	buf := make([]byte, 0, 512)
	buf = append(buf, kind...)
	buf = append(buf, '\n')
	buf = append(buf, key...)
	buf = append(buf, '\n')
	if buf, ok = appendCanonical(buf, value); !ok {
		return d, false
	}
	return toDigest256(sha256.Sum256(buf)), true
}

// entryID names an entry in a rulesetDigest.
type entryID struct {
	kind, key string
}

// rulesetDigest keeps every entry's digest and their sum, so replacing one
// entry is one subtraction and one addition.
type rulesetDigest struct {
	entries map[entryID]digest256
	sum     digest256
}

// digestOf computes the digest of a decoded ruleset whose shape is valid.
// It skips "__proto__" entries, as parsing does.
func digestOf(ruleset *jsObject) (*rulesetDigest, bool) {
	d := &rulesetDigest{entries: map[entryID]digest256{}}
	for _, kind := range [...]string{"flag", "segment"} {
		entries, _ := ruleset.vals[kind+"s"].(*jsObject)
		if entries == nil {
			continue
		}
		for _, k := range entries.keys {
			if k == "__proto__" {
				continue
			}
			e, ok := entryDigest(kind, k, entries.vals[k])
			if !ok {
				return nil, false
			}
			d.entries[entryID{kind, k}] = e
			d.sum = d.sum.add(e)
		}
	}
	return d, true
}

// checksum is the ruleset's checksum as 64 lowercase hex digits.
func (d *rulesetDigest) checksum() string {
	return d.sum.hex()
}

// prepare works out the sum after replacing one entry with after, or
// removing it when after is nil, without changing anything.
func (d *rulesetDigest) prepare(id entryID, after *digest256) digest256 {
	sum := d.sum
	if before, ok := d.entries[id]; ok {
		sum = sum.sub(before)
	}
	if after != nil {
		sum = sum.add(*after)
	}
	return sum
}

// apply makes the change prepare described, given the sum it returned.
func (d *rulesetDigest) apply(id entryID, after *digest256, sum digest256) {
	d.sum = sum
	if after == nil {
		delete(d.entries, id)
	} else {
		d.entries[id] = *after
	}
}

// Checksum computes the checksum of a ruleset as the server sends it (see
// RulesetDigest in @flagship/core). The JSON must be a valid ruleset.
func Checksum(data []byte) (string, error) {
	v, err := decode(data)
	if err != nil {
		return "", err
	}
	var s shape
	if !s.ruleset(v) {
		return "", &ValidationError{s.issues}
	}
	d, ok := digestOf(v.(*jsObject))
	if !ok {
		return "", &ValidationError{[]ValidationIssue{{"", "has no JSON form"}}}
	}
	return d.checksum(), nil
}
