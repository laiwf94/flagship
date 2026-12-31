package flagship

import (
	"encoding/binary"
	"fmt"
)

// Large segment membership files, the same format as
// packages/core/src/bigsegment.ts: a 16-byte header ("FSBS", version 1,
// three zero bytes, the number of hashes n and a MurmurHash3 checksum of the
// rest seeded with n), then n big-endian 64-bit member hashes in strictly
// ascending order. A member hash is MurmurHash3 of the key's UTF-8 bytes,
// seeded with "bsg1" for the high 32 bits and "bsg2" for the low ones.

const (
	bigSegmentVersion     = 1
	bigSegmentHeaderBytes = 16
	bigSegmentMaxKeys     = 1000000
	bigSegmentKeyLength   = 256
	bigSegmentSeedHi      = 0x62736731
	bigSegmentSeedLo      = 0x62736732
)

// bigSegmentError is a membership file that failed its checks. Code is one
// of the TypeScript BigSegmentErrorCode values.
type bigSegmentError struct {
	Code    string
	Message string
}

func (e *bigSegmentError) Error() string { return "big segment: " + e.Message }

// bigSegment is a checked membership file; lookups read its bytes in place.
type bigSegment struct {
	data     []byte
	size     int
	checksum uint32
}

// parseBigSegment checks header, length, checksum and order, in that order,
// and reports the first problem found.
func parseBigSegment(data []byte) (*bigSegment, error) {
	fail := func(code, format string, args ...any) (*bigSegment, error) {
		return nil, &bigSegmentError{Code: code, Message: fmt.Sprintf(format, args...)}
	}
	if len(data) < bigSegmentHeaderBytes {
		return fail("TRUNCATED", "shorter than the header")
	}
	if string(data[:4]) != "FSBS" {
		return fail("BAD_MAGIC", "not a membership file")
	}
	if data[4] != bigSegmentVersion {
		return fail("UNSUPPORTED_VERSION", "version %d", data[4])
	}
	if data[5] != 0 || data[6] != 0 || data[7] != 0 {
		return fail("BAD_HEADER", "reserved bytes")
	}
	count := binary.BigEndian.Uint32(data[8:])
	if count > bigSegmentMaxKeys {
		return fail("TOO_MANY_KEYS", "%d hashes, more than %d", count, bigSegmentMaxKeys)
	}
	if uint64(len(data)) != bigSegmentHeaderBytes+uint64(count)*8 {
		return fail("LENGTH_MISMATCH", "%d bytes for %d hashes", len(data), count)
	}
	checksum := binary.BigEndian.Uint32(data[12:])
	if murmur3Bytes(count, data[bigSegmentHeaderBytes:]) != checksum {
		return fail("CHECKSUM_MISMATCH", "checksum does not match")
	}
	var prev uint64
	for i := 0; i < int(count); i++ {
		h := binary.BigEndian.Uint64(data[bigSegmentHeaderBytes+i*8:])
		if i > 0 && h <= prev {
			return fail("NOT_SORTED", "hash %d is not above the one before", i)
		}
		prev = h
	}
	return &bigSegment{data: data, size: int(count), checksum: checksum}, nil
}

// bigSegmentHash is a key's 64-bit member hash. Invalid UTF-8 is hashed as
// U+FFFD, as murmur3 does.
func bigSegmentHash(key string) uint64 {
	hi := murmur3(bigSegmentSeedHi, key)
	lo := murmur3(bigSegmentSeedLo, key)
	return uint64(hi)<<32 | uint64(lo)
}

// has reports whether key is a member. Empty keys and keys longer than 256
// UTF-16 units never are.
func (b *bigSegment) has(key string) bool {
	if key == "" || len(key) > bigSegmentKeyLength && utf16Len(key) > bigSegmentKeyLength {
		return false
	}
	return b.hasHash(bigSegmentHash(key))
}

func (b *bigSegment) hasHash(h uint64) bool {
	low, high := 0, b.size-1
	for low <= high {
		mid := int(uint(low+high) >> 1)
		v := binary.BigEndian.Uint64(b.data[bigSegmentHeaderBytes+mid*8:])
		switch {
		case v < h:
			low = mid + 1
		case v > h:
			high = mid - 1
		default:
			return true
		}
	}
	return false
}

// murmur3Bytes is murmur3 over raw bytes, with no UTF-8 replacement.
func murmur3Bytes(seed uint32, data []byte) uint32 {
	var m murmurState
	m.h = seed
	for _, c := range data {
		m.writeByte(c)
	}
	return m.sum()
}
