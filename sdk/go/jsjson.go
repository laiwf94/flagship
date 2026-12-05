package flagship

import (
	"errors"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// A JSON decoder that produces the values JavaScript's JSON.parse produces,
// so validation sees the same input the TypeScript core sees:
//
//   - objects keep their keys in Object.keys order: array-index keys ("0",
//     "17") first in ascending order, then the rest in the order they first
//     appeared. A repeated key keeps its first position and its last value.
//   - numbers are float64; one too large for a double becomes ±Inf, as in
//     JavaScript, and validation then rejects it where a finite number is due.
//
// The values are nil, bool, float64, string, []any and *jsObject.
// encoding/json can do neither, which is why this exists.

type jsObject struct {
	keys []string
	vals map[string]any
}

func (o *jsObject) get(k string) (any, bool) {
	v, ok := o.vals[k]
	return v, ok
}

func (o *jsObject) has(k string) bool {
	_, ok := o.vals[k]
	return ok
}

const maxJSONDepth = 512

type jsonParser struct {
	data  []byte
	pos   int
	depth int
}

var errJSONDepth = errors.New("nested too deeply")

func parseJSValue(data []byte) (any, error) {
	p := &jsonParser{data: data}
	p.space()
	v, err := p.value()
	if err != nil {
		return nil, err
	}
	p.space()
	if p.pos != len(p.data) {
		return nil, p.fail("unexpected data after the value")
	}
	return v, nil
}

func (p *jsonParser) fail(msg string) error {
	return fmt.Errorf("%s at byte %d", msg, p.pos)
}

func (p *jsonParser) space() {
	for p.pos < len(p.data) {
		switch p.data[p.pos] {
		case ' ', '\t', '\n', '\r':
			p.pos++
		default:
			return
		}
	}
}

func (p *jsonParser) literal(word string, v any) (any, error) {
	if !strings.HasPrefix(string(p.data[p.pos:min(len(p.data), p.pos+len(word))]), word) {
		return nil, p.fail("unexpected character")
	}
	p.pos += len(word)
	return v, nil
}

func (p *jsonParser) value() (any, error) {
	if p.pos >= len(p.data) {
		return nil, p.fail("unexpected end of input")
	}
	switch c := p.data[p.pos]; {
	case c == '{':
		return p.object()
	case c == '[':
		return p.array()
	case c == '"':
		return p.str()
	case c == 't':
		return p.literal("true", true)
	case c == 'f':
		return p.literal("false", false)
	case c == 'n':
		return p.literal("null", nil)
	case c == '-' || (c >= '0' && c <= '9'):
		return p.number()
	default:
		return nil, p.fail("unexpected character")
	}
}

func (p *jsonParser) enter() error {
	p.depth++
	if p.depth > maxJSONDepth {
		return errJSONDepth
	}
	return nil
}

func (p *jsonParser) object() (any, error) {
	if err := p.enter(); err != nil {
		return nil, err
	}
	defer func() { p.depth-- }()
	p.pos++
	o := &jsObject{vals: map[string]any{}}
	p.space()
	if p.pos < len(p.data) && p.data[p.pos] == '}' {
		p.pos++
		return o, nil
	}
	for {
		p.space()
		if p.pos >= len(p.data) || p.data[p.pos] != '"' {
			return nil, p.fail("expected a string key")
		}
		k, err := p.str()
		if err != nil {
			return nil, err
		}
		p.space()
		if p.pos >= len(p.data) || p.data[p.pos] != ':' {
			return nil, p.fail(`expected ":"`)
		}
		p.pos++
		p.space()
		v, err := p.value()
		if err != nil {
			return nil, err
		}
		key := k.(string)
		if _, seen := o.vals[key]; !seen {
			o.keys = append(o.keys, key)
		}
		o.vals[key] = v
		p.space()
		if p.pos >= len(p.data) {
			return nil, p.fail("unexpected end of input")
		}
		if p.data[p.pos] == ',' {
			p.pos++
			continue
		}
		if p.data[p.pos] == '}' {
			p.pos++
			break
		}
		return nil, p.fail(`expected "," or "}"`)
	}
	o.keys = jsKeyOrder(o.keys)
	return o, nil
}

// isArrayIndex reports whether k is a canonical uint32 below 2^32 - 1, the
// keys JavaScript lists first.
func isArrayIndex(k string) bool {
	if len(k) == 0 || len(k) > 10 || (len(k) > 1 && k[0] == '0') {
		return false
	}
	for i := 0; i < len(k); i++ {
		if k[i] < '0' || k[i] > '9' {
			return false
		}
	}
	n, err := strconv.ParseUint(k, 10, 64)
	return err == nil && n < 1<<32-1
}

func jsKeyOrder(keys []string) []string {
	indexes := 0
	for _, k := range keys {
		if isArrayIndex(k) {
			indexes++
		}
	}
	if indexes == 0 {
		return keys
	}
	out := make([]string, 0, len(keys))
	for _, k := range keys {
		if isArrayIndex(k) {
			out = append(out, k)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		a, _ := strconv.ParseUint(out[i], 10, 64)
		b, _ := strconv.ParseUint(out[j], 10, 64)
		return a < b
	})
	for _, k := range keys {
		if !isArrayIndex(k) {
			out = append(out, k)
		}
	}
	return out
}

func (p *jsonParser) array() (any, error) {
	if err := p.enter(); err != nil {
		return nil, err
	}
	defer func() { p.depth-- }()
	p.pos++
	out := []any{}
	p.space()
	if p.pos < len(p.data) && p.data[p.pos] == ']' {
		p.pos++
		return out, nil
	}
	for {
		p.space()
		v, err := p.value()
		if err != nil {
			return nil, err
		}
		out = append(out, v)
		p.space()
		if p.pos >= len(p.data) {
			return nil, p.fail("unexpected end of input")
		}
		if p.data[p.pos] == ',' {
			p.pos++
			continue
		}
		if p.data[p.pos] == ']' {
			p.pos++
			return out, nil
		}
		return nil, p.fail(`expected "," or "]"`)
	}
}

func hexValue(c byte) rune {
	switch {
	case c >= '0' && c <= '9':
		return rune(c - '0')
	case c >= 'a' && c <= 'f':
		return rune(c-'a') + 10
	case c >= 'A' && c <= 'F':
		return rune(c-'A') + 10
	}
	return -1
}

func (p *jsonParser) hex4() (rune, error) {
	if p.pos+4 > len(p.data) {
		return 0, p.fail("bad \\u escape")
	}
	var r rune
	for i := 0; i < 4; i++ {
		h := hexValue(p.data[p.pos+i])
		if h < 0 {
			return 0, p.fail("bad \\u escape")
		}
		r = r<<4 | h
	}
	p.pos += 4
	return r, nil
}

// str reads a string. Escaped surrogate pairs join; a lone surrogate, which a
// Go string cannot hold, becomes U+FFFD, and invalid UTF-8 becomes U+FFFD as
// decodeUTF8 replaces it.
func (p *jsonParser) str() (any, error) {
	p.pos++
	start := p.pos
	// Fast path: no escapes and plain ASCII or valid UTF-8.
	for p.pos < len(p.data) {
		c := p.data[p.pos]
		if c == '"' {
			s := p.data[start:p.pos]
			p.pos++
			return decodeUTF8(s), nil
		}
		if c == '\\' || c < 0x20 {
			break
		}
		p.pos++
	}
	var b strings.Builder
	b.Write(p.data[start:p.pos])
	for {
		if p.pos >= len(p.data) {
			return nil, p.fail("unterminated string")
		}
		c := p.data[p.pos]
		switch {
		case c == '"':
			p.pos++
			return decodeUTF8([]byte(b.String())), nil
		case c < 0x20:
			return nil, p.fail("control character in string")
		case c == '\\':
			p.pos++
			if p.pos >= len(p.data) {
				return nil, p.fail("unterminated string")
			}
			e := p.data[p.pos]
			p.pos++
			switch e {
			case '"', '\\', '/':
				b.WriteByte(e)
			case 'b':
				b.WriteByte('\b')
			case 'f':
				b.WriteByte('\f')
			case 'n':
				b.WriteByte('\n')
			case 'r':
				b.WriteByte('\r')
			case 't':
				b.WriteByte('\t')
			case 'u':
				r, err := p.hex4()
				if err != nil {
					return nil, err
				}
				if utf16.IsSurrogate(r) {
					if r < 0xdc00 && p.pos+6 <= len(p.data) && p.data[p.pos] == '\\' && p.data[p.pos+1] == 'u' {
						save := p.pos
						p.pos += 2
						r2, err := p.hex4()
						if err == nil && r2 >= 0xdc00 && r2 <= 0xdfff {
							b.WriteRune(utf16.DecodeRune(r, r2))
							continue
						}
						p.pos = save
					}
					r = utf8.RuneError
				}
				b.WriteRune(r)
			default:
				return nil, p.fail("bad escape")
			}
		default:
			b.WriteByte(c)
			p.pos++
		}
	}
}

func (p *jsonParser) number() (any, error) {
	start := p.pos
	digits := func() int {
		n := 0
		for p.pos < len(p.data) && p.data[p.pos] >= '0' && p.data[p.pos] <= '9' {
			p.pos++
			n++
		}
		return n
	}
	if p.data[p.pos] == '-' {
		p.pos++
	}
	if p.pos < len(p.data) && p.data[p.pos] == '0' {
		p.pos++
	} else if digits() == 0 {
		return nil, p.fail("bad number")
	}
	if p.pos < len(p.data) && p.data[p.pos] == '.' {
		p.pos++
		if digits() == 0 {
			return nil, p.fail("bad number")
		}
	}
	if p.pos < len(p.data) && (p.data[p.pos] == 'e' || p.data[p.pos] == 'E') {
		p.pos++
		if p.pos < len(p.data) && (p.data[p.pos] == '+' || p.data[p.pos] == '-') {
			p.pos++
		}
		if digits() == 0 {
			return nil, p.fail("bad number")
		}
	}
	f, err := strconv.ParseFloat(string(p.data[start:p.pos]), 64)
	var numErr *strconv.NumError
	if err != nil && !(errors.As(err, &numErr) && numErr.Err == strconv.ErrRange) {
		return nil, p.fail("bad number")
	}
	return f, nil
}

// decodeUTF8 decodes b as the WHATWG UTF-8 decoder does, which is how
// JavaScript turns the bytes of a response into the string JSON.parse
// reads: each maximal subpart of an ill-formed sequence becomes one U+FFFD.
// So "\xff\xfe" is two replacement characters, and "\xf0\x90\x80", a
// four-byte sequence cut short, is one. strings.ToValidUTF8 would replace a
// whole run of bad bytes with a single one, changing lengths and hashes.
func decodeUTF8(b []byte) string {
	if utf8.Valid(b) {
		return string(b)
	}
	out := make([]byte, 0, len(b)+8)
	for i := 0; i < len(b); {
		c := b[i]
		if c < 0x80 {
			out = append(out, c)
			i++
			continue
		}
		need, lower, upper := 0, byte(0x80), byte(0xbf)
		switch {
		case c >= 0xc2 && c <= 0xdf:
			need = 1
		case c == 0xe0:
			need, lower = 2, 0xa0
		case c == 0xed:
			need, upper = 2, 0x9f
		case c >= 0xe1 && c <= 0xef:
			need = 2
		case c == 0xf0:
			need, lower = 3, 0x90
		case c == 0xf4:
			need, upper = 3, 0x8f
		case c >= 0xf1 && c <= 0xf3:
			need = 3
		}
		j := i + 1
		for seen := 0; seen < need; seen++ {
			if j >= len(b) || b[j] < lower || b[j] > upper {
				break
			}
			lower, upper = 0x80, 0xbf
			j++
		}
		if need > 0 && j-i == need+1 {
			out = append(out, b[i:j]...)
		} else {
			// The lead byte and the continuation bytes that fitted are
			// one maximal subpart; the byte that broke it is read again.
			out = append(out, "\uFFFD"...)
		}
		i = j
	}
	return string(out)
}

// jsNumberString formats f as JavaScript's String(f) does (ECMAScript
// Number::toString): the shortest digits that round-trip, written plainly
// from 1e-6 up to 1e21 and in exponent form outside that.
func jsNumberString(f float64) string {
	switch {
	case math.IsNaN(f):
		return "NaN"
	case math.IsInf(f, 1):
		return "Infinity"
	case math.IsInf(f, -1):
		return "-Infinity"
	case f == 0:
		return "0"
	}
	var buf [40]byte
	out := buf[:0]
	if f < 0 {
		out = append(out, '-')
		f = -f
	}
	// "d.ddde±x": the shortest round-trip digits and the exponent.
	var tmp [32]byte
	e := strconv.AppendFloat(tmp[:0], f, 'e', -1, 64)
	mark := 0
	for e[mark] != 'e' {
		mark++
	}
	var digits [24]byte
	k := 0
	for _, c := range e[:mark] {
		if c != '.' {
			digits[k] = c
			k++
		}
	}
	exp, _ := strconv.Atoi(string(e[mark+1:]))
	n := exp + 1
	ds := digits[:k]
	switch {
	case k <= n && n <= 21:
		out = append(out, ds...)
		for i := 0; i < n-k; i++ {
			out = append(out, '0')
		}
	case 0 < n && n <= 21:
		out = append(out, ds[:n]...)
		out = append(out, '.')
		out = append(out, ds[n:]...)
	case -6 < n && n <= 0:
		out = append(out, '0', '.')
		for i := 0; i < -n; i++ {
			out = append(out, '0')
		}
		out = append(out, ds...)
	default:
		out = append(out, ds[0])
		if k > 1 {
			out = append(out, '.')
			out = append(out, ds[1:]...)
		}
		out = append(out, 'e')
		if n-1 >= 0 {
			out = append(out, '+')
		}
		out = strconv.AppendInt(out, int64(n-1), 10)
	}
	return string(out)
}

// jsonStringLen is the UTF-16 length of JSON.stringify(s).
func jsonStringLen(s string) int {
	n := 2
	for _, r := range s {
		switch {
		case r == '"' || r == '\\' || r == '\b' || r == '\f' || r == '\n' || r == '\r' || r == '\t':
			n += 2
		case r < 0x20:
			n += 6
		case r >= 0x10000:
			n += 2
		default:
			n++
		}
	}
	return n
}

// jsonLen is the UTF-16 length of JSON.stringify(v) for a decoded value.
func jsonLen(v any) int {
	switch x := v.(type) {
	case nil:
		return 4
	case bool:
		if x {
			return 4
		}
		return 5
	case float64:
		if math.IsInf(x, 0) || math.IsNaN(x) {
			return 4 // "null"
		}
		return len(jsNumberString(x))
	case string:
		return jsonStringLen(x)
	case []any:
		n := 2
		for i, item := range x {
			if i > 0 {
				n++
			}
			n += jsonLen(item)
		}
		return n
	case *jsObject:
		n := 2
		for i, k := range x.keys {
			if i > 0 {
				n++
			}
			n += jsonStringLen(k) + 1 + jsonLen(x.vals[k])
		}
		return n
	}
	return 0
}

// plain turns a decoded value into what encoding/json would have produced:
// map[string]any for objects.
func plain(v any) any {
	switch x := v.(type) {
	case []any:
		out := make([]any, len(x))
		for i, item := range x {
			out[i] = plain(item)
		}
		return out
	case *jsObject:
		out := make(map[string]any, len(x.keys))
		for _, k := range x.keys {
			out[k] = plain(x.vals[k])
		}
		return out
	}
	return v
}

func isJSONValue(v any) bool {
	switch x := v.(type) {
	case nil, bool, string:
		return true
	case float64:
		return !math.IsInf(x, 0) && !math.IsNaN(x)
	case []any:
		for _, item := range x {
			if !isJSONValue(item) {
				return false
			}
		}
		return true
	case *jsObject:
		for _, k := range x.keys {
			if !isJSONValue(x.vals[k]) {
				return false
			}
		}
		return true
	}
	return false
}
