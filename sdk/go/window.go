package flagship

import "math"

// Recurring windows for the inWindow operator, as in
// packages/core/src/window.ts: "mon-fri 09:00-17:00" read in the time zone
// the clause carries. A zone's rule is a POSIX TZ string (RFC 8536 section
// 3.3), optionally followed by ";" and offset changes "t=o,t=o,...,t", so
// evaluation needs no time zone database.

// maxInstantMillis is the largest |milliseconds| a JavaScript Date holds;
// instants beyond it never match.
const maxInstantMillis = 8.64e15

// transitionDate is a POSIX rule date: 'J' (Julian day, no 29 February),
// 'N' (zero-based day counting 29 February) or 'M' (month.week.weekday).
type transitionDate struct {
	kind                 byte
	day                  int64
	month, week, weekday int64
}

type transition struct {
	date transitionDate
	time int64 // local time of day in seconds, -167 to 167 hours
}

type dstRule struct {
	offset     int64
	start, end transition
}

// zoneRule is a parsed zone rule. Offsets are seconds east of UTC.
type zoneRule struct {
	std     int64
	dst     *dstRule
	at      []int64 // instants where the offset changes; the last one ends the list
	offsets []int64 // offsets[i] applies from at[i] until at[i+1]
}

// window is a parsed window: weekdays as a bit mask (bit 0 Sunday) and
// minutes of the day.
type window struct {
	days       int
	start, end int64
}

type ruleReader struct {
	text string
	i    int
}

func (r *ruleReader) peek() byte { return byteAt(r.text, r.i) }

func (r *ruleReader) eat(c byte) bool {
	if r.i < len(r.text) && r.text[r.i] == c {
		r.i++
		return true
	}
	return false
}

// number reads an unsigned number of 1 to max digits, or returns -1.
func (r *ruleReader) number(max int) int64 {
	var n int64
	count := 0
	for count < max && r.i < len(r.text) && r.text[r.i] >= '0' && r.text[r.i] <= '9' {
		n = n*10 + int64(r.text[r.i]-'0')
		r.i++
		count++
	}
	if count == 0 {
		return -1
	}
	return n
}

func isLetter(c byte) bool { return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') }

// name reads a zone abbreviation: three or more letters, or <...> with
// letters, digits, + and -.
func (r *ruleReader) name() bool {
	start := r.i
	if r.eat('<') {
		for c := r.peek(); isLetter(c) || (c >= '0' && c <= '9') || c == '+' || c == '-'; c = r.peek() {
			r.i++
		}
		length := r.i - start - 1
		return r.eat('>') && length >= 3
	}
	for isLetter(r.peek()) {
		r.i++
	}
	return r.i-start >= 3
}

// duration reads [+-]h[:mm[:ss]] in seconds with h up to maxHours.
func (r *ruleReader) duration(maxHours int64) (int64, bool) {
	var sign int64 = 1
	if r.eat('-') {
		sign = -1
	} else {
		r.eat('+')
	}
	digits := 2
	if maxHours > 99 {
		digits = 3
	}
	h := r.number(digits)
	if h < 0 || h > maxHours {
		return 0, false
	}
	seconds := h * 3600
	for _, unit := range []int64{60, 1} {
		if !r.eat(':') {
			break
		}
		start := r.i
		n := r.number(2)
		if n < 0 || n > 59 || r.i-start != 2 {
			return 0, false
		}
		seconds += n * unit
	}
	return sign * seconds, true
}

func (r *ruleReader) transition() (transition, bool) {
	var d transitionDate
	switch {
	case r.eat('J'):
		d = transitionDate{kind: 'J', day: r.number(3)}
		if d.day < 1 || d.day > 365 {
			return transition{}, false
		}
	case r.eat('M'):
		d = transitionDate{kind: 'M', month: r.number(2), week: -1, weekday: -1}
		if r.eat('.') {
			d.week = r.number(1)
		}
		if r.eat('.') {
			d.weekday = r.number(1)
		}
		if d.month < 1 || d.month > 12 || d.week < 1 || d.week > 5 || d.weekday < 0 || d.weekday > 6 {
			return transition{}, false
		}
	default:
		d = transitionDate{kind: 'N', day: r.number(3)}
		if d.day < 0 || d.day > 365 {
			return transition{}, false
		}
	}
	t := transition{date: d, time: 7200}
	if r.eat('/') {
		var ok bool
		if t.time, ok = r.duration(167); !ok {
			return transition{}, false
		}
	}
	return t, true
}

// integer reads a signed integer of at most 12 digits with no leading zero.
func (r *ruleReader) integer() (int64, bool) {
	negative := r.eat('-')
	start := r.i
	n := r.number(12)
	if n < 0 || (byteAt(r.text, start) == '0' && (r.i-start > 1 || negative)) {
		return 0, false
	}
	if negative {
		return -n, true
	}
	return n, true
}

// parseZoneRule reads a zone rule: a POSIX TZ string, with a daylight saving
// rule if it has daylight time, then optionally ";" and changes
// "t=o,t=o,...,t": from each instant t (seconds, ascending) the offset is o
// seconds east of UTC, until the final t; outside them the POSIX part applies.
func parseZoneRule(text string) (*zoneRule, bool) {
	r := &ruleReader{text: text}
	if !r.name() {
		return nil, false
	}
	std, ok := r.duration(24)
	if !ok {
		return nil, false
	}
	zone := &zoneRule{std: -std}
	if r.peek() != ';' && r.i < len(text) {
		if !r.name() {
			return nil, false
		}
		offset := zone.std + 3600
		if r.peek() != ',' {
			d, ok := r.duration(24)
			if !ok {
				return nil, false
			}
			offset = -d
		}
		if !r.eat(',') {
			return nil, false
		}
		start, ok := r.transition()
		if !ok || !r.eat(',') {
			return nil, false
		}
		end, ok := r.transition()
		if !ok {
			return nil, false
		}
		zone.dst = &dstRule{offset: offset, start: start, end: end}
	}
	if r.eat(';') {
		for {
			t, ok := r.integer()
			if !ok || (len(zone.at) > 0 && t <= zone.at[len(zone.at)-1]) {
				return nil, false
			}
			zone.at = append(zone.at, t)
			if !r.eat('=') {
				break
			}
			o, ok := r.integer()
			if !ok || o <= -86400 || o >= 86400 || !r.eat(',') {
				return nil, false
			}
			zone.offsets = append(zone.offsets, o)
		}
		if len(zone.offsets) == 0 {
			return nil, false
		}
	}
	if r.i != len(text) {
		return nil, false
	}
	return zone, true
}

func isLeapYear(year int64) bool {
	return (year%4 == 0 && year%100 != 0) || year%400 == 0
}

// yearOfDays is the proleptic Gregorian year of a day counted from 1970-01-01.
func yearOfDays(days int64) int64 {
	z := days + 719468
	era := floorDiv(z, 146097)
	doe := z - era*146097
	yoe := (doe - doe/1460 + doe/36524 - doe/146096) / 365
	doy := doe - (365*yoe + yoe/4 - yoe/100)
	mp := (5*doy + 2) / 153
	year := yoe + era*400
	if mp >= 10 {
		year++
	}
	return year
}

func weekdayOf(days int64) int64 {
	return ((days+4)%7 + 7) % 7
}

// transitionDay is the day (from 1970-01-01) a transition date falls on in year.
func transitionDay(d transitionDate, year int64) int64 {
	jan1 := daysFromCivil(year, 1, 1)
	switch d.kind {
	case 'J':
		day := jan1 + d.day - 1
		if d.day >= 60 && isLeapYear(year) {
			day++
		}
		return day
	case 'N':
		return jan1 + d.day
	}
	first := daysFromCivil(year, d.month, 1)
	day := first + (d.weekday-weekdayOf(first)+7)%7 + (d.week-1)*7
	var next int64
	if d.month == 12 {
		next = daysFromCivil(year+1, 1, 1)
	} else {
		next = daysFromCivil(year, d.month+1, 1)
	}
	for day >= next {
		day -= 7
	}
	return day
}

// posixOffset is the offset the POSIX part gives at seconds since the epoch:
// that of the latest transition at or before it; a start wins a tie with an
// end, as in a zone on daylight time all year.
func (z *zoneRule) posixOffset(seconds int64) int64 {
	dst := z.dst
	if dst == nil {
		return z.std
	}
	year := yearOfDays(floorDiv(seconds, 86400))
	var latest int64 = math.MinInt64
	offset := z.std
	for y := year - 2; y <= year+1; y++ {
		end := transitionDay(dst.end.date, y)*86400 + dst.end.time - dst.offset
		start := transitionDay(dst.start.date, y)*86400 + dst.start.time - z.std
		if end <= seconds && end > latest {
			latest = end
			offset = z.std
		}
		if start <= seconds && start >= latest {
			latest = start
			offset = dst.offset
		}
	}
	return offset
}

// offset is the zone's offset in seconds east of UTC at seconds since the epoch.
func (z *zoneRule) offset(seconds int64) int64 {
	if len(z.at) > 0 && seconds >= z.at[0] && seconds < z.at[len(z.at)-1] {
		lo, hi := 0, len(z.offsets)-1
		for lo < hi {
			mid := (lo + hi + 1) >> 1
			if z.at[mid] <= seconds {
				lo = mid
			} else {
				hi = mid - 1
			}
		}
		return z.offsets[lo]
	}
	return z.posixOffset(seconds)
}

var weekdayNames = [...]string{"sun", "mon", "tue", "wed", "thu", "fri", "sat"}

func weekdayIndex(s string) int {
	for i, n := range weekdayNames {
		if n == s {
			return i
		}
	}
	return -1
}

// clockMinutes reads "hh:mm" (00:00 to 24:00) as minutes, or returns -1.
func clockMinutes(text string) int64 {
	if len(text) != 5 || text[2] != ':' {
		return -1
	}
	h := digitsAt(text, 0, 2)
	m := digitsAt(text, 3, 2)
	if h < 0 || m < 0 || h > 24 || m > 59 || (h == 24 && m > 0) {
		return -1
	}
	return h*60 + m
}

// parseWindow reads a window such as "mon-fri 09:00-17:00" or
// "fri,sat 22:00-02:00": lower-case weekdays and ranges (which may wrap), a
// space, then start and end in local time. One that ends before it starts
// runs past midnight; 24:00 is only an end, and start and end differ.
func parseWindow(text string) (window, bool) {
	space := -1
	for i := 0; i < len(text); i++ {
		if text[i] == ' ' {
			space = i
			break
		}
	}
	if space < 0 || len(text)-space != 12 || text[space+6] != '-' {
		return window{}, false
	}
	days := 0
	list := text[:space]
	for {
		item := list
		comma := -1
		for i := 0; i < len(list); i++ {
			if list[i] == ',' {
				comma = i
				break
			}
		}
		if comma >= 0 {
			item = list[:comma]
		}
		from, to := -1, -1
		dash := -1
		for i := 0; i < len(item); i++ {
			if item[i] == '-' {
				dash = i
				break
			}
		}
		if dash < 0 {
			from = weekdayIndex(item)
			to = from
		} else {
			from = weekdayIndex(item[:dash])
			to = weekdayIndex(item[dash+1:])
		}
		if from < 0 || to < 0 {
			return window{}, false
		}
		for d := from; ; d = (d + 1) % 7 {
			days |= 1 << d
			if d == to {
				break
			}
		}
		if comma < 0 {
			break
		}
		list = list[comma+1:]
	}
	start := clockMinutes(text[space+1 : space+6])
	end := clockMinutes(text[space+7:])
	if start < 0 || start == 1440 || end < 0 || start == end {
		return window{}, false
	}
	return window{days: days, start: start, end: end}, true
}

// contains is whether the instant (milliseconds since the epoch) falls in
// the window in the zone, reading the zone's wall clock at that instant.
func (w window) contains(zone *zoneRule, millis float64) bool {
	if !(math.Abs(millis) <= maxInstantMillis) {
		return false
	}
	seconds := int64(math.Floor(millis / 1000))
	local := seconds + zone.offset(seconds)
	day := floorDiv(local, 86400)
	weekday := weekdayOf(day)
	minute := (local - day*86400) / 60
	today := (w.days >> weekday) & 1
	if w.start < w.end {
		return today == 1 && minute >= w.start && minute < w.end
	}
	yesterday := (w.days >> ((weekday + 6) % 7)) & 1
	return (today == 1 && minute >= w.start) || (yesterday == 1 && minute < w.end)
}
