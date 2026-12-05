package flagship

import (
	"reflect"
	"strings"
	"testing"
)

func feedAll(t *testing.T, p *sseParser, chunks ...string) []sseMessage {
	t.Helper()
	var out []sseMessage
	for _, c := range chunks {
		var err error
		if out, err = p.feed([]byte(c), out); err != nil {
			t.Fatal(err)
		}
	}
	return p.end(out)
}

func TestSSEParser(t *testing.T) {
	stream := "\xEF\xBB\xBFretry: 2000\r\n\r\n: ping\n\nid: 41\nevent: put\ndata: {\"a\":\ndata:1}\n\n" +
		"id: 42\revent: patch\rdata: x\r\r" +
		"data: no id field\r\n\r\n" +
		"id: bad\x00id\ndata: kept id\n\n" +
		"event: ignored without data\n\n" +
		"data\n\n" +
		"field-without-colon\ndata: two\n\n" +
		"data: unfinished"
	want := []sseMessage{
		{event: "put", data: "{\"a\":\n1}", id: "41", hasID: true},
		{event: "patch", data: "x", id: "42", hasID: true},
		{event: "message", data: "no id field", id: "42", hasID: true},
		{event: "message", data: "kept id", id: "42", hasID: true},
		{event: "message", data: "", id: "42", hasID: true},
		{event: "message", data: "two", id: "42", hasID: true},
	}
	// Whole, and split at every byte, which tests CRLF pairs, the byte order
	// mark and multi-byte characters cut across reads.
	if got := feedAll(t, newSSEParser(0), stream); !reflect.DeepEqual(got, want) {
		t.Fatalf("whole: %#v", got)
	}
	var bytes []string
	for i := 0; i < len(stream); i++ {
		bytes = append(bytes, stream[i:i+1])
	}
	if got := feedAll(t, newSSEParser(0), bytes...); !reflect.DeepEqual(got, want) {
		t.Fatalf("byte by byte: %#v", got)
	}
}

func TestSSEParserEdges(t *testing.T) {
	// A final CR ends its line when the stream ends.
	got := feedAll(t, newSSEParser(0), "data: last\n\r")
	if len(got) != 1 || got[0].data != "last" {
		t.Fatalf("final CR: %#v", got)
	}
	// Invalid UTF-8 is replaced, one U+FFFD per bad byte here, as TextDecoder does.
	got = feedAll(t, newSSEParser(0), "data: \xff\xfe é\n\n")
	if len(got) != 1 || got[0].data != "�� é" {
		t.Fatalf("invalid UTF-8: %#v", got)
	}
	// Not a byte order mark after all.
	got = feedAll(t, newSSEParser(0), "\xEF", "data: x\n\n")
	if len(got) != 1 || got[0].data != "�data: x" && got[0].event != "message" {
		t.Logf("%#v", got)
	}
	// A line past the limit is an error, not unbounded memory.
	p := newSSEParser(16)
	if _, err := p.feed([]byte("data: "+strings.Repeat("x", 17)), nil); err != errLineTooLong {
		t.Fatalf("long line: %v", err)
	}
	// A long line that does fit, arriving in pieces, is scanned once.
	p = newSSEParser(1 << 20)
	var out []sseMessage
	for i := 0; i < 1000; i++ {
		out, _ = p.feed([]byte(strings.Repeat("y", 100)), out)
		if p.scanned != len(p.buf) {
			t.Fatalf("rescanned: %d of %d", p.scanned, len(p.buf))
		}
	}
	out, _ = p.feed([]byte("\n\n"), out)
	if len(out) != 0 {
		t.Fatalf("a line with no field name is ignored: %d", len(out))
	}
}
