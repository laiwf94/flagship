package flagship

import (
	"encoding/binary"
	"errors"
	"fmt"
	"slices"
	"testing"
)

// buildBigSegment writes a membership file for keys, as BigSegmentBuilder in
// packages/core does. goSdk.test.ts checks the reader against files the
// TypeScript side builds; this one lets the tests here stand alone.
func buildBigSegment(keys []string) []byte {
	hashes := make([]uint64, 0, len(keys))
	for _, k := range keys {
		if k != "" {
			hashes = append(hashes, bigSegmentHash(k))
		}
	}
	slices.Sort(hashes)
	hashes = slices.Compact(hashes)
	out := make([]byte, bigSegmentHeaderBytes+8*len(hashes))
	copy(out, "FSBS")
	out[4] = bigSegmentVersion
	binary.BigEndian.PutUint32(out[8:], uint32(len(hashes)))
	for i, h := range hashes {
		binary.BigEndian.PutUint64(out[bigSegmentHeaderBytes+8*i:], h)
	}
	binary.BigEndian.PutUint32(out[12:], murmur3Bytes(uint32(len(hashes)), out[bigSegmentHeaderBytes:]))
	return out
}

func memberKeys(n int) []string {
	keys := make([]string, n)
	for i := range keys {
		keys[i] = fmt.Sprintf("user-%d", i)
	}
	return keys
}

func TestBigSegmentLookups(t *testing.T) {
	keys := memberKeys(10000)
	b, err := parseBigSegment(buildBigSegment(append(keys, "user-1", "")))
	if err != nil {
		t.Fatal(err)
	}
	if b.size != len(keys) {
		t.Fatalf("size %d, want %d", b.size, len(keys))
	}
	for _, k := range keys {
		if !b.has(k) {
			t.Fatalf("has(%q) = false", k)
		}
	}
	for i := len(keys); i < 2*len(keys); i++ {
		if k := fmt.Sprintf("user-%d", i); b.has(k) {
			t.Fatalf("has(%q) = true", k)
		}
	}
	if b.has("") {
		t.Fatal("the empty key is a member")
	}
	long := string(make([]byte, 257))
	if b.has(long) {
		t.Fatal("an over-long key is a member")
	}
	empty, err := parseBigSegment(buildBigSegment(nil))
	if err != nil || empty.has("user-1") {
		t.Fatalf("empty segment: %v", err)
	}
}

func TestBigSegmentDamage(t *testing.T) {
	good := buildBigSegment([]string{"a", "b", "c"})
	cases := map[string]func([]byte) []byte{
		"TRUNCATED":           func(b []byte) []byte { return b[:10] },
		"BAD_MAGIC":           func(b []byte) []byte { b[0] = 'X'; return b },
		"UNSUPPORTED_VERSION": func(b []byte) []byte { b[4] = 2; return b },
		"BAD_HEADER":          func(b []byte) []byte { b[5] = 1; return b },
		"TOO_MANY_KEYS":       func(b []byte) []byte { binary.BigEndian.PutUint32(b[8:], bigSegmentMaxKeys+1); return b },
		"LENGTH_MISMATCH":     func(b []byte) []byte { return b[:len(b)-1] },
		"CHECKSUM_MISMATCH":   func(b []byte) []byte { b[20] ^= 1; return b },
		"NOT_SORTED": func(b []byte) []byte {
			copy(b[24:32], b[16:24])
			binary.BigEndian.PutUint32(b[12:], murmur3Bytes(3, b[16:]))
			return b
		},
	}
	for code, damage := range cases {
		_, err := parseBigSegment(damage(slices.Clone(good)))
		var e *bigSegmentError
		if !errors.As(err, &e) || e.Code != code {
			t.Errorf("%s: got %v", code, err)
		}
	}
}

func TestBigSegmentLookupAllocations(t *testing.T) {
	if testing.CoverMode() != "" {
		t.Skip("coverage builds count their own allocations")
	}
	b, err := parseBigSegment(buildBigSegment(memberKeys(1000)))
	if err != nil {
		t.Fatal(err)
	}
	if n := testing.AllocsPerRun(1000, func() { b.has("user-500"); b.has("nobody") }); n != 0 {
		t.Fatalf("has allocates %v times", n)
	}
}

// BenchmarkBigSegmentHas looks keys up in a segment of a million members,
// half of them members.
func BenchmarkBigSegmentHas(b *testing.B) {
	seg, err := parseBigSegment(buildBigSegment(memberKeys(1000000)))
	if err != nil {
		b.Fatal(err)
	}
	probes := make([]string, 1024)
	for i := range probes {
		probes[i] = fmt.Sprintf("user-%d", i*1953)
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		seg.has(probes[i&1023])
	}
}
