// Timestamps for the date operators. One hand-written parser, ported line for
// line to sdk/go/time.go, so every SDK reads the same strings as the same
// instant and rejects the same ones. Date.parse would not do: it accepts many
// formats beyond RFC 3339 and differs between engines.

/** Days from 1970-01-01 to the given proleptic Gregorian date (month 1 to 12). */
export function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146_097 + doe - 719_468;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/** The value of `count` ASCII digits at `at`, or -1 if any of them is not a digit. */
function digits(text: string, at: number, count: number): number {
  let n = 0;
  for (let i = at; i < at + count; i++) {
    const c = text.charCodeAt(i) - 48;
    if (!(c >= 0 && c <= 9)) return -1;
    n = n * 10 + c;
  }
  return n;
}

/**
 * Milliseconds since 1970-01-01T00:00:00Z for an RFC 3339 date-time such as
 * `2027-01-04T09:00:00Z` or `2027-01-04T10:00:00.250+01:00`, or undefined if
 * `text` is not one.
 *
 * The rules: four-digit year, two-digit month, day, hour, minute and second,
 * every field in range for its month and year; `T`, `t` or a space between
 * date and time; an optional fraction of 1 to 9 digits, cut to milliseconds;
 * then `Z`, `z` or an offset `+hh:mm` / `-hh:mm`. A leap second (`:60`) is
 * not accepted, nor anything before or after the timestamp.
 */
export function parseTimestamp(text: string): number | undefined {
  const n = text.length;
  if (n < 20) return undefined;
  const year = digits(text, 0, 4);
  const month = digits(text, 5, 2);
  const day = digits(text, 8, 2);
  const sep = text[10];
  const hour = digits(text, 11, 2);
  const minute = digits(text, 14, 2);
  const second = digits(text, 17, 2);
  if (
    year < 0 ||
    text[4] !== '-' ||
    text[7] !== '-' ||
    (sep !== 'T' && sep !== 't' && sep !== ' ') ||
    text[13] !== ':' ||
    text[16] !== ':' ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return undefined;
  }
  let i = 19;
  let millis = 0;
  if (text[i] === '.') {
    const start = ++i;
    while (i < n && i - start < 10 && digits(text, i, 1) >= 0) i++;
    const count = i - start;
    if (count < 1 || count > 9) return undefined;
    // The first three digits: ".5" is 500 ms and ".123456" is 123.
    const kept = Math.min(count, 3);
    millis = digits(text, start, kept) * (kept === 1 ? 100 : kept === 2 ? 10 : 1);
  }
  let offset: number;
  const zone = text[i];
  if ((zone === 'Z' || zone === 'z') && i + 1 === n) {
    offset = 0;
  } else if ((zone === '+' || zone === '-') && i + 6 === n && text[i + 3] === ':') {
    const oh = digits(text, i + 1, 2);
    const om = digits(text, i + 4, 2);
    if (oh < 0 || oh > 23 || om < 0 || om > 59) return undefined;
    offset = (zone === '-' ? -1 : 1) * (oh * 60 + om);
  } else {
    return undefined;
  }
  const minutes = daysFromCivil(year, month, day) * 1440 + hour * 60 + minute - offset;
  return (minutes * 60 + second) * 1000 + millis;
}

/**
 * An attribute value as an instant for the date operators: an RFC 3339
 * string, or a number of milliseconds since the epoch, compared as it is.
 * Anything else is undefined, which never matches.
 */
export function instantOf(value: string | number | boolean): number | undefined {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return parseTimestamp(value);
  return undefined;
}
