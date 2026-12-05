import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { validateRuleset } from '@flagship/core';
import type { ConformanceCase } from './compare.js';

export * from './compare.js';

export const casesDir = join(import.meta.dirname, '..', 'cases');

/**
 * Loads every case file. Rulesets are validated first: a case that the server
 * would refuse to store is a broken case, not a passing one.
 */
export function loadCases(dir: string = casesDir): ConformanceCase[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((file) => {
      const raw = JSON.parse(readFileSync(join(dir, file), 'utf8')) as ConformanceCase;
      const valid = validateRuleset(raw.ruleset);
      if (!valid.ok) {
        const detail = valid.issues.map((i) => `${i.path}: ${i.message}`).join('; ');
        throw new Error(`${file}: invalid ruleset: ${detail}`);
      }
      return { ...raw, ruleset: valid.value };
    });
}
