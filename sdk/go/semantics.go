package flagship

import (
	"fmt"
	"strings"
)

// Checks on an input whose shape is already right, as in
// packages/core/src/semantics.ts: variant types, references between flags
// and segments, prerequisite cycles.

type issues struct {
	list []ValidationIssue
}

func (is *issues) add(p path, message string) {
	is.list = append(is.list, ValidationIssue{formatPath(p), message})
}

// duplicates lists values that appear more than once, in the order their
// second occurrence appears.
func duplicates(values []string) []string {
	seen := make(map[string]bool, len(values))
	var dup []string
	for _, v := range values {
		if seen[v] && !containsString(dup, v) {
			dup = append(dup, v)
		}
		seen[v] = true
	}
	return dup
}

func checkVariantValue(f *Flag, index int, is *issues) {
	v := &f.Variants[index]
	p := path{"variants", index, "value"}
	switch f.Type {
	case "boolean":
		if _, ok := v.Value.(bool); !ok {
			is.add(p, "must be true or false for a boolean flag")
		}
	case "number":
		if _, ok := v.Value.(float64); !ok {
			is.add(p, "must be a number for a number flag")
		}
	case "string":
		if _, ok := v.Value.(string); !ok {
			is.add(p, "must be a string for a string flag")
		} else if v.strLen > maxStringValueLength {
			is.add(p, fmt.Sprintf("must be at most %d characters", maxStringValueLength))
		}
	case "json":
		if v.jsonLen > maxJSONValueBytes {
			is.add(p, fmt.Sprintf("must serialize to at most %d bytes", maxJSONValueBytes))
		}
	}
}

func checkServe(s *Serve, variants map[string]bool, p path, is *issues) {
	if s.Rollout == nil {
		if !variants[s.Variant] {
			is.add(p.with("variant"), `unknown variant "`+s.Variant+`"`)
		}
		return
	}
	names := make([]string, len(s.Rollout.Variants))
	for i, wv := range s.Rollout.Variants {
		names[i] = wv.Variant
		if !variants[wv.Variant] {
			is.add(p.with("rollout", "variants", i, "variant"), `unknown variant "`+wv.Variant+`"`)
		}
	}
	for _, d := range duplicates(names) {
		is.add(p.with("rollout", "variants"), `variant "`+d+`" appears more than once`)
	}
}

func checkClauses(clauses []Clause, p path, is *issues) {
	for c := range clauses {
		clause := &clauses[c]
		if clause.Operator == "inSegment" {
			continue
		}
		for _, problem := range clauseValueProblems(clause) {
			if problem.index < 0 {
				is.add(p.with(c, "values"), problem.message)
			} else {
				is.add(p.with(c, "values", problem.index), problem.message)
			}
		}
		if sub, message, ok := clauseZoneProblem(clause); ok {
			is.add(p.with(append([]any{c}, sub...)...), message)
		}
	}
}

func checkFlag(f *Flag, is *issues) {
	keys := make([]string, len(f.Variants))
	for i := range f.Variants {
		keys[i] = f.Variants[i].Key
	}
	for _, d := range duplicates(keys) {
		is.add(path{"variants"}, `duplicate variant key "`+d+`"`)
	}
	for i := range f.Variants {
		checkVariantValue(f, i, is)
	}
	if f.Type == "boolean" {
		hasTrue, hasFalse := false, false
		for i := range f.Variants {
			if b, ok := f.Variants[i].Value.(bool); ok {
				hasTrue = hasTrue || b
				hasFalse = hasFalse || !b
			}
		}
		if len(f.Variants) != 2 || !hasTrue || !hasFalse {
			is.add(path{"variants"}, "a boolean flag has exactly two variants, true and false")
		}
	}

	variants := make(map[string]bool, len(keys))
	for _, k := range keys {
		variants[k] = true
	}
	if !variants[f.OffVariant] {
		is.add(path{"offVariant"}, `unknown variant "`+f.OffVariant+`"`)
	}
	checkServe(&f.Fallthrough, variants, path{"fallthrough"}, is)
	ids := make([]string, len(f.Rules))
	for i := range f.Rules {
		ids[i] = f.Rules[i].ID
		checkClauses(f.Rules[i].Clauses, path{"rules", i, "clauses"}, is)
		checkServe(&f.Rules[i].Serve, variants, path{"rules", i, "serve"}, is)
	}
	for _, d := range duplicates(ids) {
		is.add(path{"rules"}, `duplicate rule id "`+d+`"`)
	}

	prereqs := make([]string, len(f.Prerequisites))
	for i, p := range f.Prerequisites {
		prereqs[i] = p.Flag
		if p.Flag == f.Key {
			is.add(path{"prerequisites", i, "flag"}, "a flag cannot be its own prerequisite")
		}
	}
	for _, d := range duplicates(prereqs) {
		is.add(path{"prerequisites"}, `prerequisite "`+d+`" is listed more than once`)
	}
}

func checkSegment(s *Segment, is *issues) {
	ids := make([]string, len(s.Rules))
	for i := range s.Rules {
		ids[i] = s.Rules[i].ID
		checkClauses(s.Rules[i].Clauses, path{"rules", i, "clauses"}, is)
	}
	for _, d := range duplicates(ids) {
		is.add(path{"rules"}, `duplicate rule id "`+d+`"`)
	}
}

// scoped runs a check and files its issues under prefix.
func scoped(prefix path, run func(*issues), into *issues) {
	var inner issues
	run(&inner)
	head := formatPath(prefix)
	for _, issue := range inner.list {
		sep := "."
		if strings.HasPrefix(issue.Path, "[") {
			sep = ""
		}
		into.list = append(into.list, ValidationIssue{head + sep + issue.Path, issue.Message})
	}
}

func flagIssues(f *Flag) []ValidationIssue {
	var is issues
	checkFlag(f, &is)
	return is.list
}

func segmentIssues(s *Segment) []ValidationIssue {
	var is issues
	checkSegment(s, &is)
	return is.list
}

func rulesetIssues(rs *Ruleset) []ValidationIssue {
	var is issues
	if len(rs.flagOrder) > maxFlagsPerRuleset {
		is.add(path{"flags"}, fmt.Sprintf("at most %d flags per environment", maxFlagsPerRuleset))
	}
	if len(rs.segmentOrder) > maxSegmentsPerRuleset {
		is.add(path{"segments"}, fmt.Sprintf("at most %d segments per environment", maxSegmentsPerRuleset))
	}
	for _, key := range rs.segmentOrder {
		s := rs.Segments[key]
		if s.Key != key {
			is.add(path{"segments", key, "key"}, `must equal its map key "`+key+`"`)
		}
		scoped(path{"segments", key}, func(inner *issues) { checkSegment(s, inner) }, &is)
	}
	for _, key := range rs.flagOrder {
		f := rs.Flags[key]
		if f.Key != key {
			is.add(path{"flags", key, "key"}, `must equal its map key "`+key+`"`)
		}
		scoped(path{"flags", key}, func(inner *issues) { checkFlag(f, inner) }, &is)
		checkReferences(rs, f, &is)
	}
	if len(is.list) == 0 {
		checkPrerequisiteGraph(rs, &is)
	}
	return is.list
}

// checkPrerequisiteGraph rejects prerequisite cycles and chains longer than
// prerequisiteDepth flags. It runs once references are known to be valid.
func checkPrerequisiteGraph(rs *Ruleset, is *issues) {
	const visiting, done = 1, 2
	state := map[string]int{}
	depth := map[string]int{}
	var stack []string

	var visit func(key string)
	visit = func(key string) {
		state[key] = visiting
		stack = append(stack, key)
		deepest := 0
		if f := rs.Flags[key]; f != nil {
			for _, p := range f.Prerequisites {
				seen := state[p.Flag]
				if seen == visiting {
					start := 0
					for i, k := range stack {
						if k == p.Flag {
							start = i
							break
						}
					}
					cycle := append(append([]string{}, stack[start:]...), p.Flag)
					is.add(path{"flags", key, "prerequisites"}, "prerequisites form a cycle: "+strings.Join(cycle, " -> "))
					continue
				}
				if seen == 0 {
					visit(p.Flag)
				}
				if d := depth[p.Flag]; d > deepest {
					deepest = d
				}
			}
		}
		stack = stack[:len(stack)-1]
		state[key] = done
		depth[key] = deepest + 1
	}

	for _, key := range rs.flagOrder {
		if state[key] == 0 {
			visit(key)
		}
		if depth[key] > prerequisiteDepth {
			is.add(path{"flags", key, "prerequisites"},
				fmt.Sprintf("prerequisite chain is longer than %d flags", prerequisiteDepth))
		}
	}
}

func checkReferences(rs *Ruleset, f *Flag, is *issues) {
	for r := range f.Rules {
		for c, clause := range f.Rules[r].Clauses {
			if clause.Operator != "inSegment" {
				continue
			}
			for i, s := range clause.Segments {
				if _, ok := rs.Segments[s]; !ok {
					is.add(path{"flags", f.Key, "rules", r, "clauses", c, "segments", i}, `unknown segment "`+s+`"`)
				}
			}
		}
	}
	for i, p := range f.Prerequisites {
		target, ok := rs.Flags[p.Flag]
		at := path{"flags", f.Key, "prerequisites", i}
		if !ok {
			is.add(at.with("flag"), `unknown flag "`+p.Flag+`"`)
			continue
		}
		found := false
		for _, v := range target.Variants {
			if v.Key == p.Variant {
				found = true
				break
			}
		}
		if !found {
			is.add(at.with("variant"), `flag "`+p.Flag+`" has no variant "`+p.Variant+`"`)
		}
	}
}
