// Builds the zone table in src/zones.data.ts from compiled tzdata: the TZif
// files (RFC 8536) under a zoneinfo directory such as /usr/share/zoneinfo.
// `pnpm zones` runs it through src/zones.test.ts.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseZoneRule, zoneOffset } from '../src/window.js';

/** 2020-01-01T00:00:00Z: changes before it are not kept. */
export const CHANGES_FROM = 1_577_836_800;
/** 2040-01-01T00:00:00Z: the verification runs up to here. */
const VERIFY_UNTIL = 2_208_988_800;

export interface Tzif {
  /** Transition instants in seconds, ascending. */
  times: number[];
  /** The UTC offset in seconds each transition switches to. */
  offsets: number[];
  /** The offset before the first transition. */
  initial: number;
  /** The POSIX TZ string for instants after the last transition. */
  footer: string;
}

/** Reads a TZif file of version 2 or later. */
export function readTzif(bytes: Buffer): Tzif {
  if (bytes.toString('latin1', 0, 4) !== 'TZif' || bytes[4] === 0) {
    throw new Error('not a TZif file of version 2 or later');
  }
  const counts = (at: number) => {
    const n = (i: number) => bytes.readUInt32BE(at + 20 + i * 4);
    return { isut: n(0), isstd: n(1), leap: n(2), time: n(3), type: n(4), char: n(5) };
  };
  const v1 = counts(0);
  const skip = v1.time * 5 + v1.type * 6 + v1.char + v1.leap * 8 + v1.isstd + v1.isut;
  const header = 44 + skip;
  const c = counts(header);
  if (c.leap !== 0) throw new Error('leap second tables are not supported');
  let at = header + 44;
  const times: number[] = [];
  for (let i = 0; i < c.time; i++) times.push(Number(bytes.readBigInt64BE(at + i * 8)));
  at += c.time * 8;
  const indexes = [...bytes.subarray(at, at + c.time)];
  at += c.time;
  const types: number[] = [];
  for (let i = 0; i < c.type; i++) types.push(bytes.readInt32BE(at + i * 6));
  at += c.type * 6 + c.char + c.isstd + c.isut;
  const end = bytes.indexOf(10, at + 1);
  if (bytes[at] !== 10 || end < 0) throw new Error('no footer');
  return {
    times,
    offsets: indexes.map((i) => types[i] ?? 0),
    initial: types[0] ?? 0,
    footer: bytes.toString('latin1', at + 1, end),
  };
}

/** The offset the TZif data gives at `seconds`. */
export function tzifOffset(z: Tzif, seconds: number): number {
  if (z.times.length === 0 || seconds < (z.times[0] ?? 0)) {
    return z.times.length === 0 ? footerOffset(z, seconds) : z.initial;
  }
  if (seconds >= (z.times.at(-1) ?? 0)) return footerOffset(z, seconds);
  let lo = 0;
  let hi = z.times.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((z.times[mid] ?? 0) <= seconds) lo = mid;
    else hi = mid - 1;
  }
  return z.offsets[lo] ?? 0;
}

function footerOffset(z: Tzif, seconds: number): number {
  const rule = parseZoneRule(z.footer);
  if (rule === undefined) throw new Error(`cannot read the footer "${z.footer}"`);
  return zoneOffset(rule, seconds);
}

/**
 * The zone rule for a TZif file: its footer, then the changes since 2020
 * that the footer does not describe, from the first instant where they
 * disagree to the last.
 */
export function zoneRuleOf(z: Tzif): string {
  const rule = parseZoneRule(z.footer);
  if (rule === undefined) throw new Error(`cannot read the footer "${z.footer}"`);
  const last = z.times.at(-1);
  if (last === undefined || last <= CHANGES_FROM) return z.footer;
  // Spans of constant offset from 2020 to the last transition.
  const starts = [CHANGES_FROM];
  const offsets = [tzifOffset(z, CHANGES_FROM)];
  z.times.forEach((t, i) => {
    if (t <= CHANGES_FROM) return;
    const o = z.offsets[i] ?? 0;
    if (o === offsets.at(-1)) return;
    starts.push(t);
    offsets.push(o);
  });
  starts.push(last);
  const agrees = (i: number) => {
    const from = starts[i] ?? 0;
    const to = starts[i + 1] ?? 0;
    // The span the last transition starts runs on under the footer.
    if (from >= to) return true;
    if (zoneOffset(rule, from) !== offsets[i]) return false;
    // The rule changes offset at most a few times a year: probing every 6
    // hours finds any change of its inside the span.
    for (let t = from; t < to; t += 21_600) if (zoneOffset(rule, t) !== offsets[i]) return false;
    return zoneOffset(rule, to - 1) === offsets[i];
  };
  let first = -1;
  let lastBad = -1;
  for (let i = 0; i < offsets.length; i++) {
    if (agrees(i)) continue;
    if (first < 0) first = i;
    lastBad = i;
  }
  if (first < 0) return z.footer;
  const parts: string[] = [];
  for (let i = first; i <= lastBad; i++) parts.push(`${starts[i]}=${offsets[i]}`);
  parts.push(String(starts[lastBad + 1]));
  return `${z.footer};${parts.join(',')}`;
}

/** Throws unless the rule gives the TZif offsets from 2020 to 2040. */
export function verifyZoneRule(name: string, z: Tzif, text: string): void {
  const rule = parseZoneRule(text);
  if (rule === undefined) throw new Error(`${name}: cannot read "${text}"`);
  const check = (t: number) => {
    const want = tzifOffset(z, t);
    const got = zoneOffset(rule, t);
    if (got !== want) throw new Error(`${name}: offset ${got} at ${t}, TZif says ${want}`);
  };
  for (const t of z.times) {
    if (t >= CHANGES_FROM && t < VERIFY_UNTIL) {
      check(t - 1);
      check(t);
    }
  }
  // Every 7 hours reaches every hour of the day in turn.
  for (let t = CHANGES_FROM; t < VERIFY_UNTIL; t += 25_200) check(t);
}

export interface ZoneTable {
  version: string;
  zones: [name: string, rule: string][];
}

/** The tzdata version of a zoneinfo directory, from its tzdata.zi, or undefined. */
export function zoneinfoVersion(dir: string): string | undefined {
  const file = join(dir, 'tzdata.zi');
  if (!existsSync(file)) return undefined;
  return /^# version (\S+)/.exec(readFileSync(file, 'utf8'))?.[1];
}

/**
 * Every zone and link name tzdata.zi lists, sorted, each with the TZif file
 * it reads. Some systems install the backward-compatible link names
 * separately (Debian's tzdata-legacy), so a link is read through its target.
 */
export function zoneinfoFiles(dir: string): [name: string, file: string][] {
  const zi = readFileSync(join(dir, 'tzdata.zi'), 'utf8');
  const out: [string, string][] = [];
  for (const line of zi.split('\n')) {
    const f = line.split(' ');
    if (f[0] === 'Z' && f[1] !== undefined) out.push([f[1], join(dir, f[1])]);
    if (f[0] === 'L' && f[1] !== undefined && f[2] !== undefined) {
      out.push([f[2], join(dir, f[1])]);
    }
  }
  return out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Every zone and link tzdata.zi names, with its rule, sorted by name. */
export function buildZoneTable(dir: string): ZoneTable {
  const version = zoneinfoVersion(dir);
  if (version === undefined) throw new Error(`no version in ${dir}/tzdata.zi`);
  const zones = zoneinfoFiles(dir).map(([name, file]): [string, string] => {
    const z = readTzif(readFileSync(file));
    const rule = zoneRuleOf(z);
    verifyZoneRule(name, z, rule);
    return [name, rule];
  });
  return { version, zones };
}

/** The source of src/zones.data.ts for a table. */
export function zoneTableSource(table: ZoneTable): string {
  const rows = table.zones.map(
    ([name, rule]) => `  [${JSON.stringify(name)}, ${JSON.stringify(rule)}],`,
  );
  return [
    `// Generated by \`pnpm zones\` from tzdata ${table.version} (see test/tzif.ts). Do not edit.`,
    '',
    `export const TZDATA_VERSION = ${JSON.stringify(table.version)};`,
    '',
    '/** [IANA name, zone rule] for every zone and link, sorted by name. */',
    'export const ZONE_TABLE: readonly (readonly [string, string])[] = [',
    ...rows,
    '];',
    '',
  ].join('\n');
}
