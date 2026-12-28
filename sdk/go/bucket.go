package flagship

import (
	"math"
	"math/bits"
	"unicode/utf8"
)

// murmur3 is MurmurHash3, x86 32-bit variant, over the UTF-8 bytes of the
// concatenation of parts, the same function as murmur3 in
// packages/core/src/hash.ts. Hashing the parts in place means bucketing
// never builds the "salt:value" string. Invalid UTF-8 is hashed as U+FFFD,
// matching the TypeScript side, where a lone surrogate encodes as U+FFFD.
func murmur3(seed uint32, parts ...string) uint32 {
	var m murmurState
	m.h = seed
	for _, p := range parts {
		m.writeString(p)
	}
	return m.sum()
}

type murmurState struct {
	h      uint32
	tail   uint32
	nTail  uint
	length uint32
}

const (
	murmurC1 = 0xcc9e2d51
	murmurC2 = 0x1b873593
)

func (m *murmurState) writeByte(b byte) {
	m.tail |= uint32(b) << (8 * m.nTail)
	m.nTail++
	m.length++
	if m.nTail == 4 {
		k := m.tail * murmurC1
		k = bits.RotateLeft32(k, 15)
		k *= murmurC2
		m.h ^= k
		m.h = bits.RotateLeft32(m.h, 13)
		m.h = m.h*5 + 0xe6546b64
		m.tail = 0
		m.nTail = 0
	}
}

func (m *murmurState) writeString(s string) {
	for i := 0; i < len(s); {
		c := s[i]
		if c < utf8.RuneSelf {
			m.writeByte(c)
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError && size == 1 {
			// "�" in UTF-8.
			m.writeByte(0xef)
			m.writeByte(0xbf)
			m.writeByte(0xbd)
		} else {
			for j := 0; j < size; j++ {
				m.writeByte(s[i+j])
			}
		}
		i += size
	}
}

func (m *murmurState) sum() uint32 {
	h := m.h
	if m.nTail > 0 {
		k := m.tail * murmurC1
		k = bits.RotateLeft32(k, 15)
		k *= murmurC2
		h ^= k
	}
	h ^= m.length
	h ^= h >> 16
	h *= 0x85ebca6b
	h ^= h >> 13
	h *= 0xc2b2ae35
	h ^= h >> 16
	return h
}

// bucketOf places value in [0, RolloutTotal) under a flag's salt: the
// MurmurHash3 of "salt:value" modulo RolloutTotal.
func bucketOf(salt, value string) int {
	return int(murmur3(0, salt, ":", value) % RolloutTotal)
}

// bucketValue is the string a context is bucketed by: the key of the
// rollout's context kind, or its bucketBy attribute when that is a non-empty
// string or a finite number (written as JavaScript writes it). It returns
// false when the context holds no context of that kind.
func bucketValue(ec *evalContext, kind, bucketBy string) (string, bool) {
	attrs, key, ok := ec.of(kind)
	if !ok {
		return "", false
	}
	if bucketBy == "" || bucketBy == "key" {
		return key, true
	}
	v, ok := attrs[bucketBy]
	if !ok {
		return key, true
	}
	if s, ok := v.(string); ok {
		if s != "" {
			return s, true
		}
		return key, true
	}
	if n, ok := toNumber(v); ok && !math.IsInf(n, 0) && !math.IsNaN(n) {
		return jsNumberString(n), true
	}
	return key, true
}

// missingKindBucket is the bucket of a context without the rollout's kind:
// the last, so it gets the last variant until the rollout reaches 100%.
const missingKindBucket = RolloutTotal - 1

func bucketFor(salt string, ec *evalContext, r *Rollout) int {
	v, ok := bucketValue(ec, r.ContextKind, r.BucketBy)
	if !ok {
		return missingKindBucket
	}
	return bucketOf(salt, v)
}

// pickVariant walks the cumulative weights in declared order, so raising the
// first variant's weight only adds contexts to it.
func pickVariant(r *Rollout, bucket int) string {
	upper := 0
	for _, wv := range r.Variants {
		upper += wv.Weight
		if bucket < upper {
			return wv.Variant
		}
	}
	if len(r.Variants) == 0 {
		return ""
	}
	return r.Variants[len(r.Variants)-1].Variant
}
