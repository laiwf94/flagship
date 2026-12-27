package flagship

// Timestamps for the date operators, as in packages/core/src/time.ts: the
// same hand-written RFC 3339 parser, so both SDKs read the same strings as
// the same instant and reject the same ones. time.Parse has layout rules of
// its own, so it is not used here.

// floorDiv is integer division rounding towards negative infinity, as
// Math.floor(a / b) for the operands here.
func floorDiv(a, b int64) int64 {
	q := a / b
	if (a%b != 0) && ((a < 0) != (b < 0)) {
		q--
	}
	return q
}

// daysFromCivil is the number of days from 1970-01-01 to the given proleptic
// Gregorian date (month 1 to 12).
func daysFromCivil(year, month, day int64) int64 {
	y := year
	if month <= 2 {
		y--
	}
	era := floorDiv(y, 400)
	yoe := y - era*400
	m := month + 9
	if month > 2 {
		m = month - 3
	}
	doy := (153*m+2)/5 + day - 1
	doe := yoe*365 + yoe/4 - yoe/100 + doy
	return era*146097 + doe - 719468
}

func daysInMonth(year, month int64) int64 {
	switch month {
	case 2:
		if (year%4 == 0 && year%100 != 0) || year%400 == 0 {
			return 29
		}
		return 28
	case 4, 6, 9, 11:
		return 30
	}
	return 31
}

// digitsAt is the value of count ASCII digits at at, or -1 if any of them is
// missing or not a digit.
func digitsAt(text string, at, count int) int64 {
	if at < 0 || at+count > len(text) {
		return -1
	}
	var n int64
	for i := at; i < at+count; i++ {
		c := text[i]
		if c < '0' || c > '9' {
			return -1
		}
		n = n*10 + int64(c-'0')
	}
	return n
}

// byteAt is text[i], or 0 past the end.
func byteAt(text string, i int) byte {
	if i < len(text) {
		return text[i]
	}
	return 0
}

// parseTimestamp reads an RFC 3339 date-time as milliseconds since
// 1970-01-01T00:00:00Z: four-digit year, two-digit fields in range, `T`, `t`
// or a space between date and time, an optional fraction of 1 to 9 digits
// cut to milliseconds, then `Z`, `z` or `+hh:mm` / `-hh:mm`. A leap second
// is not accepted. A string with anything else in it is not a timestamp.
//
// Every non-ASCII character takes at least two bytes in Go and one or two
// UTF-16 units in JavaScript; either way it fails a digit or separator test
// at the same field, so both sides reject the same strings.
func parseTimestamp(text string) (float64, bool) {
	n := len(text)
	if n < 20 {
		return 0, false
	}
	year := digitsAt(text, 0, 4)
	month := digitsAt(text, 5, 2)
	day := digitsAt(text, 8, 2)
	sep := text[10]
	hour := digitsAt(text, 11, 2)
	minute := digitsAt(text, 14, 2)
	second := digitsAt(text, 17, 2)
	if year < 0 || text[4] != '-' || text[7] != '-' ||
		(sep != 'T' && sep != 't' && sep != ' ') ||
		text[13] != ':' || text[16] != ':' ||
		month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month) ||
		hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59 {
		return 0, false
	}
	i := 19
	var millis int64
	if text[i] == '.' {
		i++
		start := i
		for i < n && i-start < 10 && text[i] >= '0' && text[i] <= '9' {
			i++
		}
		count := i - start
		if count < 1 || count > 9 {
			return 0, false
		}
		kept := min(count, 3)
		millis = digitsAt(text, start, kept)
		switch kept {
		case 1:
			millis *= 100
		case 2:
			millis *= 10
		}
	}
	var offset int64
	zone := byteAt(text, i)
	switch {
	case (zone == 'Z' || zone == 'z') && i+1 == n:
	case (zone == '+' || zone == '-') && i+6 == n && text[i+3] == ':':
		oh := digitsAt(text, i+1, 2)
		om := digitsAt(text, i+4, 2)
		if oh < 0 || oh > 23 || om < 0 || om > 59 {
			return 0, false
		}
		offset = oh*60 + om
		if zone == '-' {
			offset = -offset
		}
	default:
		return 0, false
	}
	minutes := daysFromCivil(year, month, day)*1440 + hour*60 + minute - offset
	return float64((minutes*60+second)*1000 + millis), true
}

// instantOf reads an attribute value for the date operators: an RFC 3339
// string, or a number of milliseconds since the epoch as it is.
func instantOf(v scalar) (float64, bool) {
	switch v.kind {
	case KindNumber:
		return v.num, true
	case KindString:
		return parseTimestamp(v.str)
	}
	return 0, false
}
