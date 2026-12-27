import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { daysFromCivil, instantOf, parseTimestamp } from './time.js';

const pad = (n: number, width: number) => String(n).padStart(width, '0');

describe('daysFromCivil', () => {
  it('agrees with Date.UTC from year 0 to 9999', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 9999 }),
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 1, max: 28 }),
        (y, m, d) => {
          const date = new Date(0);
          date.setUTCFullYear(y, m - 1, d);
          expect(daysFromCivil(y, m, d) * 86_400_000).toBe(date.getTime());
        },
      ),
      { numRuns: 2000 },
    );
    expect(daysFromCivil(1970, 1, 1)).toBe(0);
    expect(daysFromCivil(2000, 3, 1)).toBe(11_017);
    expect(daysFromCivil(0, 1, 1)).toBe(-719_528);
  });
});

describe('parseTimestamp', () => {
  it('reads every valid RFC 3339 date-time as Date.parse reads its ISO form', () => {
    const parts = fc.record({
      y: fc.integer({ min: 0, max: 9999 }),
      mo: fc.integer({ min: 1, max: 12 }),
      d: fc.integer({ min: 1, max: 31 }),
      h: fc.integer({ min: 0, max: 23 }),
      mi: fc.integer({ min: 0, max: 59 }),
      s: fc.integer({ min: 0, max: 59 }),
      frac: fc.option(fc.stringMatching(/^[0-9]{1,9}$/)),
      zone: fc.oneof(
        fc.constantFrom('Z', 'z'),
        fc
          .tuple(fc.constantFrom('+', '-'), fc.nat(23), fc.nat(59))
          .map(([sign, oh, om]) => `${sign}${pad(oh, 2)}:${pad(om, 2)}`),
      ),
      sep: fc.constantFrom('T', 't', ' '),
    });
    fc.assert(
      fc.property(parts, ({ y, mo, d, h, mi, s, frac, zone, sep }) => {
        const dim = new Date(Date.UTC(2000, mo, 0)).getUTCDate();
        const day = Math.min(
          d,
          mo === 2 && !(y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)) ? 28 : dim,
        );
        const date = `${pad(y, 4)}-${pad(mo, 2)}-${pad(day, 2)}`;
        const time = `${pad(h, 2)}:${pad(mi, 2)}:${pad(s, 2)}${frac === null ? '' : `.${frac}`}`;
        const iso = `${date}T${time.replace(/(\.\d{3})\d+$/, '$1')}${zone.toUpperCase()}`;
        expect(parseTimestamp(`${date}${sep}${time}${zone}`)).toBe(Date.parse(iso));
      }),
      { numRuns: 5000 },
    );
  });

  it.each([
    ['1970-01-01T00:00:00Z', 0],
    ['1969-12-31T23:59:59.999Z', -1],
    ['2027-01-04T10:00:00+01:00', Date.UTC(2027, 0, 4, 9)],
    ['2027-01-04t09:00:00z', Date.UTC(2027, 0, 4, 9)],
    ['2027-01-04 04:00:00-05:00', Date.UTC(2027, 0, 4, 9)],
    ['2024-02-29T12:00:00.5Z', Date.UTC(2024, 1, 29, 12, 0, 0, 500)],
    ['2024-02-29T12:00:00.123456789Z', Date.UTC(2024, 1, 29, 12, 0, 0, 123)],
    ['2000-02-29T00:00:00Z', Date.UTC(2000, 1, 29)],
    ['0000-01-01T00:00:00+23:59', -62_167_219_200_000 - 1439 * 60_000],
    ['9999-12-31T23:59:59.999-23:59', 253_402_300_799_999 + 1439 * 60_000],
  ])('%s', (text, ms) => {
    expect(parseTimestamp(text)).toBe(ms);
  });

  it.each([
    '',
    '2027-01-04',
    '2027-01-04T09:00Z',
    '2027-01-04T09:00:00',
    '2027-01-04T09:00:00+0100',
    '2027-01-04T09:00:00+01',
    '2027-01-04T09:00:00 Z',
    '2027-01-04T09:00:00Z ',
    ' 2027-01-04T09:00:00Z',
    '2027-01-04_09:00:00Z',
    '27-01-04T09:00:00Z',
    '+2027-01-04T09:00:00Z',
    '2027-1-04T09:00:00Z',
    '2027/01/04T09:00:00Z',
    '2027-00-04T09:00:00Z',
    '2027-13-04T09:00:00Z',
    '2027-01-00T09:00:00Z',
    '2027-01-32T09:00:00Z',
    '2027-04-31T09:00:00Z',
    '2027-02-29T09:00:00Z',
    '1900-02-29T09:00:00Z',
    '2027-01-04T24:00:00Z',
    '2027-01-04T09:60:00Z',
    '2016-12-31T23:59:60Z',
    '2027-01-04T09:00:00.Z',
    '2027-01-04T09:00:00.1234567890Z',
    '2027-01-04T09:00:00,5Z',
    '2027-01-04T09:00:00+24:00',
    '2027-01-04T09:00:00+01:60',
    '2027-01-04T09:00:00-1:00',
    '2027-01-04T09:00:00+01:00:00',
    '２０２７-01-04T09:00:00Z',
    '2027-01-04T09:00:00GMT',
  ])('rejects %j', (text) => {
    expect(parseTimestamp(text)).toBeUndefined();
  });
});

describe('instantOf', () => {
  it('takes numbers as they are, parses strings and refuses anything else', () => {
    expect(instantOf(1.5)).toBe(1.5);
    expect(instantOf(Infinity)).toBe(Infinity);
    expect(instantOf('1970-01-01T00:00:01Z')).toBe(1000);
    expect(instantOf('soon')).toBeUndefined();
    expect(instantOf(true)).toBeUndefined();
  });
});
