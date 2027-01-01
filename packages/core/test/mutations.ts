// Random edits to JSON inputs, for checking that two validators agree on
// almost-valid rulesets: shape.test.ts (zod against the hand-written shape)
// and goSdk.test.ts (TypeScript against the Go SDK).

import fc from 'fast-check';
import { LIMITS, ROLLOUT_TOTAL } from '../src/limits.js';

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Step = string | number;

/** Every path in a JSON tree, the root included. */
function paths(v: Json, at: Step[] = []): Step[][] {
  const out: Step[][] = [at];
  if (Array.isArray(v)) v.forEach((x, i) => out.push(...paths(x, [...at, i])));
  else if (v !== null && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) out.push(...paths(x, [...at, k]));
  }
  return out;
}

/** Values that sit on or just past the edges the schemas draw. */
const ODD: Json[] = [
  null,
  true,
  false,
  0,
  -1,
  1.5,
  ROLLOUT_TOTAL,
  ROLLOUT_TOTAL + 1,
  2 ** 53,
  '',
  'x',
  'v0',
  'on',
  '-bad',
  'has space',
  'a'.repeat(64),
  'a'.repeat(65),
  'a'.repeat(LIMITS.keyLength),
  'a'.repeat(LIMITS.keyLength + 1),
  'inSegment',
  'equals',
  'matches',
  'json',
  'fallthrough',
  '0'.repeat(64),
  'A'.repeat(64),
  [],
  ['x'],
  [1, 2],
  {},
  { variant: 'v0' },
  { variant: 'on' },
  { rollout: { variants: [{ variant: 'on', weight: ROLLOUT_TOTAL }] } },
  { operator: 'inSegment', segments: ['segment-0'] },
  { attribute: 'country', operator: 'in', values: ['us'] },
  { key: 'x', value: 1 },
];

export type Mutation =
  | { kind: 'set'; at: number; value: Json }
  | { kind: 'delete'; at: number }
  | { kind: 'extra'; at: number; field: string }
  | { kind: 'rename'; at: number; to: string }
  | { kind: 'repeat'; at: number; count: number };

export const mutation: fc.Arbitrary<Mutation> = fc.oneof(
  fc.record({ kind: fc.constant('set' as const), at: fc.nat(), value: fc.constantFrom(...ODD) }),
  fc.record({ kind: fc.constant('delete' as const), at: fc.nat() }),
  fc.record({
    kind: fc.constant('extra' as const),
    at: fc.nat(),
    field: fc.constantFrom(
      'extra',
      'negate',
      'bucketBy',
      'description',
      'name',
      'memberFile',
      '__proto__',
    ),
  }),
  fc.record({
    kind: fc.constant('rename' as const),
    at: fc.nat(),
    to: fc.constantFrom('flag-0', 'flag-9', 'segment-0', '-bad', 'a'.repeat(101)),
  }),
  fc.record({ kind: fc.constant('repeat' as const), at: fc.nat(), count: fc.constantFrom(1, 30) }),
);

function parentOf(root: Json, path: Step[]): Json {
  let node = root;
  for (const step of path.slice(0, -1)) node = (node as Record<Step, Json>)[step] as Json;
  return node;
}

/** Applies a mutation to a deep copy; `at` picks a path modulo the number there are. */
export function mutate(input: Json, m: Mutation): Json {
  const root = JSON.parse(JSON.stringify(input)) as Json;
  const all = paths(root);
  const path = all[m.at % all.length] ?? [];
  if (path.length === 0) return m.kind === 'set' ? m.value : root;
  const parent = parentOf(root, path) as Record<Step, Json>;
  const last = path[path.length - 1] as Step;
  const node = parent[last] as Json;
  switch (m.kind) {
    case 'set':
      parent[last] = m.value;
      break;
    case 'delete':
      if (Array.isArray(parent)) (parent as Json[]).splice(last as number, 1);
      else Reflect.deleteProperty(parent, last);
      break;
    case 'extra':
      if (node !== null && typeof node === 'object' && !Array.isArray(node)) {
        // defineProperty, so "__proto__" becomes an own field as JSON.parse makes it.
        Object.defineProperty(node, m.field, {
          value: true,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      break;
    case 'rename':
      if (!Array.isArray(parent)) {
        Reflect.deleteProperty(parent, last);
        parent[m.to] = node;
      }
      break;
    case 'repeat':
      if (Array.isArray(node) && node.length > 0) {
        for (let i = 0; i < m.count; i++) node.push(JSON.parse(JSON.stringify(node[0])) as Json);
      }
      break;
  }
  return JSON.parse(JSON.stringify(root)) as Json;
}
