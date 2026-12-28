// IANA time zones for inWindow clauses: the rule each zone and link has in
// the tzdata release zones.data.ts was generated from. Only the server, the
// admin UI and the CLI read this table, to fill in a clause's zone; SDKs
// evaluate the rule the clause carries, so the evaluator never imports it.

import type { ClauseZone } from './model.js';
import { TZDATA_VERSION, ZONE_TABLE } from './zones.data.js';

export { TZDATA_VERSION };

let byName: ReadonlyMap<string, string> | undefined;

/** Every zone and link name in the table, sorted. */
export function zoneNames(): string[] {
  return ZONE_TABLE.map(([name]) => name);
}

/** The zone rule (see parseZoneRule) for an IANA name such as "Europe/Berlin", or undefined. */
export function zoneRule(name: string): string | undefined {
  byName ??= new Map(ZONE_TABLE);
  return byName.get(name);
}

/** The zone an inWindow clause carries for an IANA name, or undefined for an unknown name. */
export function clauseZone(name: string): ClauseZone | undefined {
  const rule = zoneRule(name);
  return rule === undefined ? undefined : { name, rule };
}
