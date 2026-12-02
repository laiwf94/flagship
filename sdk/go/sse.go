package flagship

import (
	"bytes"
	"errors"
	"strings"
)

// sseMessage is one dispatched server-sent event.
type sseMessage struct {
	event string
	data  string
	id    string
	hasID bool
}

// errLineTooLong ends a stream whose line grows past the parser's limit.
var errLineTooLong = errors.New("stream line too long")

// sseParser is an incremental text/event-stream parser following the
// WHATWG HTML rules, like the TypeScript SDKs' parser: CR, LF or CRLF line
// endings, multi-line data, comments, a leading byte order mark, and an id
// ignored when it contains NUL. Lines are decoded as UTF-8 with invalid
// bytes replaced, as TextDecoder does. A line longer than maxLine bytes is
// an error rather than unbounded memory.
type sseParser struct {
	buf     []byte
	scanned int // bytes of buf already searched for a line end
	started bool
	data    []string
	hasData bool
	event   string
	id      string
	hasID   bool
	maxLine int
}

func newSSEParser(maxLine int) *sseParser {
	return &sseParser{maxLine: maxLine}
}

// feed takes the next chunk and appends the messages it completes to out.
func (p *sseParser) feed(chunk []byte, out []sseMessage) ([]sseMessage, error) {
	p.buf = append(p.buf, chunk...)
	if !p.started {
		if len(p.buf) < 3 && bytes.HasPrefix([]byte("\xEF\xBB\xBF"), p.buf) {
			return out, nil // could still be a byte order mark
		}
		p.started = true
		p.buf = bytes.TrimPrefix(p.buf, []byte("\xEF\xBB\xBF"))
	}
	start := 0
	for {
		i := bytes.IndexAny(p.buf[start+p.scanned:], "\r\n")
		if i < 0 {
			p.scanned = len(p.buf) - start
			break
		}
		end := start + p.scanned + i
		next := end + 1
		if p.buf[end] == '\r' {
			// A CR at the very end may be the first half of CRLF; wait for more.
			if next == len(p.buf) {
				p.scanned = end - start
				break
			}
			if p.buf[next] == '\n' {
				next++
			}
		}
		if m, ok := p.line(p.buf[start:end]); ok {
			out = append(out, m)
		}
		start = next
		p.scanned = 0
	}
	// Move the unfinished line to the front, keeping the array when it is small.
	rest := len(p.buf) - start
	if start > 0 {
		if cap(p.buf) > 1<<16 && rest < cap(p.buf)/4 {
			p.buf = append([]byte(nil), p.buf[start:]...)
		} else {
			p.buf = p.buf[:copy(p.buf, p.buf[start:])]
		}
	}
	if p.maxLine > 0 && rest > p.maxLine {
		return out, errLineTooLong
	}
	return out, nil
}

// end is called when the stream ends: a final CR still ends its line, and
// an unfinished event is dropped, as the spec says.
func (p *sseParser) end(out []sseMessage) []sseMessage {
	if len(p.buf) > 0 && p.buf[len(p.buf)-1] == '\r' {
		out, _ = p.feed([]byte{'\n'}, out)
	}
	return out
}

func (p *sseParser) line(raw []byte) (sseMessage, bool) {
	if len(raw) == 0 {
		if !p.hasData {
			p.event = ""
			return sseMessage{}, false
		}
		event := p.event
		if event == "" {
			event = "message"
		}
		m := sseMessage{event: event, data: strings.Join(p.data, "\n"), id: p.id, hasID: p.hasID}
		p.data = p.data[:0]
		p.hasData = false
		p.event = ""
		return m, true
	}
	if raw[0] == ':' {
		return sseMessage{}, false
	}
	field, value := raw, []byte(nil)
	if colon := bytes.IndexByte(raw, ':'); colon >= 0 {
		field, value = raw[:colon], raw[colon+1:]
		if len(value) > 0 && value[0] == ' ' {
			value = value[1:]
		}
	}
	switch string(field) {
	case "data":
		p.data = append(p.data, text(value))
		p.hasData = true
	case "event":
		p.event = text(value)
	case "id":
		if bytes.IndexByte(value, 0) < 0 {
			p.id = text(value)
			p.hasID = true
		}
	}
	return sseMessage{}, false
}

// text decodes b as UTF-8, replacing invalid bytes with U+FFFD.
func text(b []byte) string {
	return strings.ToValidUTF8(string(b), "�")
}
