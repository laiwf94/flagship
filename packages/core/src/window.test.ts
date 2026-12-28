import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { inWindow, parseWindow, parseZoneRule, yearOfDays, zoneOffset } from './window.js';
import { daysFromCivil } from './time.js';
import { zoneRule } from './zones.js';

const at = (iso: string) => Date.parse(iso) / 1000;
const zone = (rule: string) => {
  const z = parseZoneRule(rule);
  if (z === undefined) throw new Error(`cannot read ${rule}`);
  return z;
};

describe('parseZoneRule', () => {
  it('reads POSIX TZ strings as RFC 8536 writes them', () => {
    expect(parseZoneRule('UTC0')).toEqual({ std: 0, at: [], offsets: [] });
    expect(parseZoneRule('IST-5:30')).toEqual({ std: 19_800, at: [], offsets: [] });
    expect(parseZoneRule('<-03>3')).toEqual({ std: -10_800, at: [], offsets: [] });
    expect(parseZoneRule('<+0545>-5:45')?.std).toBe(20_700);
    expect(parseZoneRule('XXX+1:02:03')?.std).toBe(-3723);
    expect(parseZoneRule('CET-1CEST,M3.5.0,M10.5.0/3')).toEqual({
      std: 3600,
      dst: {
        offset: 7200,
        start: { date: { kind: 'M', month: 3, week: 5, weekday: 0 }, time: 7200 },
        end: { date: { kind: 'M', month: 10, week: 5, weekday: 0 }, time: 10_800 },
      },
      at: [],
      offsets: [],
    });
    expect(parseZoneRule('<+1245>-12:45<+1345>,M9.5.0/2:45,M4.1.0/3:45')?.dst?.start.time).toBe(
      9900,
    );
    expect(parseZoneRule('<-02>2<-01>,M3.5.0/-1,M10.5.0/0')?.dst?.start.time).toBe(-3600);
    expect(parseZoneRule('IST-2IDT,M3.4.4/26,M10.5.0')?.dst?.start.time).toBe(93_600);
    expect(parseZoneRule('AAA3BBB2,J60/+1,300/167:59:59')?.dst).toEqual({
      offset: -7200,
      start: { date: { kind: 'J', day: 60 }, time: 3600 },
      end: { date: { kind: 'N', day: 300 }, time: 604_799 },
    });
  });

  it('reads offset changes after a ";"', () => {
    expect(parseZoneRule('<+00>0;100=3600,200=0,300')).toEqual({
      std: 0,
      at: [100, 200, 300],
      offsets: [3600, 0],
    });
    expect(parseZoneRule('UTC0;-5=-86399,0')).toEqual({ std: 0, at: [-5, 0], offsets: [-86_399] });
  });

  it.each([
    '',
    'UTC',
    'UT0',
    '<UT>0',
    '<UTC0',
    'UTC25',
    'UTC1:60',
    'UTC1:5',
    'UTC123',
    'CET-1CEST',
    'CET-1CEST,M3.5.0',
    'CET-1CEST,M3.5.0,',
    'CET-1CEST,M13.5.0,M10.5.0',
    'CET-1CEST,M3.6.0,M10.5.0',
    'CET-1CEST,M3.0.0,M10.5.0',
    'CET-1CEST,M3.5.7,M10.5.0',
    'CET-1CEST,M3.5,M10.5.0',
    'CET-1CEST,J0,J365',
    'CET-1CEST,J1,J366',
    'CET-1CEST,1,366',
    'CET-1CEST,M3.5.0/168,M10.5.0',
    'CET-1CEST25,M3.5.0,M10.5.0',
    'CET-1CEST,M3.5.0,M10.5.0x',
    'CET-1 ',
    'UTC0;',
    'UTC0;100',
    'UTC0;100=0',
    'UTC0;100=0,',
    'UTC0;100=0,100',
    'UTC0;100=0,50',
    'UTC0;100=86400,200',
    'UTC0;100=-86400,200',
    'UTC0;0100=0,200',
    'UTC0;100=01,200',
    'UTC0;1000000000000=0,1000000000001',
    'UTC0;100=0;200',
    'UTC0;-0=0,1',
    'UTC0;-1=-0,1',
  ])('rejects %j', (text) => {
    expect(parseZoneRule(text)).toBeUndefined();
  });
});

describe('zoneOffset', () => {
  it('follows daylight saving time in both hemispheres', () => {
    const berlin = zone('CET-1CEST,M3.5.0,M10.5.0/3');
    expect(zoneOffset(berlin, at('2027-03-28T00:59:59Z'))).toBe(3600);
    expect(zoneOffset(berlin, at('2027-03-28T01:00:00Z'))).toBe(7200);
    expect(zoneOffset(berlin, at('2027-10-31T00:59:59Z'))).toBe(7200);
    expect(zoneOffset(berlin, at('2027-10-31T01:00:00Z'))).toBe(3600);
    const sydney = zone('AEST-10AEDT,M10.1.0,M4.1.0/3');
    expect(zoneOffset(sydney, at('2027-01-01T00:00:00Z'))).toBe(39_600);
    expect(zoneOffset(sydney, at('2027-04-03T15:59:59Z'))).toBe(39_600);
    expect(zoneOffset(sydney, at('2027-04-03T16:00:00Z'))).toBe(36_000);
    expect(zoneOffset(sydney, at('2027-10-02T16:00:00Z'))).toBe(39_600);
  });

  it('reads negative daylight saving time as tzdata writes Dublin in vanguard form', () => {
    // Irish Standard Time is the summer time; winter is GMT as daylight time.
    const vanguard = zone('IST-1GMT0,M10.5.0,M3.5.0/1');
    const rearguard = zone('GMT0IST,M3.5.0/1,M10.5.0');
    for (let t = at('2020-01-01T00:00:00Z'); t < at('2040-01-01T00:00:00Z'); t += 3_600 * 7) {
      expect(zoneOffset(vanguard, t)).toBe(zoneOffset(rearguard, t));
    }
    expect(zoneOffset(vanguard, at('2027-03-28T00:59:59Z'))).toBe(0);
    expect(zoneOffset(vanguard, at('2027-03-28T01:00:00Z'))).toBe(3600);
  });

  it('reads transition times outside 0 to 24 hours', () => {
    // Greenland: from the Saturday before the last Sunday of March at 23:00.
    const nuuk = zone('<-02>2<-01>,M3.5.0/-1,M10.5.0/0');
    expect(zoneOffset(nuuk, at('2027-03-28T00:59:59Z'))).toBe(-7200);
    expect(zoneOffset(nuuk, at('2027-03-28T01:00:00Z'))).toBe(-3600);
    // Israel: the Friday before the last Sunday of March at 02:00.
    const jerusalem = zone('IST-2IDT,M3.4.4/26,M10.5.0');
    expect(zoneOffset(jerusalem, at('2027-03-25T23:59:59Z'))).toBe(7200);
    expect(zoneOffset(jerusalem, at('2027-03-26T00:00:00Z'))).toBe(10_800);
  });

  it('reads Julian days with and without 29 February', () => {
    const j = zone('AAA0BBB-1,J60/0,J61/0');
    // J60 is 1 March, leap year or not.
    expect(zoneOffset(j, at('2028-02-29T12:00:00Z'))).toBe(0);
    expect(zoneOffset(j, at('2028-03-01T12:00:00Z'))).toBe(3600);
    expect(zoneOffset(j, at('2027-03-01T12:00:00Z'))).toBe(3600);
    const n = zone('AAA0BBB-1,59/0,60/0');
    // Day 59 counts from 0: 29 February in a leap year, 1 March otherwise.
    expect(zoneOffset(n, at('2028-02-29T12:00:00Z'))).toBe(3600);
    expect(zoneOffset(n, at('2027-03-01T12:00:00Z'))).toBe(3600);
    expect(zoneOffset(n, at('2027-03-02T12:00:00Z'))).toBe(0);
  });

  it('stays on daylight time all year when a start and an end meet', () => {
    const always = zone('EST5EDT,0/0,J365/25');
    for (const iso of ['2027-01-01T05:00:00Z', '2027-06-01T00:00:00Z', '2027-12-31T23:59:59Z']) {
      expect(zoneOffset(always, at(iso))).toBe(-14_400);
    }
  });

  it('uses the changes between their first and last instant, and the rule outside them', () => {
    const z = zone('<+01>-1;100=0,200=7200,300');
    expect([99, 100, 199, 200, 299, 300].map((t) => zoneOffset(z, t))).toEqual([
      3600, 0, 0, 7200, 7200, 3600,
    ]);
    const havana = zone(zoneRule('America/Havana') ?? '');
    expect(zoneOffset(havana, at('2026-12-01T00:00:00Z'))).toBe(-14_400);
    expect(zoneOffset(havana, at('2027-12-01T00:00:00Z'))).toBe(-18_000);
    expect(zoneOffset(havana, at('2028-07-01T00:00:00Z'))).toBe(-14_400);
  });

  it('agrees with Intl for Europe/Berlin over thousands of years', () => {
    const berlin = zone('CET-1CEST,M3.5.0,M10.5.0/3');
    const format = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Europe/Berlin',
      timeZoneName: 'longOffset',
    });
    // Intl follows history before 1980; the rule only says what it says.
    fc.assert(
      fc.property(fc.integer({ min: Date.UTC(1997, 0, 1), max: 8.64e15 }), (ms) => {
        const part = format.formatToParts(ms).find((p) => p.type === 'timeZoneName')?.value;
        const offset = zoneOffset(berlin, Math.floor(ms / 1000));
        expect(part).toBe(offset === 3600 ? 'GMT+01:00' : 'GMT+02:00');
      }),
      { numRuns: 2000 },
    );
  });
});

describe('yearOfDays', () => {
  it('inverts daysFromCivil', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -300_000, max: 300_000 }),
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 1, max: 28 }),
        (year, month, day) => {
          expect(yearOfDays(daysFromCivil(year, month, day))).toBe(year);
        },
      ),
    );
    expect(yearOfDays(daysFromCivil(2027, 12, 31))).toBe(2027);
    expect(yearOfDays(daysFromCivil(2028, 1, 1))).toBe(2028);
  });
});

describe('parseWindow', () => {
  it('reads weekdays, ranges and times', () => {
    expect(parseWindow('mon-fri 09:00-17:00')).toEqual({ days: 0b0111110, start: 540, end: 1020 });
    expect(parseWindow('sun 00:00-24:00')).toEqual({ days: 1, start: 0, end: 1440 });
    expect(parseWindow('fri-mon 22:00-02:00')).toEqual({ days: 0b1100011, start: 1320, end: 120 });
    expect(parseWindow('sat,mon,wed-thu 23:59-00:00')).toEqual({
      days: 0b1011010,
      start: 1439,
      end: 0,
    });
    expect(parseWindow('tue-tue 12:00-13:00')?.days).toBe(0b100);
  });

  it.each([
    '',
    'mon',
    '09:00-17:00',
    ' 09:00-17:00',
    'Mon 09:00-17:00',
    'monday 09:00-17:00',
    'mon- 09:00-17:00',
    'mon-tue-wed 09:00-17:00',
    'mon,,tue 09:00-17:00',
    'mon, tue 09:00-17:00',
    'mon  09:00-17:00',
    'mon 9:00-17:00',
    'mon 09:00-17:0',
    'mon 09:00 17:00',
    'mon 09:00-17:00 ',
    'mon 09:60-17:00',
    'mon 25:00-17:00',
    'mon 24:00-01:00',
    'mon 00:00-24:01',
    'mon 09:00-09:00',
    'mon 0a:00-17:00',
  ])('rejects %j', (text) => {
    expect(parseWindow(text)).toBeUndefined();
  });
});

describe('inWindow', () => {
  const berlin = zone('CET-1CEST,M3.5.0,M10.5.0/3');
  const ms = (iso: string) => Date.parse(iso);
  const office = parseWindow('mon-fri 09:00-17:00');
  const night = parseWindow('fri,sat 22:00-02:00');
  if (office === undefined || night === undefined) throw new Error('windows');

  it('reads local time in the zone, daylight time included', () => {
    // Monday 4 January 2027, 09:00 in Berlin is 08:00 UTC.
    expect(inWindow(office, berlin, ms('2027-01-04T07:59:59.999Z'))).toBe(false);
    expect(inWindow(office, berlin, ms('2027-01-04T08:00:00Z'))).toBe(true);
    expect(inWindow(office, berlin, ms('2027-01-04T15:59:59Z'))).toBe(true);
    expect(inWindow(office, berlin, ms('2027-01-04T16:00:00Z'))).toBe(false);
    // In summer 09:00 is 07:00 UTC.
    expect(inWindow(office, berlin, ms('2027-07-05T07:00:00Z'))).toBe(true);
    expect(inWindow(office, berlin, ms('2027-07-05T15:00:00Z'))).toBe(false);
    // Saturday.
    expect(inWindow(office, berlin, ms('2027-01-09T10:00:00Z'))).toBe(false);
  });

  it('runs a window that ends before it starts into the next day', () => {
    // Friday 8 January 2027 22:00 to Saturday 02:00, and Saturday night into Sunday.
    expect(inWindow(night, berlin, ms('2027-01-08T20:59:00Z'))).toBe(false);
    expect(inWindow(night, berlin, ms('2027-01-08T21:00:00Z'))).toBe(true);
    expect(inWindow(night, berlin, ms('2027-01-09T00:59:00Z'))).toBe(true);
    expect(inWindow(night, berlin, ms('2027-01-09T01:00:00Z'))).toBe(false);
    expect(inWindow(night, berlin, ms('2027-01-10T00:30:00Z'))).toBe(true);
    // Sunday night is not listed, so Monday morning is not in it.
    expect(inWindow(night, berlin, ms('2027-01-11T00:30:00Z'))).toBe(false);
    // Thursday night is not listed either.
    expect(inWindow(night, berlin, ms('2027-01-07T21:30:00Z'))).toBe(false);
  });

  it('works before 1970 and refuses instants a Date cannot hold', () => {
    const always = parseWindow('sun-sat 00:00-24:00');
    if (always === undefined) throw new Error('window');
    const utc = zone('UTC0');
    // Thursday 1 January 1970 was the epoch; Wednesday 31 December 1969 was before it.
    const wed = parseWindow('wed 23:00-24:00');
    if (wed === undefined) throw new Error('window');
    expect(inWindow(wed, utc, -1)).toBe(true);
    expect(inWindow(wed, utc, 0)).toBe(false);
    expect(inWindow(always, utc, 8.64e15)).toBe(true);
    expect(inWindow(always, utc, -8.64e15)).toBe(true);
    expect(inWindow(always, utc, 8.64e15 + 1)).toBe(false);
    expect(inWindow(always, utc, Number.NaN)).toBe(false);
    expect(inWindow(always, utc, Infinity)).toBe(false);
  });

  it('agrees with Intl on local weekday and time for generated instants', () => {
    const names = ['Europe/Berlin', 'America/New_York', 'Australia/Sydney', 'Asia/Kolkata'];
    const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    fc.assert(
      fc.property(
        fc.constantFrom(...names),
        fc.integer({ min: Date.UTC(2021, 0, 1), max: Date.UTC(2030, 0, 1) }),
        fc.integer({ min: 0, max: 6 }),
        fc.integer({ min: 0, max: 1439 }),
        fc.integer({ min: 1, max: 1440 }),
        (name, millis, day, start, length) => {
          const end = (start + length) % 1440 || 1440;
          const text = `${weekdays[day]?.toLowerCase()} ${clock(start)}-${clock(end)}`;
          const window = parseWindow(text);
          if (window === undefined || start === end) return;
          const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: name,
            weekday: 'short',
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
          }).formatToParts(millis);
          const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
          const wd = weekdays.indexOf(get('weekday'));
          const minute = Number(get('hour')) * 60 + Number(get('minute'));
          const expected =
            start < end
              ? wd === day && minute >= start && minute < end
              : (wd === day && minute >= start) || ((wd + 6) % 7 === day && minute < end);
          expect(inWindow(window, zone(zoneRule(name) ?? ''), millis)).toBe(expected);
        },
      ),
      { numRuns: 3000 },
    );
  });
});

function clock(minutes: number): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}
