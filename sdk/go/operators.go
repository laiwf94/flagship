package flagship

import "strings"

// Attribute clause matching, as in packages/core/src/operators.ts.

// scalar is one context value reduced to the kinds a clause can compare.
type scalar struct {
	kind ValueKind // 0 for anything a clause never matches
	str  string
	num  float64
	b    bool
}

// toNumber accepts Go's numeric types as numbers, so a Context built in Go
// with int attributes compares like one decoded from JSON.
func toNumber(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		return n, true
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	case int32:
		return float64(n), true
	case int16:
		return float64(n), true
	case int8:
		return float64(n), true
	case uint:
		return float64(n), true
	case uint64:
		return float64(n), true
	case uint32:
		return float64(n), true
	case uint16:
		return float64(n), true
	case uint8:
		return float64(n), true
	case float32:
		return float64(n), true
	}
	return 0, false
}

func toScalar(v any) scalar {
	switch x := v.(type) {
	case string:
		return scalar{kind: KindString, str: x}
	case bool:
		return scalar{kind: KindBool, b: x}
	}
	if n, ok := toNumber(v); ok {
		return scalar{kind: KindNumber, num: n}
	}
	return scalar{}
}

func matchOne(op string, actual scalar, expected *ClauseValue, pattern *compiledPattern) bool {
	switch op {
	case "equals", "in":
		if actual.kind != expected.Kind {
			return false
		}
		switch actual.kind {
		case KindString:
			return actual.str == expected.String
		case KindNumber:
			return actual.num == expected.Number
		case KindBool:
			return actual.b == expected.Bool
		}
		return false
	case "contains":
		return actual.kind == KindString && expected.Kind == KindString &&
			strings.Contains(actual.str, expected.String)
	case "startsWith":
		return actual.kind == KindString && expected.Kind == KindString &&
			strings.HasPrefix(actual.str, expected.String)
	case "endsWith":
		return actual.kind == KindString && expected.Kind == KindString &&
			strings.HasSuffix(actual.str, expected.String)
	case "matches":
		if actual.kind != KindString || expected.Kind != KindString {
			return false
		}
		if pattern != nil {
			return pattern.search(actual.str)
		}
		return matchesPattern(expected.String, actual.str)
	case "lt", "lte", "gt", "gte":
		if actual.kind != KindNumber || expected.Kind != KindNumber {
			return false
		}
		a, b := actual.num, expected.Number
		switch op {
		case "lt":
			return a < b
		case "lte":
			return a <= b
		case "gt":
			return a > b
		}
		return a >= b
	case "semverEq", "semverLt", "semverGt":
		if actual.kind != KindString || expected.Kind != KindString {
			return false
		}
		a, ok := parseSemver(actual.str)
		if !ok {
			return false
		}
		b, ok := parseSemver(expected.String)
		if !ok {
			return false
		}
		c := compareSemver(a, b)
		switch op {
		case "semverEq":
			return c == 0
		case "semverLt":
			return c < 0
		}
		return c > 0
	case "before", "after":
		if expected.Kind != KindString {
			return false
		}
		a, ok := instantOf(actual)
		if !ok {
			return false
		}
		b, ok := parseTimestamp(expected.String)
		if !ok {
			return false
		}
		if op == "before" {
			return a < b
		}
		return a > b
	}
	return false
}

// compiledWindows is an inWindow clause's zone and windows, parsed; zone is
// nil and a window nil when they do not parse.
type compiledWindows struct {
	zone    *zoneRule
	windows []*window
}

func compileWindows(c *Clause) *compiledWindows {
	cw := &compiledWindows{windows: make([]*window, len(c.Values))}
	if c.Zone != nil {
		cw.zone, _ = parseZoneRule(c.Zone.Rule)
	}
	for i, v := range c.Values {
		if v.Kind != KindString {
			continue
		}
		if w, ok := parseWindow(v.String); ok {
			cw.windows[i] = &w
		}
	}
	return cw
}

func (cw *compiledWindows) match(actual scalar) bool {
	if cw.zone == nil {
		return false
	}
	at, ok := instantOf(actual)
	if !ok {
		return false
	}
	for _, w := range cw.windows {
		if w != nil && w.contains(cw.zone, at) {
			return true
		}
	}
	return false
}

func (c *Clause) matchesAny(item any) bool {
	actual := toScalar(item)
	if actual.kind == 0 {
		return false
	}
	if c.Operator == "inWindow" {
		cw := c.windows
		if cw == nil {
			// A Clause built in Go rather than parsed from a ruleset.
			cw = compileWindows(c)
		}
		return cw.match(actual)
	}
	for i := range c.Values {
		var pattern *compiledPattern
		if i < len(c.patterns) {
			pattern = c.patterns[i]
		}
		if matchOne(c.Operator, actual, &c.Values[i], pattern) {
			return true
		}
	}
	return false
}

// matchAttribute is true when any value of the attribute matches any value
// of the clause; a list attribute matches if any element does. A missing or
// null attribute never matches, negated or not: "country is not US" says
// nothing about someone whose country is unknown. The attribute is read
// from the clause's context kind; a context without it is missing the
// attribute the same way.
func (c *Clause) matchAttribute(ec *evalContext) bool {
	attrs, _, ok := ec.of(c.ContextKind)
	if !ok {
		return false
	}
	actual, ok := attrs[c.Attribute]
	if !ok || actual == nil {
		return false
	}
	hit := false
	switch list := actual.(type) {
	case []any:
		for _, item := range list {
			if c.matchesAny(item) {
				hit = true
				break
			}
		}
	case []string:
		for _, item := range list {
			if c.matchesAny(item) {
				hit = true
				break
			}
		}
	case []float64:
		for _, item := range list {
			if c.matchesAny(item) {
				hit = true
				break
			}
		}
	case []int:
		for _, item := range list {
			if c.matchesAny(item) {
				hit = true
				break
			}
		}
	case []bool:
		for _, item := range list {
			if c.matchesAny(item) {
				hit = true
				break
			}
		}
	default:
		hit = c.matchesAny(actual)
	}
	if c.Negate {
		return !hit
	}
	return hit
}

// valueProblem is a problem with a clause's values; index is -1 when it is
// about the list as a whole.
type valueProblem struct {
	index   int
	message string
}

// clauseValueProblems runs the per-operator checks on clause values.
func clauseValueProblems(c *Clause) []valueProblem {
	var out []valueProblem
	single := func() {
		if len(c.Values) != 1 {
			out = append(out, valueProblem{-1, `"` + c.Operator + `" takes exactly one value`})
		}
	}
	switch c.Operator {
	case "equals":
		single()
	case "contains", "startsWith", "endsWith":
		for i, v := range c.Values {
			if v.Kind != KindString || v.String == "" {
				out = append(out, valueProblem{i, "must be a non-empty string"})
			}
		}
	case "matches":
		for i, v := range c.Values {
			if v.Kind != KindString {
				out = append(out, valueProblem{i, "must be a pattern string"})
				continue
			}
			if problem := patternProblem(v.String); problem != "" {
				out = append(out, valueProblem{i, "invalid pattern: " + problem})
			}
		}
	case "lt", "lte", "gt", "gte":
		single()
		for i, v := range c.Values {
			if v.Kind != KindNumber {
				out = append(out, valueProblem{i, "must be a number"})
			}
		}
	case "semverEq", "semverLt", "semverGt":
		single()
		for i, v := range c.Values {
			if _, ok := parseSemver(v.String); v.Kind != KindString || !ok {
				out = append(out, valueProblem{i, "must be a semantic version such as 2.4.0"})
			}
		}
	case "before", "after":
		single()
		for i, v := range c.Values {
			if _, ok := parseTimestamp(v.String); v.Kind != KindString || !ok {
				out = append(out, valueProblem{i, "must be an RFC 3339 timestamp such as 2027-01-04T09:00:00Z"})
			}
		}
	case "inWindow":
		for i, v := range c.Values {
			if _, ok := parseWindow(v.String); v.Kind != KindString || !ok {
				out = append(out, valueProblem{i, `must be a window such as "mon-fri 09:00-17:00"`})
			}
		}
	}
	return out
}

// clauseZoneProblem is the problem with a clause's zone, as the path under
// the clause and a message: inWindow needs one with a rule that parses, and
// no other operator takes one. ok is false when there is none.
func clauseZoneProblem(c *Clause) (sub []any, message string, ok bool) {
	if c.Operator != "inWindow" {
		if c.Zone == nil {
			return nil, "", false
		}
		return []any{"zone"}, `is only used by "inWindow"`, true
	}
	if c.Zone == nil {
		return []any{"zone"}, `is required by "inWindow"`, true
	}
	if _, parsed := parseZoneRule(c.Zone.Rule); !parsed {
		return []any{"zone", "rule"}, `must be a POSIX TZ rule such as "CET-1CEST,M3.5.0,M10.5.0/3", optionally followed by ";" and offset changes`, true
	}
	return nil, "", false
}
