package flagship

// The ruleset model, as in packages/core/src/model.ts. Values of these types
// come from ParseRuleset, ParseFlag and ParseSegment, which validate them and
// index what evaluation needs (segment member sets, compiled patterns).
// Treat them as read-only once parsed: one Ruleset is shared by every
// goroutine that evaluates against it.

// Ruleset is everything an SDK needs to evaluate one environment's flags.
type Ruleset struct {
	Environment string
	Version     int64
	Flags       map[string]*Flag
	Segments    map[string]*Segment
	// Checksum is the server's RulesetDigest of flags and segments, or "".
	Checksum string

	// Keys in the order JavaScript's Object.keys lists them, so validation
	// reports problems in the same order as the TypeScript core.
	flagOrder    []string
	segmentOrder []string
}

// Flag is one feature flag in one environment.
type Flag struct {
	Key  string
	Type string // "boolean", "string", "number" or "json"
	// Variants are the values the flag can serve, at least two.
	Variants []Variant
	// Enabled is the kill switch: when false every context gets OffVariant.
	Enabled       bool
	OffVariant    string
	Prerequisites []Prerequisite
	Rules         []Rule
	Fallthrough   Serve
	// Salt is mixed into the bucketing hash so flags split users independently.
	Salt string
	// ClientSide says whether client-side keys may see the evaluated value.
	ClientSide bool
	Version    int64
}

// Variant is one value a flag can serve. Value holds what encoding/json
// would decode: nil, bool, float64, string, []any or map[string]any.
type Variant struct {
	Key   string
	Value any
	Name  string

	jsonLen int // UTF-16 length of JSON.stringify(Value)
	strLen  int // UTF-16 length of Value when it is a string
}

// Prerequisite requires another flag to serve a given variant first.
type Prerequisite struct {
	Flag    string
	Variant string
}

// Rule serves a variant or a split to contexts that match every clause.
type Rule struct {
	ID          string
	Description string
	Clauses     []Clause
	Serve       Serve
}

// Clause is either an attribute test or, with Operator "inSegment", a
// segment membership test.
type Clause struct {
	// ContextKind is the kind of context whose attribute is read; "" is "user".
	ContextKind string
	Operator    string
	Attribute   string        // attribute clauses only
	Values      []ClauseValue // attribute clauses only
	Segments    []string      // inSegment clauses only
	Negate      bool
	Zone        *ClauseZone // inWindow clauses only

	// patterns[i] is Values[i] compiled, for "matches" clauses.
	patterns []*compiledPattern
	// windows is the zone and Values parsed, for "inWindow" clauses.
	windows *compiledWindows
}

// ClauseZone is the time zone an inWindow clause reads local time in: its
// IANA name and its rule, which travels with the clause (see window.go).
type ClauseZone struct {
	Name string
	Rule string
}

// ValueKind says which field of a ClauseValue is set.
type ValueKind uint8

const (
	KindString ValueKind = iota + 1
	KindNumber
	KindBool
)

// ClauseValue is a string, number or boolean, as clause values are.
type ClauseValue struct {
	Kind   ValueKind
	String string
	Number float64
	Bool   bool
}

// Serve is either a fixed Variant or a percentage Rollout.
type Serve struct {
	Variant string
	Rollout *Rollout
}

// Rollout splits contexts between variants by weight out of RolloutTotal.
type Rollout struct {
	// ContextKind is the kind of context hashed; "" is "user".
	ContextKind string
	// BucketBy is the attribute contexts are hashed by; "" means the key.
	BucketBy string
	Variants []WeightedVariant
}

// WeightedVariant is one variant's share of a rollout.
type WeightedVariant struct {
	Variant string
	Weight  int
}

// Segment is a reusable audience: explicit members and attribute rules.
type Segment struct {
	Key string
	// ContextKind is the kind of context whose keys Included and Excluded
	// hold; "" is "user".
	ContextKind string
	Included    []string
	Excluded    []string
	Rules       []SegmentRule
	// MemberFile is the SHA-256, as 64 lowercase hex digits, of a membership
	// file whose keys of ContextKind are included like Included's, or "".
	MemberFile string
	Version    int64

	included map[string]struct{}
	excluded map[string]struct{}
	// file is the membership file MemberFile names, once attached.
	file *bigSegment
}

// SegmentRule matches contexts that pass every clause; clauses are
// attribute clauses only.
type SegmentRule struct {
	ID      string
	Clauses []Clause
}

// Context holds the attributes of whoever a flag is evaluated for. In the
// flat form, a context of kind "user", "key" must be a non-empty string: it
// identifies them and is what percentage rollouts hash by default. Values
// may be strings, numbers, booleans, nil or slices of those ([]any,
// []string, []float64, []int, []bool). A multi-kind context holds several
// kinds instead (see context.go).
type Context map[string]any

func (s *Segment) index() {
	s.included = make(map[string]struct{}, len(s.Included))
	for _, m := range s.Included {
		s.included[m] = struct{}{}
	}
	s.excluded = make(map[string]struct{}, len(s.Excluded))
	for _, m := range s.Excluded {
		s.excluded[m] = struct{}{}
	}
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

func (s *Segment) isIncluded(key string) bool {
	if s.included == nil {
		return contains(s.Included, key)
	}
	_, ok := s.included[key]
	return ok
}

// attachMemberFile gives the segment the membership file MemberFile names,
// once the caller has checked its SHA-256 and parsed it. Until then the file
// includes nobody, while the lists and rules still apply. Attach before the
// segment is shared with goroutines that evaluate it.
func (s *Segment) attachMemberFile(b *bigSegment) {
	s.file = b
}

func (s *Segment) isExcluded(key string) bool {
	if s.excluded == nil {
		return contains(s.Excluded, key)
	}
	_, ok := s.excluded[key]
	return ok
}
