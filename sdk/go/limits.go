// Package flagship is the Go server SDK for flagship. This file and the
// others beside it are a port of packages/core: the ruleset model, its
// validation and the evaluator. They answer exactly as the TypeScript core
// does; goSdk.test.ts in packages/core generates vectors from the TypeScript
// side and runs this package's tests against them.
package flagship

import "unicode/utf8"

// Hard limits on ruleset size, the same as LIMITS in packages/core/src/limits.ts.
// Lengths are counted in UTF-16 code units, as JavaScript's String.length counts.
const (
	maxKeyLength           = 100
	maxRuleIDLength        = 64
	maxVariantsPerFlag     = 20
	maxStringValueLength   = 4096
	maxJSONValueBytes      = 32768
	maxRulesPerFlag        = 100
	maxClausesPerRule      = 20
	maxValuesPerClause     = 1000
	maxClauseValueLength   = 1024
	maxSegmentsPerClause   = 20
	maxPrerequisites       = 10
	prerequisiteDepth      = 10
	maxSegmentMembers      = 10000
	maxSegmentMemberLength = 256
	maxSegmentRules        = 50
	maxAttributeNameLength = 64
	maxDescriptionLength   = 500
	maxVariantNameLength   = 100
	maxRegexPatternLength  = 256
	maxRegexInputLength    = 1024
	maxFlagsPerRuleset     = 5000
	maxSegmentsPerRuleset  = 1000
	maxZoneNameLength      = 64
	maxZoneRuleLength      = 8192
)

// RolloutTotal is the sum of a rollout's weights: 1 unit is 0.001%.
const RolloutTotal = 100000

// maxSafeInteger is JavaScript's Number.MAX_SAFE_INTEGER, 2^53 - 1.
const maxSafeInteger = 9007199254740991

var attributeOperators = [...]string{
	"equals", "in", "contains", "startsWith", "endsWith", "matches",
	"lt", "lte", "gt", "gte", "semverEq", "semverLt", "semverGt",
	"before", "after", "inWindow",
}

var flagTypes = [...]string{"boolean", "string", "number", "json"}

func isAttributeOperator(s string) bool {
	for _, op := range attributeOperators {
		if op == s {
			return true
		}
	}
	return false
}

func isFlagType(s string) bool {
	for _, t := range flagTypes {
		if t == s {
			return true
		}
	}
	return false
}

// utf16Len is the length JavaScript reports for s: code points above U+FFFF
// count twice. Invalid bytes count once, as the U+FFFD they decode to.
func utf16Len(s string) int {
	n := 0
	for i := 0; i < len(s); {
		c := s[i]
		if c < utf8.RuneSelf {
			n++
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
		i += size
	}
	return n
}

func isAlnum(c byte) bool {
	return (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')
}

// isKey reports whether s is a key: 1 to 100 characters matching
// ^[A-Za-z0-9][A-Za-z0-9._-]*$. Every accepted character is ASCII, so bytes
// and UTF-16 units agree.
func isKey(s string) bool {
	return isKeyMax(s, maxKeyLength)
}

func isKeyMax(s string, max int) bool {
	if len(s) < 1 || len(s) > max || !isAlnum(s[0]) {
		return false
	}
	for i := 1; i < len(s); i++ {
		c := s[i]
		if !isAlnum(c) && c != '.' && c != '_' && c != '-' {
			return false
		}
	}
	return true
}

// isAttributeName matches ^[A-Za-z_][A-Za-z0-9_.-]*$ with 1 to 64 characters.
func isAttributeName(s string) bool {
	if len(s) < 1 || len(s) > maxAttributeNameLength {
		return false
	}
	c := s[0]
	if !(c >= 'A' && c <= 'Z') && !(c >= 'a' && c <= 'z') && c != '_' {
		return false
	}
	for i := 1; i < len(s); i++ {
		c := s[i]
		if !isAlnum(c) && c != '_' && c != '.' && c != '-' {
			return false
		}
	}
	return true
}

func isChecksum(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}
