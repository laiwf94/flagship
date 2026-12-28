// Recurring windows for the inWindow operator: "mon-fri 09:00-17:00" in a
// time zone. Ported line for line to sdk/go/window.go.
//
// A window clause carries its zone's rules with it, so evaluation needs no
// time zone database: the zone's `rule` is a POSIX TZ string as RFC 8536
// section 3.3 describes it (the footer of a TZif file, for example
// "CET-1CEST,M3.5.0,M10.5.0/3"), optionally followed by ";" and the offset
// changes since 2020 that the POSIX rule does not describe, such as the
// Ramadan changes in Morocco. The server's generated table (zones.ts) gives
// both for every IANA zone; the edge SDK, which bundles evaluation, never
// sees the table.

import { daysFromCivil } from './time.js';

/** The largest |milliseconds| a Date can hold; instants beyond it never match. */
const MAX_INSTANT_MS = 8.64e15;

/** A transition date: Julian day without (J) or with leap days, or month.week.weekday. */
type TransitionDate =
  | { kind: 'J'; day: number }
  | { kind: 'N'; day: number }
  | { kind: 'M'; month: number; week: number; weekday: number };

interface Transition {
  date: TransitionDate;
  /** Local time of day in seconds, -167 to 167 hours. */
  time: number;
}

/** A parsed zone rule. Offsets are seconds east of UTC. */
export interface ZoneRule {
  std: number;
  dst?: { offset: number; start: Transition; end: Transition };
  /** Instants (seconds) where the offset changes, ascending; the last one ends the list. */
  at: number[];
  /** offsets[i] applies from at[i] until at[i + 1]. */
  offsets: number[];
}

/** A parsed window: weekdays as a bit mask (bit 0 Sunday) and minutes of the day. */
export interface Window {
  days: number;
  start: number;
  end: number;
}

/** Reads a POSIX TZ string, or a changes list, left to right. */
class Reader {
  i = 0;
  constructor(readonly text: string) {}

  peek(): string {
    return this.text[this.i] ?? '';
  }

  eat(c: string): boolean {
    if (this.peek() !== c) return false;
    this.i++;
    return true;
  }

  /** An unsigned number of 1 to `max` digits, or -1. */
  number(max: number): number {
    let n = 0;
    let count = 0;
    while (count < max) {
      const d = this.text.charCodeAt(this.i) - 48;
      if (!(d >= 0 && d <= 9)) break;
      n = n * 10 + d;
      this.i++;
      count++;
    }
    return count === 0 ? -1 : n;
  }

  /** A zone abbreviation: three or more letters, or <...> with letters, digits, + and -. */
  name(): boolean {
    const start = this.i;
    if (this.eat('<')) {
      while (/[A-Za-z0-9+-]/.test(this.peek())) this.i++;
      const length = this.i - start - 1;
      return this.eat('>') && length >= 3;
    }
    while (/[A-Za-z]/.test(this.peek())) this.i++;
    return this.i - start >= 3;
  }

  /** [+-]h[:mm[:ss]] in seconds with h up to `maxHours`, or undefined. */
  duration(maxHours: number): number | undefined {
    const sign = this.eat('-') ? -1 : 1;
    if (sign === 1) this.eat('+');
    const h = this.number(maxHours > 99 ? 3 : 2);
    if (h < 0 || h > maxHours) return undefined;
    let seconds = h * 3600;
    for (const unit of [60, 1]) {
      if (!this.eat(':')) break;
      const start = this.i;
      const n = this.number(2);
      if (n < 0 || n > 59 || this.i - start !== 2) return undefined;
      seconds += n * unit;
    }
    return sign * seconds;
  }

  transition(): Transition | undefined {
    let date: TransitionDate;
    if (this.eat('J')) {
      const day = this.number(3);
      if (day < 1 || day > 365) return undefined;
      date = { kind: 'J', day };
    } else if (this.eat('M')) {
      const month = this.number(2);
      const week = this.eat('.') ? this.number(1) : -1;
      const weekday = this.eat('.') ? this.number(1) : -1;
      if (month < 1 || month > 12 || week < 1 || week > 5 || weekday < 0 || weekday > 6) {
        return undefined;
      }
      date = { kind: 'M', month, week, weekday };
    } else {
      const day = this.number(3);
      if (day < 0 || day > 365) return undefined;
      date = { kind: 'N', day };
    }
    let time: number | undefined = 7200;
    if (this.eat('/')) time = this.duration(167);
    return time === undefined ? undefined : { date, time };
  }

  /** A signed integer of at most 12 digits with no leading zero, or undefined. */
  integer(): number | undefined {
    const negative = this.eat('-');
    const start = this.i;
    const n = this.number(12);
    if (n < 0 || (this.text[start] === '0' && (this.i - start > 1 || negative))) return undefined;
    return negative ? -n : n;
  }
}

/**
 * Parses a zone rule: a POSIX TZ string with a rule for daylight saving time
 * if it has one, then optionally ";" and changes `t=o,t=o,...,t`: from each
 * instant t (seconds since the epoch, ascending) the offset is o seconds east
 * of UTC, until the final t; before the first and from the last, the POSIX
 * part applies. Undefined if `text` is not one.
 */
export function parseZoneRule(text: string): ZoneRule | undefined {
  const r = new Reader(text);
  if (!r.name()) return undefined;
  const std = r.duration(24);
  if (std === undefined) return undefined;
  // 0 - x, so that an offset of 0 is never -0.
  const zone: ZoneRule = { std: 0 - std, at: [], offsets: [] };
  if (r.peek() !== ';' && r.i < text.length) {
    if (!r.name()) return undefined;
    let offset = zone.std + 3600;
    if (r.peek() !== ',') {
      const d = r.duration(24);
      if (d === undefined) return undefined;
      offset = 0 - d;
    }
    if (!r.eat(',')) return undefined;
    const start = r.transition();
    if (start === undefined || !r.eat(',')) return undefined;
    const end = r.transition();
    if (end === undefined) return undefined;
    zone.dst = { offset, start, end };
  }
  if (r.eat(';')) {
    for (;;) {
      const t = r.integer();
      if (t === undefined || (zone.at.length > 0 && t <= (zone.at.at(-1) ?? 0))) return undefined;
      zone.at.push(t);
      if (!r.eat('=')) break;
      const o = r.integer();
      if (o === undefined || o <= -86_400 || o >= 86_400 || !r.eat(',')) return undefined;
      zone.offsets.push(o);
    }
    if (zone.offsets.length === 0) return undefined;
  }
  return r.i === text.length ? zone : undefined;
}

function isLeap(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** The proleptic Gregorian year of a day counted from 1970-01-01. */
export function yearOfDays(days: number): number {
  const z = days + 719_468;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
  );
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  // Months from March: January and February belong to the next year.
  return yoe + era * 400 + (mp >= 10 ? 1 : 0);
}

/** The day (from 1970-01-01) a transition date falls on in `year`. */
function transitionDay(date: TransitionDate, year: number): number {
  const jan1 = daysFromCivil(year, 1, 1);
  if (date.kind === 'J') return jan1 + date.day - 1 + (date.day >= 60 && isLeap(year) ? 1 : 0);
  if (date.kind === 'N') return jan1 + date.day;
  const first = daysFromCivil(year, date.month, 1);
  const weekday = (((first + 4) % 7) + 7) % 7;
  let day = first + ((date.weekday - weekday + 7) % 7) + (date.week - 1) * 7;
  const next =
    date.month === 12 ? daysFromCivil(year + 1, 1, 1) : daysFromCivil(year, date.month + 1, 1);
  while (day >= next) day -= 7;
  return day;
}

/** The offset (seconds east of UTC) the POSIX part gives at `seconds` since the epoch. */
function posixOffset(zone: ZoneRule, seconds: number): number {
  const dst = zone.dst;
  if (dst === undefined) return zone.std;
  const year = yearOfDays(Math.floor(seconds / 86_400));
  // The latest transition at or before the instant, looking back far enough
  // for any rule. When a start and an end fall on the same instant, as in a
  // zone on daylight time all year, the start wins.
  let latest = -Infinity;
  let offset = zone.std;
  for (let y = year - 2; y <= year + 1; y++) {
    const end = transitionDay(dst.end.date, y) * 86_400 + dst.end.time - dst.offset;
    const start = transitionDay(dst.start.date, y) * 86_400 + dst.start.time - zone.std;
    if (end <= seconds && end > latest) {
      latest = end;
      offset = zone.std;
    }
    if (start <= seconds && start >= latest) {
      latest = start;
      offset = dst.offset;
    }
  }
  return offset;
}

/** The zone's offset in seconds east of UTC at `seconds` since the epoch. */
export function zoneOffset(zone: ZoneRule, seconds: number): number {
  const { at, offsets } = zone;
  if (at.length > 0 && seconds >= (at[0] ?? 0) && seconds < (at.at(-1) ?? 0)) {
    let lo = 0;
    let hi = offsets.length - 1;
    // The last change at or before the instant.
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((at[mid] ?? 0) <= seconds) lo = mid;
      else hi = mid - 1;
    }
    return offsets[lo] ?? 0;
  }
  return posixOffset(zone, seconds);
}

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** Minutes for "hh:mm" (00:00 to 24:00), or -1. */
function clock(text: string): number {
  if (!/^\d\d:\d\d$/.test(text)) return -1;
  const h = Number(text.slice(0, 2));
  const m = Number(text.slice(3));
  if (h > 24 || m > 59 || (h === 24 && m > 0)) return -1;
  return h * 60 + m;
}

/**
 * Parses a window such as "mon-fri 09:00-17:00" or "fri,sat 22:00-02:00":
 * weekdays (sun to sat, lower case; a range may wrap, as in "fri-mon"), a
 * space, then start and end in local time. A window that ends before it
 * starts runs past midnight into the next day. 24:00 is only an end, and
 * start and end differ. Undefined if `text` is not one.
 */
export function parseWindow(text: string): Window | undefined {
  const space = text.indexOf(' ');
  if (space < 0 || text.length - space !== 12 || text[space + 6] !== '-') return undefined;
  let days = 0;
  for (const item of text.slice(0, space).split(',')) {
    const dash = item.indexOf('-');
    const from = DAYS.indexOf(dash < 0 ? item : item.slice(0, dash));
    const to = dash < 0 ? from : DAYS.indexOf(item.slice(dash + 1));
    if (from < 0 || to < 0) return undefined;
    for (let d = from; ; d = (d + 1) % 7) {
      days |= 1 << d;
      if (d === to) break;
    }
  }
  const start = clock(text.slice(space + 1, space + 6));
  const end = clock(text.slice(space + 7));
  if (start < 0 || start === 1440 || end < 0 || start === end) return undefined;
  return { days, start, end };
}

/**
 * Whether the instant (milliseconds since the epoch) falls in the window in
 * the zone. Local time is the zone's wall clock at that instant, so in the
 * hour clocks go back it is read twice and in the hour they skip it never is.
 */
export function inWindow(window: Window, zone: ZoneRule, millis: number): boolean {
  if (!(Math.abs(millis) <= MAX_INSTANT_MS)) return false;
  const seconds = Math.floor(millis / 1000);
  const local = seconds + zoneOffset(zone, seconds);
  const day = Math.floor(local / 86_400);
  const weekday = (((day + 4) % 7) + 7) % 7;
  const minute = Math.floor((local - day * 86_400) / 60);
  const today = (window.days >> weekday) & 1;
  if (window.start < window.end)
    return today === 1 && minute >= window.start && minute < window.end;
  const yesterday = (window.days >> ((weekday + 6) % 7)) & 1;
  return (today === 1 && minute >= window.start) || (yesterday === 1 && minute < window.end);
}
