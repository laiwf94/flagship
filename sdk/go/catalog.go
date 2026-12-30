package flagship

import (
	"sort"
	"strconv"
	"unicode/utf8"
)

// The context catalog, as ContextCatalog in packages/core/src/catalog.ts:
// which kinds of context an app evaluates, which attributes each kind has,
// their types and a few sample values, so the admin's rule builder can offer
// them. The client collects it as it evaluates and sends what is new to
// POST /sdk/v1/contexts with the events flush.
//
// Private attributes never leave the app with their values. A context lists
// its own in "privateAttributes", and Config.PrivateAttributes and
// Config.AllAttributesPrivate add more for every kind:
//
//	Context{"key": "u-42", "email": "a@example.com", "privateAttributes": []string{"email"}}
//
// For a private attribute the catalog holds its name and type, never a
// value. Once any context marks an attribute private, the catalog forgets
// the samples it held for it and takes no more.
//
// A Go map has no order, so a context's kinds and attributes are read in
// sorted order; the TypeScript core reads them in insertion order. Given
// contexts whose keys were written in sorted order, both produce the same
// reports byte for byte, which goSdk.test.ts in packages/core checks.

// privateAttributesKey is the attribute a kind lists its private attributes in.
const privateAttributesKey = "privateAttributes"

// The bounds of CATALOG_LIMITS in catalog.ts; the server checks the same.
const (
	catalogKinds            = 20
	catalogSamples          = 5
	catalogSampleLength     = 64
	catalogReportAttributes = 250
	catalogReportBytes      = 128 * 1024
	// maxContextAttributes is LIMITS.contextAttributes: attributes of one
	// kind, as many as one context of that kind may have.
	maxContextAttributes = 100
)

// attributeTypes are the types an attribute's values had, in the order
// reports list them. A list attribute is "list", whatever it holds.
var attributeTypes = [...]string{"string", "number", "boolean", "list"}

const (
	typeString = 1 << iota
	typeNumber
	typeBoolean
	typeList
)

// catalogAttribute is what a report says about one attribute of one kind.
type catalogAttribute struct {
	Name  string
	Types []string
	// Samples are values not reported before: string, float64 or bool.
	// Never for "key" or a private attribute.
	Samples []any
	// Private: some context marked it private, so its values are never sent.
	Private bool
}

type catalogKind struct {
	Kind       string
	Attributes []catalogAttribute
}

// catalogReport is the body of POST /sdk/v1/contexts.
type catalogReport struct {
	Kinds []catalogKind
}

type catalogEntry struct {
	types, sentTypes int
	// samples are distinct, oldest first; sentSamples of them, from the
	// start, the server has.
	samples     []any
	sentSamples int
	private     bool
	sentPrivate bool
}

type catalogKindEntries struct {
	name    string
	order   []string
	entries map[string]*catalogEntry
}

// contextCatalog holds the kinds and attributes evaluated, bounded in size,
// and what the server has not been told yet. observe reads at most
// maxContexts contexts between two reports, so it costs nothing measurable
// on a busy path; what it misses one round it sees in the next. The caller
// locks.
type contextCatalog struct {
	kinds       []*catalogKindEntries
	byName      map[string]*catalogKindEntries
	observed    int
	maxContexts int
	allPrivate  bool
	private     map[string]bool
	// dropped counts attributes the bounds kept out.
	dropped int64
}

func newContextCatalog(privateAttributes []string, allPrivate bool, maxContexts int) *contextCatalog {
	if maxContexts <= 0 {
		maxContexts = 100
	}
	private := make(map[string]bool, len(privateAttributes))
	for _, name := range privateAttributes {
		private[name] = true
	}
	return &contextCatalog{
		byName:      map[string]*catalogKindEntries{},
		maxContexts: maxContexts,
		allPrivate:  allPrivate,
		private:     private,
	}
}

// full says this round has read all the contexts it reads.
func (c *contextCatalog) full() bool {
	return c.observed >= c.maxContexts
}

// observe reads the kinds and attributes of a context evaluation would
// take, and ignores anything else.
func (c *contextCatalog) observe(ctx Context) {
	if c.full() {
		return
	}
	e, ok := readContext(ctx)
	if !ok {
		return
	}
	c.observed++
	if !e.multi {
		c.observeKind(DefaultContextKind, ctx)
		return
	}
	kinds := make([]string, 0, len(ctx))
	for k := range ctx {
		if k != "kind" {
			kinds = append(kinds, k)
		}
	}
	sort.Strings(kinds)
	for _, kind := range kinds {
		attrs, _, _ := e.of(kind)
		c.observeKind(kind, attrs)
	}
}

// catalogType is the bit of the type v has, or 0 for a value the catalog
// ignores: null, an object, or a number that is not finite.
func catalogType(v any) int {
	switch v.(type) {
	case []any, []string, []float64, []int, []bool:
		return typeList
	case string:
		return typeString
	case bool:
		return typeBoolean
	}
	if n, ok := toNumber(v); ok && n-n == 0 {
		return typeNumber
	}
	return 0
}

// sampleOf is v as a sample (string, float64 or bool), when it is worth
// showing: a non-empty string of at most 64 UTF-16 units, a finite number or
// a boolean.
func sampleOf(v any) (any, bool) {
	switch x := v.(type) {
	case string:
		n := utf16Len(x)
		return x, n > 0 && n <= catalogSampleLength
	case bool:
		return x, true
	}
	if n, ok := toNumber(v); ok && n-n == 0 {
		return n, true
	}
	return nil, false
}

// listItems calls fn with each item of a list attribute.
func listItems(v any, fn func(any)) {
	switch list := v.(type) {
	case []any:
		for _, item := range list {
			fn(item)
		}
	case []string:
		for _, item := range list {
			fn(item)
		}
	case []float64:
		for _, item := range list {
			fn(item)
		}
	case []int:
		for _, item := range list {
			fn(item)
		}
	case []bool:
		for _, item := range list {
			fn(item)
		}
	}
}

// listsName says a context's own privateAttributes list holds name.
func listsName(attrs Context, name string) bool {
	switch list := attrs[privateAttributesKey].(type) {
	case []string:
		for _, s := range list {
			if s == name {
				return true
			}
		}
	case []any:
		for _, s := range list {
			if s, ok := s.(string); ok && s == name {
				return true
			}
		}
	}
	return false
}

// isPrivate: listed in the kind's own privateAttributes, in the SDK-wide
// list, or everything is. "key" never is, since events identify a context by it.
func (c *contextCatalog) isPrivate(attrs Context, name string) bool {
	if name == "key" {
		return false
	}
	return c.allPrivate || c.private[name] || listsName(attrs, name)
}

func (c *contextCatalog) observeKind(kind string, attrs Context) {
	k := c.byName[kind]
	if k == nil {
		if len(c.kinds) >= catalogKinds {
			c.dropped++
			return
		}
		k = &catalogKindEntries{name: kind, entries: map[string]*catalogEntry{}}
		c.kinds = append(c.kinds, k)
		c.byName[kind] = k
	}
	names := make([]string, 0, len(attrs))
	for name := range attrs {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		value := attrs[name]
		t := catalogType(value)
		if name == privateAttributesKey || utf16Len(name) > maxAttributeNameLength || t == 0 {
			continue
		}
		entry := k.entries[name]
		if entry == nil {
			if len(k.order) >= maxContextAttributes {
				c.dropped++
				continue
			}
			entry = &catalogEntry{}
			k.entries[name] = entry
			k.order = append(k.order, name)
		}
		entry.types |= t
		if entry.private {
			continue
		}
		if c.isPrivate(attrs, name) {
			entry.private = true
			entry.samples = nil
			entry.sentSamples = 0
			continue
		}
		// A key identifies one person or thing; a catalog has no use for a few of them.
		if name == "key" {
			continue
		}
		add := func(item any) {
			if len(entry.samples) >= catalogSamples {
				return
			}
			s, ok := sampleOf(item)
			if !ok {
				return
			}
			for _, had := range entry.samples {
				if had == s {
					return
				}
			}
			entry.samples = append(entry.samples, s)
		}
		if t == typeList {
			listItems(value, add)
		} else {
			add(value)
		}
	}
}

// catalogMark is what a report took from one entry: its types, samples and
// private flag then.
type catalogMark struct {
	entry   *catalogEntry
	types   int
	samples int
	private bool
}

// pendingCatalog is a report waiting for the server's answer.
type pendingCatalog struct {
	report catalogReport
	marks  []catalogMark
}

// report returns what the server has not been told, at most 250
// attributes and 128 KiB of JSON, or nil when there is nothing new. Call
// sent on the answer once the server took it; otherwise the same is offered
// again. It starts a new round of maxContexts observations either way.
func (c *contextCatalog) report() *pendingCatalog {
	c.observed = 0
	p := &pendingCatalog{}
	// `{"kinds":[]}`, then each kind's `{"kind":"…","attributes":[]},`.
	bytes := 12
	var buf []byte
fill:
	for _, k := range c.kinds {
		// The kind joins the report with its first attribute, so leaving the loop early loses nothing.
		var kind *catalogKind
		for _, name := range k.order {
			entry := k.entries[name]
			if len(p.marks) >= catalogReportAttributes {
				break fill
			}
			fresh := len(entry.samples) > entry.sentSamples
			if entry.private {
				fresh = !entry.sentPrivate
			}
			if !fresh && entry.types == entry.sentTypes {
				continue
			}
			a := catalogAttribute{Name: name}
			for i, t := range attributeTypes {
				if entry.types>>i&1 == 1 {
					a.Types = append(a.Types, t)
				}
			}
			if entry.private {
				a.Private = true
			} else if fresh {
				a.Samples = append([]any(nil), entry.samples[entry.sentSamples:]...)
			}
			buf = appendCatalogAttribute(buf[:0], a)
			size := len(buf) + 1
			if kind == nil {
				size += 30 + len(k.name)
			}
			if len(p.marks) > 0 && bytes+size > catalogReportBytes {
				break fill
			}
			bytes += size
			if kind == nil {
				p.report.Kinds = append(p.report.Kinds, catalogKind{Kind: k.name})
				kind = &p.report.Kinds[len(p.report.Kinds)-1]
			}
			kind.Attributes = append(kind.Attributes, a)
			p.marks = append(p.marks, catalogMark{entry, entry.types, len(entry.samples), entry.private})
		}
	}
	if len(p.report.Kinds) == 0 {
		return nil
	}
	return p
}

// sent marks what the report carries as sent, so the next report holds only
// what is newer.
func (p *pendingCatalog) sent() {
	for _, m := range p.marks {
		m.entry.sentTypes |= m.types
		if m.private {
			m.entry.sentPrivate = true
		} else if !m.entry.private {
			// Samples taken back since (the attribute turned private) are not counted.
			m.entry.sentSamples = max(m.entry.sentSamples, m.samples)
		}
	}
}

// resend offers everything again with the next report, so the server keeps
// seeing the attributes still in use: the client calls it once a day, and
// the server forgets attributes nobody has reported for 30 days.
func (c *contextCatalog) resend() {
	for _, k := range c.kinds {
		for _, entry := range k.entries {
			entry.sentTypes, entry.sentSamples, entry.sentPrivate = 0, 0, false
		}
	}
}

// size is the number of attributes held, across kinds.
func (c *contextCatalog) size() int {
	n := 0
	for _, k := range c.kinds {
		n += len(k.order)
	}
	return n
}

// --- JSON as JavaScript's JSON.stringify writes it ---

// appendJSString appends s as JSON.stringify writes a string: only '"', '\'
// and control characters are escaped, so the bytes, and the report's size,
// are the ones the TypeScript core counts. Invalid UTF-8 is written as
// U+FFFD.
func appendJSString(b []byte, s string) []byte {
	const hex = "0123456789abcdef"
	b = append(b, '"')
	for i := 0; i < len(s); {
		c := s[i]
		if c >= utf8.RuneSelf {
			r, size := utf8.DecodeRuneInString(s[i:])
			if r == utf8.RuneError && size == 1 {
				b = append(b, "\uFFFD"...)
			} else {
				b = append(b, s[i:i+size]...)
			}
			i += size
			continue
		}
		switch c {
		case '"', '\\':
			b = append(b, '\\', c)
		case '\b':
			b = append(b, '\\', 'b')
		case '\f':
			b = append(b, '\\', 'f')
		case '\n':
			b = append(b, '\\', 'n')
		case '\r':
			b = append(b, '\\', 'r')
		case '\t':
			b = append(b, '\\', 't')
		default:
			if c < 0x20 {
				b = append(b, '\\', 'u', '0', '0', hex[c>>4], hex[c&0xf])
			} else {
				b = append(b, c)
			}
		}
		i++
	}
	return append(b, '"')
}

func appendSample(b []byte, v any) []byte {
	switch x := v.(type) {
	case string:
		return appendJSString(b, x)
	case float64:
		return append(b, jsNumberString(x)...)
	case bool:
		return strconv.AppendBool(b, x)
	}
	return append(b, "null"...)
}

func appendCatalogAttribute(b []byte, a catalogAttribute) []byte {
	b = append(b, `{"name":`...)
	b = appendJSString(b, a.Name)
	b = append(b, `,"types":[`...)
	for i, t := range a.Types {
		if i > 0 {
			b = append(b, ',')
		}
		b = appendJSString(b, t)
	}
	b = append(b, ']')
	if a.Samples != nil {
		b = append(b, `,"samples":[`...)
		for i, s := range a.Samples {
			if i > 0 {
				b = append(b, ',')
			}
			b = appendSample(b, s)
		}
		b = append(b, ']')
	}
	if a.Private {
		b = append(b, `,"private":true`...)
	}
	return append(b, '}')
}

// encode writes the report as JSON.stringify writes the TypeScript one.
func (r catalogReport) encode() []byte {
	b := []byte(`{"kinds":[`)
	for i, k := range r.Kinds {
		if i > 0 {
			b = append(b, ',')
		}
		b = append(b, `{"kind":`...)
		b = appendJSString(b, k.Kind)
		b = append(b, `,"attributes":[`...)
		for j, a := range k.Attributes {
			if j > 0 {
				b = append(b, ',')
			}
			b = appendCatalogAttribute(b, a)
		}
		b = append(b, "]}"...)
	}
	return append(b, "]}"...)
}
