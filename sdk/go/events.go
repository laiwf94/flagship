package flagship

import (
	"encoding/json"
	"math"
)

// Events an SDK reports, in the shape POST /sdk/v1/events takes. Times are
// Unix milliseconds.

// countEvent says a flag served a variant count times since At.
type countEvent struct {
	Flag    string `json:"flag"`
	Variant string `json:"variant"`
	Count   int64  `json:"count"`
	At      int64  `json:"at"`
}

// firstExposure is the first variant a context was bucketed into by a split.
type firstExposure struct {
	Flag    string `json:"flag"`
	Variant string `json:"variant"`
	Key     string `json:"key"`
	At      int64  `json:"at"`
}

// conversion is one Track call.
type conversion struct {
	ID    string   `json:"id"`
	Event string   `json:"event"`
	Key   string   `json:"key"`
	Value *float64 `json:"value,omitempty"`
	At    int64    `json:"at"`
}

// eventBatch is one request body; empty lists are left out.
type eventBatch struct {
	Events      []countEvent    `json:"events,omitempty"`
	Exposures   []firstExposure `json:"exposures,omitempty"`
	Conversions []conversion    `json:"conversions,omitempty"`
}

func (b *eventBatch) items() int {
	return len(b.Events) + len(b.Exposures) + len(b.Conversions)
}

// The server's limits on one events request: 1,000 items, a 256 KiB body
// and counts of at most 1,000,000. Requests are packed to 200,000 bytes so
// they stay under the body limit with room to spare.
const (
	maxBatchItems = 1000
	maxBatchBytes = 200_000
	maxCount      = 1_000_000
)

// jsonSize is the length of v encoded as JSON, plus one for the comma.
func jsonSize(v any) int {
	b, err := json.Marshal(v)
	if err != nil {
		return maxBatchBytes
	}
	return len(b) + 1
}

// packEvents splits pending events into request bodies the server accepts:
// at most 1,000 items each, well under its body limit, and no count above
// 1,000,000 (a larger one is split across items).
func packEvents(all eventBatch) []eventBatch {
	var out []eventBatch
	var cur eventBatch
	bytes := 0
	room := func(size int) {
		if cur.items() >= maxBatchItems || (cur.items() > 0 && bytes+size > maxBatchBytes) {
			out = append(out, cur)
			cur = eventBatch{}
			bytes = 0
		}
		bytes += size
	}
	for _, e := range all.Events {
		for e.Count > 0 {
			part := e
			part.Count = min(e.Count, maxCount)
			e.Count -= part.Count
			room(jsonSize(part))
			cur.Events = append(cur.Events, part)
		}
	}
	for _, e := range all.Exposures {
		room(jsonSize(e))
		cur.Exposures = append(cur.Exposures, e)
	}
	for _, c := range all.Conversions {
		room(jsonSize(c))
		cur.Conversions = append(cur.Conversions, c)
	}
	if cur.items() > 0 {
		out = append(out, cur)
	}
	return out
}

type variantKey struct {
	flag, variant string
}

type exposureKey struct {
	flag, context string
}

// eventBuffer holds events between flushes: exposure counts by flag and
// variant, first exposures by flag and context, and conversions. Every part
// is bounded; what doesn't fit is counted as dropped. The caller locks.
type eventBuffer struct {
	maxKeys, maxEvents int
	counts             map[variantKey]int64
	first              map[exposureKey]firstExposure
	conversions        []conversion
	since              int64 // start of the window the counts cover
	droppedExposures   int64
	droppedEvents      int64
}

func newEventBuffer(maxKeys, maxEvents int, now int64) *eventBuffer {
	return &eventBuffer{
		maxKeys:   maxKeys,
		maxEvents: maxEvents,
		counts:    map[variantKey]int64{},
		first:     map[exposureKey]firstExposure{},
		since:     now,
	}
}

func (b *eventBuffer) pending() int {
	return len(b.first) + len(b.conversions)
}

func (b *eventBuffer) empty() bool {
	return len(b.counts) == 0 && b.pending() == 0
}

func (b *eventBuffer) count(flag, variant string, n int64) {
	k := variantKey{flag, variant}
	if had, ok := b.counts[k]; ok {
		// Saturate rather than wrap; packing splits large counts anyway.
		if had > math.MaxInt64-n {
			b.counts[k] = math.MaxInt64
		} else {
			b.counts[k] = had + n
		}
	} else if len(b.counts) < b.maxKeys {
		b.counts[k] = n
	} else {
		b.droppedExposures += n
	}
}

// firstExposure keeps the earliest first exposure per flag and context.
func (b *eventBuffer) firstExposure(e firstExposure) bool {
	k := exposureKey{e.Flag, e.Key}
	if had, ok := b.first[k]; ok {
		if e.At < had.At {
			b.first[k] = e
		}
		return true
	}
	if b.pending() >= b.maxEvents {
		b.droppedEvents++
		return false
	}
	b.first[k] = e
	return true
}

func (b *eventBuffer) conversion(c conversion) bool {
	if b.pending() >= b.maxEvents {
		b.droppedEvents++
		return false
	}
	b.conversions = append(b.conversions, c)
	return true
}

// merge puts back events that could not be sent, within the bounds.
func (b *eventBuffer) merge(r eventBatch, since int64) {
	for _, e := range r.Events {
		b.count(e.Flag, e.Variant, e.Count)
	}
	for _, e := range r.Exposures {
		b.firstExposure(e)
	}
	for _, c := range r.Conversions {
		b.conversion(c)
	}
	b.since = min(b.since, since)
}

// take empties the buffer and returns what it held and when its window began.
func (b *eventBuffer) take(now int64) (eventBatch, int64) {
	since := b.since
	var out eventBatch
	for k, n := range b.counts {
		out.Events = append(out.Events, countEvent{Flag: k.flag, Variant: k.variant, Count: n, At: since})
	}
	for _, e := range b.first {
		out.Exposures = append(out.Exposures, e)
	}
	out.Conversions = b.conversions
	b.counts = make(map[variantKey]int64, len(b.counts))
	b.first = make(map[exposureKey]firstExposure, len(b.first))
	b.conversions = nil
	b.since = now
	return out, since
}

// seenSet remembers which flag and context pairs were already reported,
// forgetting the oldest once it holds max. Forgetting one only means a
// context may be reported twice; the server keeps the first.
type seenSet struct {
	max  int
	set  map[exposureKey]struct{}
	ring []exposureKey
	next int
}

func newSeenSet(max int) *seenSet {
	return &seenSet{max: max, set: map[exposureKey]struct{}{}}
}

func (s *seenSet) has(k exposureKey) bool {
	_, ok := s.set[k]
	return ok
}

func (s *seenSet) add(k exposureKey) {
	if s.max <= 0 {
		return
	}
	if len(s.ring) < s.max {
		s.ring = append(s.ring, k)
	} else {
		delete(s.set, s.ring[s.next])
		s.ring[s.next] = k
		s.next = (s.next + 1) % s.max
	}
	s.set[k] = struct{}{}
}
