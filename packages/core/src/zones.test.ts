import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { format, resolveConfig } from 'prettier';
import { describe, expect, it } from 'vitest';
import {
  buildZoneTable,
  readTzif,
  verifyZoneRule,
  zoneinfoFiles,
  zoneinfoVersion,
  zoneTableSource,
} from '../test/tzif.js';
import { LIMITS } from './limits.js';
import { parseZoneRule, zoneOffset } from './window.js';
import { TZDATA_VERSION, ZONE_TABLE } from './zones.data.js';
import { clauseZone, zoneNames, zoneRule } from './zones.js';

const ZONEINFO = process.env.FLAGSHIP_ZONEINFO ?? '/usr/share/zoneinfo';
const update = process.env.FLAGSHIP_UPDATE_ZONES === '1';

describe('the generated zone table', () => {
  it('names every tzdata zone and link once, sorted, each with a rule that parses', () => {
    const names = zoneNames();
    expect(names.length).toBe(598);
    expect([...names].sort()).toEqual(names);
    expect(new Set(names).size).toBe(names.length);
    for (const [name, rule] of ZONE_TABLE) {
      expect(name.length).toBeLessThanOrEqual(LIMITS.zoneNameLength);
      expect(rule.length).toBeLessThanOrEqual(LIMITS.zoneRuleLength);
      expect(parseZoneRule(rule), name).toBeDefined();
    }
  });

  it('looks zones up by name', () => {
    expect(zoneRule('Europe/Berlin')).toBe('CET-1CEST,M3.5.0,M10.5.0/3');
    expect(zoneRule('Asia/Kolkata')).toBe('IST-5:30');
    expect(zoneRule('UTC')).toBe('UTC0');
    expect(zoneRule('Mars/Olympus_Mons')).toBeUndefined();
    expect(zoneRule('toString')).toBeUndefined();
    expect(clauseZone('America/New_York')).toEqual({
      name: 'America/New_York',
      rule: 'EST5EDT,M3.2.0,M11.1.0',
    });
    expect(clauseZone('Nowhere')).toBeUndefined();
  });

  // Intl's ICU data is its own tzdata release (2026e in Node 22.23), so a
  // zone whose rules changed between the two releases differs: in 2026f
  // Cuba stays on daylight time from March 2026 to November 2027. The zones
  // are compared in groups so each test stays well inside its time limit.
  const supported = new Set(Intl.supportedValuesOf('timeZone'));
  const compared = ZONE_TABLE.filter(([name]) => supported.has(name));
  const GROUPS = 8;
  it('compares most zones with Intl', () => {
    expect(compared.length).toBeGreaterThan(400);
  });
  it.each(Array.from({ length: GROUPS }, (_, i) => i))(
    "agrees with this runtime's Intl time zones from 2021 to 2030 (group %i)",
    (group) => {
      const differing: string[] = [];
      compared.forEach(([name, rule], i) => {
        if (i % GROUPS !== group) return;
        const zone = parseZoneRule(rule);
        if (zone === undefined) throw new Error(name);
        const format = new Intl.DateTimeFormat('en-US', {
          timeZone: name,
          timeZoneName: 'longOffset',
        });
        const from = Date.UTC(2021, 0, 1) / 1000;
        const to = Date.UTC(2031, 0, 1) / 1000;
        for (let t = from; t < to; t += 86_400 * 3 + 3_600 * 5) {
          const part =
            format.formatToParts(t * 1000).find((p) => p.type === 'timeZoneName')?.value ?? '';
          const m = /^GMT(?:([+-])(\d\d):(\d\d)(?::(\d\d))?)?$/.exec(part);
          if (m === null) throw new Error(`${name}: ${part}`);
          const intl =
            m[1] === undefined
              ? 0
              : (m[1] === '-' ? -1 : 1) *
                (Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] ?? 0));
          if (zoneOffset(zone, t) !== intl) {
            differing.push(name);
            break;
          }
        }
      });
      const expected = compared
        .filter(([name], i) => i % GROUPS === group && name === 'America/Havana')
        .map(([name]) => name);
      expect(differing).toEqual(expected);
    },
  );

  // tzdata compiles to the same offsets in different forms (Europe/Dublin
  // with negative daylight saving time or not, MET as a zone or a link), so
  // the check is on offsets, not on the text of the rules. `pnpm zones`
  // rewrites the table from the machine's zoneinfo first.
  it.runIf(update || zoneinfoVersion(ZONEINFO) === TZDATA_VERSION)(
    `gives the offsets of every zone in ${ZONEINFO} from 2020 to 2040`,
    async () => {
      if (update) {
        const file = join(import.meta.dirname, 'zones.data.ts');
        const source = zoneTableSource(buildZoneTable(ZONEINFO));
        const options = { ...(await resolveConfig(file)), filepath: file };
        writeFileSync(file, await format(source, options));
        return;
      }
      const files = zoneinfoFiles(ZONEINFO);
      expect(files.map(([name]) => name)).toEqual(zoneNames());
      for (const [name, file] of files) {
        verifyZoneRule(name, readTzif(readFileSync(file)), zoneRule(name) ?? '');
      }
    },
    120_000,
  );
});
