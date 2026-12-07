import { canonicalJson, sha256Text, toHex, type Sha256Text } from './checksum.js';
import { evaluate, type ErrorCode, type Evaluation, type Reason } from './evaluate.js';
import { own } from './limits.js';
import type { Flag, Ruleset } from './model.js';

/**
 * One flag as /sdk/v1/evaluate answers it: a value, variant and reason, or a
 * reason of ERROR with its code. Rule ids and error messages stay on the
 * server, since they describe the rules.
 */
export type AnsweredFlag =
  | { value: Flag['variants'][number]['value']; variant: string; reason: Reason }
  | { reason: 'ERROR'; errorCode: ErrorCode };

/** What a browser sees of one evaluation; see AnsweredFlag. */
export function answerOf(e: Evaluation): AnsweredFlag {
  return e.reason === 'ERROR'
    ? { reason: e.reason, errorCode: e.errorCode }
    : { value: e.value, variant: e.variant, reason: e.reason };
}

/**
 * Evaluates the flags that pass `include` for one context, as a browser
 * answer. With `keys`, only those flags (the ones a ruleset has) are
 * evaluated, in the order given.
 */
export function evaluateAnswer(
  ruleset: Ruleset,
  context: unknown,
  include: (flag: Flag) => boolean = () => true,
  keys?: Iterable<string>,
): Record<string, AnsweredFlag> {
  const out: Record<string, AnsweredFlag> = {};
  const flags = keys === undefined ? Object.values(ruleset.flags) : flagsAt(ruleset, keys);
  for (const flag of flags) {
    if (include(flag)) out[flag.key] = answerOf(evaluate(ruleset, flag.key, context));
  }
  return out;
}

function* flagsAt(ruleset: Ruleset, keys: Iterable<string>): Generator<Flag> {
  for (const key of keys) {
    const flag = own(ruleset.flags, key);
    if (flag !== undefined) yield flag;
  }
}

/**
 * The flags whose evaluation for some context may differ between two
 * rulesets, given the flag and segment keys that changed between them
 * (added, edited or removed) and the newer ruleset.
 *
 * A flag's evaluation reads only its own definition, the segments its rules
 * name and, through prerequisites, the evaluations of other flags. So a flag
 * is affected when it changed, when one of its rules names a changed
 * segment, or when one of its prerequisites is affected; every other flag
 * has the same definition and the same inputs in both rulesets and answers
 * the same. The result holds the changed flag keys too, removed ones
 * included, since their answer goes away.
 */
export function affectedFlags(
  ruleset: Pick<Ruleset, 'flags'>,
  changedFlags: Iterable<string>,
  changedSegments: Iterable<string>,
): Set<string> {
  const segments = new Set(changedSegments);
  const affected = new Set<string>();
  const queue: string[] = [];
  const mark = (key: string): void => {
    if (affected.has(key)) return;
    affected.add(key);
    queue.push(key);
  };
  for (const key of changedFlags) mark(key);
  // Who depends on each flag through a prerequisite, from the newer ruleset:
  // an unaffected flag has the same prerequisites in both.
  const dependents = new Map<string, string[]>();
  for (const flag of Object.values(ruleset.flags)) {
    for (const p of flag.prerequisites) {
      const list = dependents.get(p.flag);
      if (list === undefined) dependents.set(p.flag, [flag.key]);
      else list.push(flag.key);
    }
    if (segments.size > 0 && namesSegment(flag, segments)) mark(flag.key);
  }
  for (let i = 0; i < queue.length; i++) {
    for (const dependent of dependents.get(queue[i] as string) ?? []) mark(dependent);
  }
  return affected;
}

function namesSegment(flag: Flag, segments: ReadonlySet<string>): boolean {
  return flag.rules.some((rule) =>
    rule.clauses.some(
      (c) => c.operator === 'inSegment' && c.segments.some((key) => segments.has(key)),
    ),
  );
}

/** The flags that differ between two answers: new or changed values, and removed keys. */
export interface AnswerDelta {
  changed: Record<string, AnsweredFlag>;
  removed: string[];
}

/**
 * Compares two answers over `keys` (every other key must be equal in both,
 * as affectedFlags guarantees). Keys come out sorted.
 */
export function answerDelta(
  before: Readonly<Record<string, AnsweredFlag>>,
  after: Readonly<Record<string, AnsweredFlag>>,
  keys: Iterable<string>,
): AnswerDelta {
  const changed: Record<string, AnsweredFlag> = {};
  const removed: string[] = [];
  for (const key of [...new Set(keys)].sort()) {
    const a = own(before, key);
    const b = own(after, key);
    if (b === undefined) {
      if (a !== undefined) removed.push(key);
    } else if (a === undefined || !sameAnswer(a, b)) {
      changed[key] = b;
    }
  }
  return { changed, removed };
}

function sameAnswer(a: AnsweredFlag, b: AnsweredFlag): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/**
 * An answer with each flag's canonical JSON kept, so that the checksum of
 * the same answer with a few flags swapped (the answer an SDK held at an
 * earlier version) costs a join and a hash rather than serialising every
 * flag again. Checksums equal evaluationChecksum of the same object.
 */
export class AnswerText {
  private readonly keys: string[];
  private readonly parts = new Map<string, string>();

  constructor(answer: Readonly<Record<string, AnsweredFlag>>) {
    this.keys = Object.keys(answer).sort();
    for (const key of this.keys) this.parts.set(key, member(key, answer[key] as AnsweredFlag));
  }

  /**
   * The checksum of the answer with `swap` applied: each key in it takes the
   * given answer, or is left out when that is undefined.
   */
  checksum(
    hash: Sha256Text = sha256Text,
    swap?: ReadonlyMap<string, AnsweredFlag | undefined>,
  ): string {
    let keys = this.keys;
    if (swap !== undefined) {
      const added = [...swap.keys()].filter((key) => !this.parts.has(key));
      if (added.length > 0) keys = [...keys, ...added].sort();
    }
    const out: string[] = [];
    for (const key of keys) {
      if (swap?.has(key) === true) {
        const value = swap.get(key);
        if (value !== undefined) out.push(member(key, value));
      } else {
        out.push(this.parts.get(key) as string);
      }
    }
    return toHex(hash(`{${out.join(',')}}`));
  }
}

function member(key: string, value: AnsweredFlag): string {
  return `${JSON.stringify(key)}:${canonicalJson(value)}`;
}
