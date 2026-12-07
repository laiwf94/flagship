package flagship

import (
	"math"
	"regexp"
)

// rulesetHeader says whether a ruleset response holds the whole ruleset
// ("full") or only what changed since the version asked for ("delta").
const rulesetHeader = "X-Flagship-Ruleset"

var hex64 = regexp.MustCompile(`^[0-9a-f]{64}$`)

// deltaEntry is one flag or segment a delta replaces, or removes when both
// flag and segment are nil.
type deltaEntry struct {
	id      entryID
	after   *digest256
	flag    *Flag
	segment *Segment
}

func safeVersion(v any) (int64, bool) {
	f, ok := v.(float64)
	if !ok || f < 0 || f != math.Trunc(f) || f > 1<<53-1 {
		return 0, false
	}
	return int64(f), true
}

// delta applies a polled delta (RulesetDelta in @flagship/core): every
// listed flag or segment is replaced by its value, and null removes it. It
// is checked whole before anything changes and refused, after a resync so
// the caller fetches the whole ruleset, when it is malformed, starts from
// another version or environment, holds an invalid entry, or does not give
// the checksum it carries.
func (b *batch) delta(v any) bool {
	c := b.c
	refuse := func(reason string, kv ...any) bool {
		c.resync(reason, kv...)
		return false
	}
	if b.rs == nil || c.digest == nil {
		return refuse("a delta arrived for a request that asked for the whole ruleset")
	}
	obj, isObj := v.(*jsObject)
	if !isObj {
		return refuse("the delta is not an object")
	}
	env, envOK := obj.vals["environment"].(string)
	from, fromOK := safeVersion(obj.vals["from"])
	to, toOK := safeVersion(obj.vals["version"])
	checksum, sumOK := obj.vals["checksum"].(string)
	flags, flagsOK := obj.vals["flags"].(*jsObject)
	segments, segmentsOK := obj.vals["segments"].(*jsObject)
	if !envOK || !fromOK || !toOK || !sumOK || !hex64.MatchString(checksum) || !flagsOK || !segmentsOK {
		return refuse("the delta is malformed")
	}
	if env != b.rs.Environment {
		return refuse("the delta is for another environment", "expected", b.rs.Environment, "actual", env)
	}
	if from != b.rs.Version || to < from {
		return refuse("the delta does not start at the version in use",
			"from", from, "version", to, "current", b.rs.Version)
	}
	entries := make([]deltaEntry, 0, len(flags.keys)+len(segments.keys))
	sum := c.digest.sum
	for _, kind := range [...]string{"flag", "segment"} {
		list := flags
		if kind == "segment" {
			list = segments
		}
		for _, key := range list.keys {
			if !isKey(key) {
				return refuse("the delta has an invalid "+kind+" key", "key", key)
			}
			e := deltaEntry{id: entryID{kind, key}}
			if value := list.vals[key]; value != nil {
				var err error
				var got string
				if kind == "flag" {
					if e.flag, err = flagFromValue(value); err == nil {
						got = e.flag.Key
					}
				} else if e.segment, err = segmentFromValue(value); err == nil {
					got = e.segment.Key
				}
				if err != nil {
					return refuse("the delta has an invalid "+kind, "key", key, "issues", err.Error())
				}
				if got != key {
					return refuse("the delta lists a "+kind+" under another key", "key", key, "actual", got)
				}
				d, ok := entryDigest(kind, key, value)
				if !ok {
					return refuse("the delta has an invalid "+kind, "key", key)
				}
				e.after = &d
			}
			if before, ok := c.digest.entries[e.id]; ok {
				sum = sum.sub(before)
			}
			if e.after != nil {
				sum = sum.add(*e.after)
			}
			entries = append(entries, e)
		}
	}
	if sum.hex() != checksum {
		return refuse("the delta does not match its checksum",
			"version", to, "expected", checksum, "actual", sum.hex())
	}
	b.own()
	rs := b.rs
	for _, e := range entries {
		before, had := c.digest.entries[e.id]
		if e.after == nil {
			delete(c.digest.entries, e.id)
		} else {
			c.digest.entries[e.id] = *e.after
		}
		// Listed with the value it already has: nothing to change or announce.
		if had == (e.after != nil) && (!had || before == *e.after) {
			continue
		}
		b.set(e.id.kind, e.id.key, e.flag, e.segment)
		b.touch(e.id.kind, e.id.key)
	}
	c.digest.sum = sum
	rs.Version = to
	rs.Checksum = checksum
	c.checksumFailures = 0
	c.deltas.Add(1)
	b.dirty = true
	return true
}
