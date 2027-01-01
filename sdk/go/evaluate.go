package flagship

// Evaluation, as in packages/core/src/evaluate.ts. Order: kill switch, then
// prerequisites, then rules top to bottom (first match wins), then the
// default rule.

// Reason says why a context got the value it got. Names follow the
// OpenFeature specification.
type Reason string

const (
	ReasonDisabled           Reason = "DISABLED"
	ReasonPrerequisiteFailed Reason = "PREREQUISITE_FAILED"
	ReasonTargetingMatch     Reason = "TARGETING_MATCH"
	ReasonSplit              Reason = "SPLIT"
	ReasonDefault            Reason = "DEFAULT"
	ReasonError              Reason = "ERROR"
)

// ErrorCode says what went wrong when Reason is ReasonError.
type ErrorCode string

const (
	ErrorFlagNotFound      ErrorCode = "FLAG_NOT_FOUND"
	ErrorInvalidContext    ErrorCode = "INVALID_CONTEXT"
	ErrorPrerequisiteCycle ErrorCode = "PREREQUISITE_CYCLE"
	ErrorMalformedFlag     ErrorCode = "MALFORMED_FLAG"
)

// Evaluation is the outcome of evaluating one flag for one context. When
// Reason is ReasonError, ErrorCode and Message are set and the caller falls
// back to its own default; otherwise Variant and Value are, and RuleID names
// the rule that matched for ReasonTargetingMatch.
type Evaluation struct {
	Reason    Reason
	Variant   string
	Value     any
	RuleID    string
	ErrorCode ErrorCode
	Message   string
}

const invalidContextMessage = `context must be an object with a non-empty string "key", or a multi-kind context ` +
	`({ "kind": "multi", "user": { "key": ... }, ... }) whose every kind has one`

func evalError(code ErrorCode, message string) Evaluation {
	return Evaluation{Reason: ReasonError, ErrorCode: code, Message: message}
}

// inSegment: exclusion wins over inclusion and over rules. The lists hold
// keys of the segment's context kind ("user" when it names none); a context
// without that kind is on neither, and only the rules, whose clauses name
// their own kinds, can match it.
func inSegment(s *Segment, ec *evalContext) bool {
	if _, key, ok := ec.of(s.ContextKind); ok {
		if s.isExcluded(key) {
			return false
		}
		if s.isIncluded(key) || (s.file != nil && s.file.has(key)) {
			return true
		}
	}
	for i := range s.Rules {
		if allAttributeClauses(s.Rules[i].Clauses, ec) {
			return true
		}
	}
	return false
}

func allAttributeClauses(clauses []Clause, ec *evalContext) bool {
	for i := range clauses {
		if !clauses[i].matchAttribute(ec) {
			return false
		}
	}
	return true
}

func matchClause(rs *Ruleset, c *Clause, ec *evalContext) bool {
	if c.Operator != "inSegment" {
		return c.matchAttribute(ec)
	}
	hit := false
	for _, k := range c.Segments {
		if s, ok := rs.Segments[k]; ok && s != nil && inSegment(s, ec) {
			hit = true
			break
		}
	}
	if c.Negate {
		return !hit
	}
	return hit
}

func serveVariant(f *Flag, variant string, reason Reason, ruleID string) Evaluation {
	for i := range f.Variants {
		if f.Variants[i].Key == variant {
			return Evaluation{Reason: reason, Variant: variant, Value: f.Variants[i].Value, RuleID: ruleID}
		}
	}
	return evalError(ErrorMalformedFlag, `flag "`+f.Key+`" refers to a missing variant`)
}

func resolveServe(f *Flag, s *Serve, ec *evalContext) string {
	if s.Rollout == nil {
		return s.Variant
	}
	return pickVariant(s.Rollout, bucketFor(f.Salt, ec, s.Rollout))
}

// evaluateFlag evaluates f with stack holding the flags being evaluated,
// outermost first. Appending to stack only writes past its length, into
// slots that belonged to an earlier sibling's finished evaluation.
func evaluateFlag(rs *Ruleset, f *Flag, ec *evalContext, stack []string) Evaluation {
	if !f.Enabled {
		return serveVariant(f, f.OffVariant, ReasonDisabled, "")
	}
	for _, p := range f.Prerequisites {
		if contains(stack, p.Flag) || len(stack) >= prerequisiteDepth {
			return evalError(ErrorPrerequisiteCycle,
				`prerequisites of "`+f.Key+`" form a cycle or are nested too deeply`)
		}
		target, ok := rs.Flags[p.Flag]
		if !ok || target == nil {
			return serveVariant(f, f.OffVariant, ReasonPrerequisiteFailed, "")
		}
		result := evaluateFlag(rs, target, ec, append(stack, target.Key))
		if result.Reason == ReasonError {
			return result
		}
		if !target.Enabled || result.Variant != p.Variant {
			return serveVariant(f, f.OffVariant, ReasonPrerequisiteFailed, "")
		}
	}
	for i := range f.Rules {
		rule := &f.Rules[i]
		matched := true
		for j := range rule.Clauses {
			if !matchClause(rs, &rule.Clauses[j], ec) {
				matched = false
				break
			}
		}
		if matched {
			return serveVariant(f, resolveServe(f, &rule.Serve, ec), ReasonTargetingMatch, rule.ID)
		}
	}
	reason := ReasonSplit
	if f.Fallthrough.Rollout == nil {
		reason = ReasonDefault
	}
	return serveVariant(f, resolveServe(f, &f.Fallthrough, ec), reason, "")
}

// Evaluate evaluates one flag for one context. It never panics on a parsed
// ruleset: problems come back as ReasonError so the caller can fall back to
// its own default.
func Evaluate(rs *Ruleset, flagKey string, ctx Context) Evaluation {
	f, ok := rs.Flags[flagKey]
	if !ok || f == nil {
		return evalError(ErrorFlagNotFound, `no flag "`+flagKey+`"`)
	}
	ec, ok := readContext(ctx)
	if !ok {
		return evalError(ErrorInvalidContext, invalidContextMessage)
	}
	var stack [prerequisiteDepth]string
	stack[0] = f.Key
	return evaluateFlag(rs, f, &ec, stack[:1])
}

// EvaluateAll evaluates every flag that include accepts (every flag when
// include is nil), for instance the ones client-side keys may see.
func EvaluateAll(rs *Ruleset, ctx Context, include func(*Flag) bool) map[string]Evaluation {
	out := make(map[string]Evaluation, len(rs.Flags))
	for _, k := range rs.keys() {
		f := rs.Flags[k]
		if f != nil && (include == nil || include(f)) {
			out[f.Key] = Evaluate(rs, f.Key, ctx)
		}
	}
	return out
}

// keys lists flag keys in Object.keys order when the ruleset was parsed,
// and in map order when it was built by hand.
func (rs *Ruleset) keys() []string {
	if len(rs.flagOrder) == len(rs.Flags) {
		return rs.flagOrder
	}
	out := make([]string, 0, len(rs.Flags))
	for k := range rs.Flags {
		out = append(out, k)
	}
	return out
}
