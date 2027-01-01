package flagship

import (
	"fmt"
	"math"
	"strconv"
	"strings"
)

// Validation, as in packages/core/src/shape.ts (the shape of the JSON) and
// packages/core/src/semantics.ts (variant types, references, prerequisite
// cycles). ParseRuleset, ParseFlag and ParseSegment accept exactly the JSON
// the TypeScript core accepts, and report the same problems with the same
// paths and messages in the same order.

// ValidationIssue is one problem, at a dotted path such as
// "flags.checkout.rules[2].clauses[0].values".
type ValidationIssue struct {
	Path    string
	Message string
}

// ValidationError lists every problem found in an input.
type ValidationError struct {
	Issues []ValidationIssue
}

func (e *ValidationError) Error() string {
	parts := make([]string, len(e.Issues))
	for i, issue := range e.Issues {
		if issue.Path == "" {
			parts[i] = issue.Message
		} else {
			parts[i] = issue.Path + ": " + issue.Message
		}
	}
	return "invalid: " + strings.Join(parts, "; ")
}

// path is a list of field names (string) and array indexes (int).
type path []any

func (p path) with(parts ...any) path {
	out := make(path, 0, len(p)+len(parts))
	return append(append(out, p...), parts...)
}

func formatPath(p path) string {
	var b strings.Builder
	for _, part := range p {
		switch x := part.(type) {
		case int:
			b.WriteByte('[')
			b.WriteString(strconv.Itoa(x))
			b.WriteByte(']')
		case string:
			if b.Len() > 0 {
				b.WriteByte('.')
			}
			b.WriteString(x)
		}
	}
	return b.String()
}

type shape struct {
	issues []ValidationIssue
}

func (s *shape) add(p path, message string) bool {
	s.issues = append(s.issues, ValidationIssue{formatPath(p), message})
	return false
}

// all is true when every result is; Go evaluates each argument first, so
// every check reports its own problems.
func all(results ...bool) bool {
	for _, r := range results {
		if !r {
			return false
		}
	}
	return true
}

func (s *shape) object(v any, p path, required []string, optional ...string) (*jsObject, bool) {
	o, isObj := v.(*jsObject)
	if !isObj {
		return nil, s.add(p, "must be an object")
	}
	ok := true
	for _, k := range o.keys {
		if !containsString(required, k) && !containsString(optional, k) {
			ok = s.add(p, `unknown field "`+k+`"`)
		}
	}
	for _, k := range required {
		if !o.has(k) {
			ok = s.add(p.with(k), "is required")
		}
	}
	return o, ok
}

func containsString(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

func (s *shape) str(v any, p path, max, min int) bool {
	x, ok := v.(string)
	if !ok {
		return s.add(p, "must be a string")
	}
	n := utf16Len(x)
	if n < min {
		return s.add(p, fmt.Sprintf("must be at least %d characters", min))
	}
	if n > max {
		return s.add(p, fmt.Sprintf("must be at most %d characters", max))
	}
	return true
}

func (s *shape) key(v any, p path, max int) bool {
	x, ok := v.(string)
	if !ok || !isKeyMax(x, max) {
		return s.add(p, "must be a key")
	}
	return true
}

func (s *shape) attribute(v any, p path) bool {
	x, ok := v.(string)
	if !ok || !isAttributeName(x) {
		return s.add(p, "must be a plain attribute name")
	}
	return true
}

func isSafeInteger(v any) bool {
	f, ok := v.(float64)
	return ok && f == math.Trunc(f) && math.Abs(f) <= maxSafeInteger
}

func (s *shape) integer(v any, p path, min, max int64) bool {
	if !isSafeInteger(v) {
		return s.add(p, "must be an integer")
	}
	f := v.(float64)
	if f < float64(min) || f > float64(max) {
		return s.add(p, fmt.Sprintf("must be between %d and %d", min, max))
	}
	return true
}

func (s *shape) boolean(v any, p path) bool {
	if _, ok := v.(bool); ok {
		return true
	}
	return s.add(p, "must be true or false")
}

func (s *shape) array(v any, p path, min, max int, item func(any, path) bool) bool {
	list, isList := v.([]any)
	if !isList {
		return s.add(p, "must be an array")
	}
	if len(list) < min {
		return s.add(p, fmt.Sprintf("must have at least %d items", min))
	}
	if len(list) > max {
		return s.add(p, fmt.Sprintf("must have at most %d items", max))
	}
	ok := true
	for i, x := range list {
		if !item(x, p.with(i)) {
			ok = false
		}
	}
	return ok
}

func (s *shape) optional(o *jsObject, field string, check func() bool) bool {
	return !o.has(field) || check()
}

func (s *shape) serve(v any, p path) bool {
	if o, isObj := v.(*jsObject); isObj && o.has("rollout") {
		o, ok := s.object(v, p, []string{"rollout"})
		if !ok {
			return false
		}
		return s.rollout(o.vals["rollout"], p.with("rollout"))
	}
	o, ok := s.object(v, p, []string{"variant"})
	if !ok {
		return false
	}
	return s.key(o.vals["variant"], p.with("variant"), maxKeyLength)
}

func (s *shape) rollout(v any, p path) bool {
	o, ok := s.object(v, p, []string{"variants"}, "contextKind", "bucketBy")
	if !ok {
		return false
	}
	contextKind := s.optional(o, "contextKind", func() bool {
		return s.contextKind(o.vals["contextKind"], p.with("contextKind"))
	})
	bucketBy := s.optional(o, "bucketBy", func() bool {
		return s.attribute(o.vals["bucketBy"], p.with("bucketBy"))
	})
	variants := s.array(o.vals["variants"], p.with("variants"), 1, maxVariantsPerFlag, func(x any, q path) bool {
		w, ok := s.object(x, q, []string{"variant", "weight"})
		return ok && all(
			s.key(w.vals["variant"], q.with("variant"), maxKeyLength),
			s.integer(w.vals["weight"], q.with("weight"), 0, RolloutTotal),
		)
	})
	if !contextKind || !bucketBy || !variants {
		return false
	}
	sum := 0.0
	for _, w := range o.vals["variants"].([]any) {
		sum += w.(*jsObject).vals["weight"].(float64)
	}
	if sum != RolloutTotal {
		return s.add(p.with("variants"), fmt.Sprintf("weights must add up to %d (100%%)", RolloutTotal))
	}
	return true
}

func (s *shape) contextKind(v any, p path) bool {
	x, ok := v.(string)
	if !ok || !isContextKind(x) {
		return s.add(p, "must be a context kind")
	}
	return true
}

func (s *shape) attributeClause(v any, p path) bool {
	o, ok := s.object(v, p, []string{"attribute", "operator", "values"}, "contextKind", "negate", "zone")
	if !ok {
		return false
	}
	op, _ := o.vals["operator"].(string)
	return all(
		s.optional(o, "contextKind", func() bool { return s.contextKind(o.vals["contextKind"], p.with("contextKind")) }),
		s.attribute(o.vals["attribute"], p.with("attribute")),
		isAttributeOperator(op) || s.add(p.with("operator"), "is not a known operator"),
		s.array(o.vals["values"], p.with("values"), 1, maxValuesPerClause, func(x any, q path) bool {
			switch y := x.(type) {
			case string:
				return s.str(y, q, maxClauseValueLength, 0)
			case float64:
				if !math.IsInf(y, 0) && !math.IsNaN(y) {
					return true
				}
			case bool:
				return true
			}
			return s.add(q, "must be a string, number or boolean")
		}),
		s.optional(o, "negate", func() bool { return s.boolean(o.vals["negate"], p.with("negate")) }),
		s.optional(o, "zone", func() bool {
			q := p.with("zone")
			z, ok := s.object(o.vals["zone"], q, []string{"name", "rule"})
			if !ok {
				return false
			}
			return all(
				s.str(z.vals["name"], q.with("name"), maxZoneNameLength, 1),
				s.str(z.vals["rule"], q.with("rule"), maxZoneRuleLength, 1),
			)
		}),
	)
}

func (s *shape) clause(v any, p path) bool {
	o, isObj := v.(*jsObject)
	if !isObj || o.vals["operator"] != "inSegment" {
		return s.attributeClause(v, p)
	}
	o, ok := s.object(v, p, []string{"operator", "segments"}, "negate")
	if !ok {
		return false
	}
	return all(
		s.array(o.vals["segments"], p.with("segments"), 1, maxSegmentsPerClause, func(x any, q path) bool {
			return s.key(x, q, maxKeyLength)
		}),
		s.optional(o, "negate", func() bool { return s.boolean(o.vals["negate"], p.with("negate")) }),
	)
}

func (s *shape) rule(v any, p path) bool {
	o, ok := s.object(v, p, []string{"id", "clauses", "serve"}, "description")
	if !ok {
		return false
	}
	return all(
		s.key(o.vals["id"], p.with("id"), maxRuleIDLength),
		s.optional(o, "description", func() bool {
			return s.str(o.vals["description"], p.with("description"), maxDescriptionLength, 0)
		}),
		s.array(o.vals["clauses"], p.with("clauses"), 1, maxClausesPerRule, s.clause),
		s.serve(o.vals["serve"], p.with("serve")),
	)
}

var flagFields = []string{
	"key", "type", "variants", "enabled", "offVariant", "prerequisites",
	"rules", "fallthrough", "salt", "clientSide", "version",
}

func (s *shape) flag(v any, p path) bool {
	o, ok := s.object(v, p, flagFields)
	if !ok {
		return false
	}
	typ, _ := o.vals["type"].(string)
	return all(
		s.key(o.vals["key"], p.with("key"), maxKeyLength),
		isFlagType(typ) || s.add(p.with("type"), "must be boolean, string, number or json"),
		s.array(o.vals["variants"], p.with("variants"), 2, maxVariantsPerFlag, s.variant),
		s.boolean(o.vals["enabled"], p.with("enabled")),
		s.key(o.vals["offVariant"], p.with("offVariant"), maxKeyLength),
		s.array(o.vals["prerequisites"], p.with("prerequisites"), 0, maxPrerequisites, func(x any, q path) bool {
			pr, ok := s.object(x, q, []string{"flag", "variant"})
			return ok && all(
				s.key(pr.vals["flag"], q.with("flag"), maxKeyLength),
				s.key(pr.vals["variant"], q.with("variant"), maxKeyLength),
			)
		}),
		s.array(o.vals["rules"], p.with("rules"), 0, maxRulesPerFlag, s.rule),
		s.serve(o.vals["fallthrough"], p.with("fallthrough")),
		s.str(o.vals["salt"], p.with("salt"), maxKeyLength, 1),
		s.boolean(o.vals["clientSide"], p.with("clientSide")),
		s.integer(o.vals["version"], p.with("version"), 0, maxSafeInteger),
	)
}

func (s *shape) variant(v any, p path) bool {
	o, ok := s.object(v, p, []string{"key", "value"}, "name")
	if !ok {
		return false
	}
	return all(
		s.key(o.vals["key"], p.with("key"), maxKeyLength),
		isJSONValue(o.vals["value"]) || s.add(p.with("value"), "must be a JSON value"),
		s.optional(o, "name", func() bool { return s.str(o.vals["name"], p.with("name"), maxVariantNameLength, 0) }),
	)
}

func (s *shape) segment(v any, p path) bool {
	o, ok := s.object(v, p, []string{"key", "included", "excluded", "rules", "version"}, "contextKind", "memberFile")
	if !ok {
		return false
	}
	member := func(x any, q path) bool { return s.str(x, q, maxSegmentMemberLength, 1) }
	return all(
		s.key(o.vals["key"], p.with("key"), maxKeyLength),
		s.optional(o, "contextKind", func() bool { return s.contextKind(o.vals["contextKind"], p.with("contextKind")) }),
		s.array(o.vals["included"], p.with("included"), 0, maxSegmentMembers, member),
		s.array(o.vals["excluded"], p.with("excluded"), 0, maxSegmentMembers, member),
		s.array(o.vals["rules"], p.with("rules"), 0, maxSegmentRules, func(x any, q path) bool {
			r, ok := s.object(x, q, []string{"id", "clauses"})
			if !ok {
				return false
			}
			return all(
				s.key(r.vals["id"], q.with("id"), maxRuleIDLength),
				s.array(r.vals["clauses"], q.with("clauses"), 1, maxClausesPerRule, s.attributeClause),
			)
		}),
		s.optional(o, "memberFile", func() bool { return s.hex64(o.vals["memberFile"], p.with("memberFile")) }),
		s.integer(o.vals["version"], p.with("version"), 0, maxSafeInteger),
	)
}

// hex64 checks a SHA-256 written as 64 lowercase hex digits.
func (s *shape) hex64(v any, p path) bool {
	c, isStr := v.(string)
	return (isStr && isChecksum(c)) || s.add(p, "must be 64 lowercase hex digits")
}

func (s *shape) ruleset(v any) bool {
	o, ok := s.object(v, path{}, []string{"environment", "version", "flags", "segments"}, "checksum")
	if !ok {
		return false
	}
	entries := func(field string, check func(any, path) bool) bool {
		m, isObj := o.vals[field].(*jsObject)
		if !isObj {
			return s.add(path{field}, "must be an object")
		}
		ok := true
		for _, k := range m.keys {
			// zod's records skip a "__proto__" entry; so does this.
			if k == "__proto__" {
				continue
			}
			if !isKey(k) {
				ok = s.add(path{field, k}, "is not a valid key")
			}
			if !check(m.vals[k], path{field, k}) {
				ok = false
			}
		}
		return ok
	}
	return all(
		s.key(o.vals["environment"], path{"environment"}, maxKeyLength),
		s.integer(o.vals["version"], path{"version"}, 0, maxSafeInteger),
		entries("flags", s.flag),
		entries("segments", s.segment),
		s.optional(o, "checksum", func() bool { return s.hex64(o.vals["checksum"], path{"checksum"}) }),
	)
}

// Conversion from a decoded value whose shape has been checked.

func getString(o *jsObject, k string) string {
	x, _ := o.vals[k].(string)
	return x
}

func getBool(o *jsObject, k string) bool {
	x, _ := o.vals[k].(bool)
	return x
}

func getInt(o *jsObject, k string) int64 {
	x, _ := o.vals[k].(float64)
	return int64(x)
}

func getList(o *jsObject, k string) []any {
	x, _ := o.vals[k].([]any)
	return x
}

func toStrings(list []any) []string {
	out := make([]string, len(list))
	for i, x := range list {
		out[i], _ = x.(string)
	}
	return out
}

func toServe(v any) Serve {
	o := v.(*jsObject)
	if r, ok := o.vals["rollout"].(*jsObject); ok {
		ro := &Rollout{ContextKind: getString(r, "contextKind"), BucketBy: getString(r, "bucketBy")}
		for _, w := range getList(r, "variants") {
			wo := w.(*jsObject)
			ro.Variants = append(ro.Variants, WeightedVariant{getString(wo, "variant"), int(getInt(wo, "weight"))})
		}
		return Serve{Rollout: ro}
	}
	return Serve{Variant: getString(o, "variant")}
}

func toClause(v any) Clause {
	o := v.(*jsObject)
	c := Clause{Operator: getString(o, "operator"), Negate: getBool(o, "negate")}
	if c.Operator == "inSegment" {
		c.Segments = toStrings(getList(o, "segments"))
		return c
	}
	c.Attribute = getString(o, "attribute")
	c.ContextKind = getString(o, "contextKind")
	if z, ok := o.vals["zone"].(*jsObject); ok {
		c.Zone = &ClauseZone{Name: getString(z, "name"), Rule: getString(z, "rule")}
	}
	values := getList(o, "values")
	c.Values = make([]ClauseValue, len(values))
	for i, x := range values {
		switch y := x.(type) {
		case string:
			c.Values[i] = ClauseValue{Kind: KindString, String: y}
		case float64:
			c.Values[i] = ClauseValue{Kind: KindNumber, Number: y}
		case bool:
			c.Values[i] = ClauseValue{Kind: KindBool, Bool: y}
		}
	}
	return c
}

func toClauses(list []any) []Clause {
	out := make([]Clause, len(list))
	for i, x := range list {
		out[i] = toClause(x)
	}
	return out
}

func toFlag(v any) *Flag {
	o := v.(*jsObject)
	f := &Flag{
		Key:         getString(o, "key"),
		Type:        getString(o, "type"),
		Enabled:     getBool(o, "enabled"),
		OffVariant:  getString(o, "offVariant"),
		Fallthrough: toServe(o.vals["fallthrough"]),
		Salt:        getString(o, "salt"),
		ClientSide:  getBool(o, "clientSide"),
		Version:     getInt(o, "version"),
	}
	for _, x := range getList(o, "variants") {
		vo := x.(*jsObject)
		raw := vo.vals["value"]
		variant := Variant{Key: getString(vo, "key"), Value: plain(raw), Name: getString(vo, "name"), jsonLen: jsonLen(raw)}
		if s, ok := raw.(string); ok {
			variant.strLen = utf16Len(s)
		}
		f.Variants = append(f.Variants, variant)
	}
	for _, x := range getList(o, "prerequisites") {
		po := x.(*jsObject)
		f.Prerequisites = append(f.Prerequisites, Prerequisite{getString(po, "flag"), getString(po, "variant")})
	}
	for _, x := range getList(o, "rules") {
		ro := x.(*jsObject)
		f.Rules = append(f.Rules, Rule{
			ID:          getString(ro, "id"),
			Description: getString(ro, "description"),
			Clauses:     toClauses(getList(ro, "clauses")),
			Serve:       toServe(ro.vals["serve"]),
		})
	}
	return f
}

func toSegment(v any) *Segment {
	o := v.(*jsObject)
	s := &Segment{
		Key:         getString(o, "key"),
		ContextKind: getString(o, "contextKind"),
		Included:    toStrings(getList(o, "included")),
		Excluded:    toStrings(getList(o, "excluded")),
		MemberFile:  getString(o, "memberFile"),
		Version:     getInt(o, "version"),
	}
	for _, x := range getList(o, "rules") {
		ro := x.(*jsObject)
		s.Rules = append(s.Rules, SegmentRule{ID: getString(ro, "id"), Clauses: toClauses(getList(ro, "clauses"))})
	}
	return s
}

func toRuleset(v any) *Ruleset {
	o := v.(*jsObject)
	rs := &Ruleset{
		Environment: getString(o, "environment"),
		Version:     getInt(o, "version"),
		Checksum:    getString(o, "checksum"),
		Flags:       map[string]*Flag{},
		Segments:    map[string]*Segment{},
	}
	flags := o.vals["flags"].(*jsObject)
	for _, k := range flags.keys {
		if k == "__proto__" {
			continue
		}
		rs.flagOrder = append(rs.flagOrder, k)
		rs.Flags[k] = toFlag(flags.vals[k])
	}
	segments := o.vals["segments"].(*jsObject)
	for _, k := range segments.keys {
		if k == "__proto__" {
			continue
		}
		rs.segmentOrder = append(rs.segmentOrder, k)
		rs.Segments[k] = toSegment(segments.vals[k])
	}
	return rs
}

// prepare indexes what evaluation needs once the input is valid: segment
// member sets and compiled patterns.
func prepareClauses(clauses []Clause) {
	for i := range clauses {
		c := &clauses[i]
		if c.Operator == "inWindow" {
			c.windows = compileWindows(c)
			continue
		}
		if c.Operator != "matches" {
			continue
		}
		c.patterns = make([]*compiledPattern, len(c.Values))
		for j, v := range c.Values {
			if v.Kind == KindString {
				c.patterns[j], _ = compilePattern(v.String)
			}
		}
	}
}

func prepareFlag(f *Flag) {
	for i := range f.Rules {
		prepareClauses(f.Rules[i].Clauses)
	}
}

func prepareSegment(s *Segment) {
	s.index()
	for i := range s.Rules {
		prepareClauses(s.Rules[i].Clauses)
	}
}

func decode(data []byte) (any, error) {
	v, err := parseJSValue(data)
	if err != nil {
		return nil, &ValidationError{[]ValidationIssue{{"", "invalid JSON: " + err.Error()}}}
	}
	return v, nil
}

func settle(issues []ValidationIssue) error {
	if len(issues) > 0 {
		return &ValidationError{issues}
	}
	return nil
}

// ParseRuleset decodes and validates a ruleset as the server sends it. On
// failure the error is a *ValidationError listing every problem.
func ParseRuleset(data []byte) (*Ruleset, error) {
	v, err := decode(data)
	if err != nil {
		return nil, err
	}
	return rulesetFromValue(v)
}

// rulesetFromValue validates a decoded ruleset and prepares it for evaluation.
func rulesetFromValue(v any) (*Ruleset, error) {
	var s shape
	if !s.ruleset(v) {
		return nil, &ValidationError{s.issues}
	}
	rs := toRuleset(v)
	if err := settle(rulesetIssues(rs)); err != nil {
		return nil, err
	}
	for _, f := range rs.Flags {
		prepareFlag(f)
	}
	for _, seg := range rs.Segments {
		prepareSegment(seg)
	}
	return rs, nil
}

// ParseFlag decodes and validates one flag, as a stream patch carries it.
func ParseFlag(data []byte) (*Flag, error) {
	v, err := decode(data)
	if err != nil {
		return nil, err
	}
	return flagFromValue(v)
}

// flagFromValue validates a decoded flag and prepares it for evaluation.
func flagFromValue(v any) (*Flag, error) {
	var s shape
	if !s.flag(v, path{}) {
		return nil, &ValidationError{s.issues}
	}
	f := toFlag(v)
	if err := settle(flagIssues(f)); err != nil {
		return nil, err
	}
	prepareFlag(f)
	return f, nil
}

// ParseSegment decodes and validates one segment, as a stream patch carries it.
func ParseSegment(data []byte) (*Segment, error) {
	v, err := decode(data)
	if err != nil {
		return nil, err
	}
	return segmentFromValue(v)
}

// segmentFromValue validates a decoded segment and prepares it for evaluation.
func segmentFromValue(v any) (*Segment, error) {
	var s shape
	if !s.segment(v, path{}) {
		return nil, &ValidationError{s.issues}
	}
	seg := toSegment(v)
	if err := settle(segmentIssues(seg)); err != nil {
		return nil, err
	}
	prepareSegment(seg)
	return seg, nil
}
