import { describe, expect, it } from 'vitest';
import { booleanFlag, segment } from '../test/fixtures.js';
import type {
  AttributeClause,
  AttributeOperator,
  ClauseValue,
  Context,
  ContextValue,
} from './model.js';
import { clauseValueProblems, clauseZoneProblem, matchAttributeClause } from './operators.js';
import { validateFlag, validateSegment } from './validate.js';

const ctx: Context = {
  key: 'alice',
  email: 'alice@acme.com',
  country: 'de',
  age: 34,
  beta: true,
  version: '2.4.1',
  groups: ['staff', 'beta'],
  nothing: null,
};

const clause = (
  attribute: string,
  operator: AttributeOperator,
  values: ClauseValue[],
  negate?: boolean,
): AttributeClause =>
  negate === undefined ? { attribute, operator, values } : { attribute, operator, values, negate };

describe('matchAttributeClause', () => {
  it.each<[AttributeClause, boolean]>([
    [clause('key', 'equals', ['alice']), true],
    [clause('country', 'equals', ['us']), false],
    [clause('country', 'in', ['us', 'de']), true],
    [clause('age', 'in', [34]), true],
    [clause('age', 'in', ['34']), false],
    [clause('beta', 'equals', [true]), true],
    [clause('email', 'contains', ['@acme']), true],
    [clause('email', 'startsWith', ['bob']), false],
    [clause('email', 'endsWith', ['.com']), true],
    [clause('email', 'matches', ['^[a-z]+@acme\\.com$']), true],
    [clause('email', 'matches', ['^bob']), false],
    [clause('age', 'lt', [34]), false],
    [clause('age', 'lte', [34]), true],
    [clause('age', 'gt', [18]), true],
    [clause('age', 'gte', [35]), false],
    [clause('version', 'semverEq', ['2.4.1']), true],
    [clause('version', 'semverLt', ['2.10.0']), true],
    [clause('version', 'semverGt', ['2.4.1-rc.1']), true],
    [clause('groups', 'in', ['beta']), true],
    [clause('groups', 'equals', ['admin']), false],
    [clause('country', 'in', ['us'], true), true],
    [clause('country', 'in', ['de'], true), false],
  ])('%j -> %s', (c, expected) => {
    expect(matchAttributeClause(c, ctx)).toBe(expected);
  });

  it('treats type mismatches as no match instead of coercing', () => {
    expect(matchAttributeClause(clause('country', 'lt', [5]), ctx)).toBe(false);
    expect(matchAttributeClause(clause('age', 'contains', ['3']), ctx)).toBe(false);
    expect(matchAttributeClause(clause('age', 'startsWith', ['3']), ctx)).toBe(false);
    expect(matchAttributeClause(clause('age', 'endsWith', ['4']), ctx)).toBe(false);
    expect(matchAttributeClause(clause('age', 'matches', ['3']), ctx)).toBe(false);
    expect(matchAttributeClause(clause('age', 'semverEq', ['1.0.0']), ctx)).toBe(false);
    expect(matchAttributeClause(clause('country', 'semverEq', ['1.0.0']), ctx)).toBe(false);
    expect(matchAttributeClause(clause('version', 'semverEq', ['nope']), ctx)).toBe(false);
  });

  it('never matches a missing or null attribute, even when negated', () => {
    expect(matchAttributeClause(clause('plan', 'in', ['pro']), ctx)).toBe(false);
    expect(matchAttributeClause(clause('plan', 'in', ['pro'], true), ctx)).toBe(false);
    expect(matchAttributeClause(clause('nothing', 'in', ['x'], true), ctx)).toBe(false);
    expect(matchAttributeClause(clause('constructor', 'in', ['x'], true), ctx)).toBe(false);
  });
});

describe('list attributes and negation', () => {
  const list = (values: ClauseValue[], negate?: boolean) => clause('groups', 'in', values, negate);

  it('negates to "no element matches"', () => {
    expect(matchAttributeClause(list(['admin'], true), ctx)).toBe(true);
    expect(matchAttributeClause(list(['beta'], true), ctx)).toBe(false);
    expect(matchAttributeClause(list(['admin', 'staff'], true), ctx)).toBe(false);
  });

  it('treats an empty list as present: it matches nothing, so the negation matches', () => {
    const empty: Context = { key: 'k', groups: [] };
    expect(matchAttributeClause(list(['beta']), empty)).toBe(false);
    expect(matchAttributeClause(list(['beta'], true), empty)).toBe(true);
  });

  it('ignores elements of the wrong type instead of coercing them', () => {
    const mixed: Context = { key: 'k', scores: [1, 'high', true, 7] };
    expect(matchAttributeClause(clause('scores', 'gt', [5]), mixed)).toBe(true);
    expect(matchAttributeClause(clause('scores', 'lt', [1]), mixed)).toBe(false);
    expect(matchAttributeClause(clause('scores', 'startsWith', ['hi']), mixed)).toBe(true);
    expect(matchAttributeClause(clause('scores', 'in', ['1']), mixed)).toBe(false);
  });
});

describe('semver clauses', () => {
  const at = (version: unknown): Context => ({ key: 'k', version: version as string });
  const semver = (op: AttributeOperator, value: string, negate?: boolean) =>
    clause('version', op, [value], negate);

  it('reads a leading v and a missing minor or patch on both sides', () => {
    expect(matchAttributeClause(semver('semverEq', '2.0.0'), at('v2'))).toBe(true);
    expect(matchAttributeClause(semver('semverEq', 'v2.4'), at('2.4.0'))).toBe(true);
    expect(matchAttributeClause(semver('semverGt', '2'), at('2.0.1'))).toBe(true);
    expect(matchAttributeClause(semver('semverLt', '2.10'), at('2.9.9'))).toBe(true);
  });

  it('ignores build metadata', () => {
    expect(matchAttributeClause(semver('semverEq', '1.0.0+b2'), at('1.0.0+b1'))).toBe(true);
    expect(matchAttributeClause(semver('semverLt', '1.0.1+a'), at('1.0.0+z'))).toBe(true);
  });

  it('orders a pre-release before its release', () => {
    expect(matchAttributeClause(semver('semverLt', '1.0.0'), at('1.0.0-rc.1'))).toBe(true);
    expect(matchAttributeClause(semver('semverGt', '1.0.0-rc.1'), at('1.0.0'))).toBe(true);
    expect(matchAttributeClause(semver('semverGt', '1.0.0'), at('1.0.0-rc.1'))).toBe(false);
    expect(matchAttributeClause(semver('semverLt', '1.0.0-rc.10'), at('1.0.0-rc.9'))).toBe(true);
  });

  it('does not match a value that is not a version, but its negation does', () => {
    for (const bad of ['next', '1.2.3.4', '01.2.3', 3, true]) {
      expect(matchAttributeClause(semver('semverLt', '2.0.0'), at(bad))).toBe(false);
      expect(matchAttributeClause(semver('semverLt', '2.0.0', true), at(bad))).toBe(true);
    }
  });

  it('matches a list of versions when any element satisfies the clause', () => {
    const versions: Context = { key: 'k', versions: ['1.0.0', 'junk', '3.1.0'] };
    expect(matchAttributeClause(clause('versions', 'semverGt', ['3.0.0']), versions)).toBe(true);
    expect(matchAttributeClause(clause('versions', 'semverGt', ['3.1.0']), versions)).toBe(false);
  });
});

describe('date clauses', () => {
  const at = (when: unknown): Context => ({ key: 'k', signedUp: when as string });
  const date = (op: AttributeOperator, value: string, negate?: boolean) =>
    clause('signedUp', op, [value], negate);
  const cutoff = '2027-01-04T09:00:00Z';

  it('compares instants, whatever offset either side is written in', () => {
    expect(matchAttributeClause(date('before', cutoff), at('2027-01-04T09:59:59+01:00'))).toBe(
      true,
    );
    expect(matchAttributeClause(date('before', cutoff), at('2027-01-04T10:00:00+01:00'))).toBe(
      false,
    );
    expect(matchAttributeClause(date('after', '2027-01-04T04:00:00-05:00'), at(cutoff))).toBe(
      false,
    );
    expect(matchAttributeClause(date('after', cutoff), at('2027-01-04T09:00:00.001Z'))).toBe(true);
  });

  it('is strict at the instant itself', () => {
    expect(matchAttributeClause(date('before', cutoff), at(cutoff))).toBe(false);
    expect(matchAttributeClause(date('after', cutoff), at(cutoff))).toBe(false);
  });

  it('reads a number attribute as milliseconds since the epoch', () => {
    const ms = Date.UTC(2027, 0, 4, 9);
    expect(matchAttributeClause(date('before', cutoff), at(ms - 1))).toBe(true);
    expect(matchAttributeClause(date('before', cutoff), at(ms))).toBe(false);
    expect(matchAttributeClause(date('after', cutoff), at(ms + 0.5))).toBe(true);
  });

  it('does not match a value that is not a timestamp, but its negation does', () => {
    for (const bad of [
      '2027-01-04',
      'Mon, 04 Jan 2027 09:00:00 GMT',
      '2027-02-29T00:00:00Z',
      true,
    ]) {
      expect(matchAttributeClause(date('before', '2030-01-01T00:00:00Z'), at(bad))).toBe(false);
      expect(matchAttributeClause(date('before', '2030-01-01T00:00:00Z', true), at(bad))).toBe(
        true,
      );
    }
  });

  it('does not match against a clause value that is not a timestamp', () => {
    expect(matchAttributeClause(date('after', 'yesterday'), at(cutoff))).toBe(false);
    expect(matchAttributeClause(clause('signedUp', 'after', [0]), at(cutoff))).toBe(false);
  });

  it('matches a list of timestamps when any element satisfies the clause', () => {
    const logins: Context = { key: 'k', logins: ['junk', '2026-12-01T00:00:00Z', 1e15] };
    expect(matchAttributeClause(clause('logins', 'before', ['2026-12-02T00:00:00Z']), logins)).toBe(
      true,
    );
    expect(matchAttributeClause(clause('logins', 'after', ['2027-01-01T00:00:00Z']), logins)).toBe(
      true,
    );
    expect(matchAttributeClause(clause('logins', 'before', ['2000-01-01T00:00:00Z']), logins)).toBe(
      false,
    );
  });
});

describe('window clauses', () => {
  const berlin = { name: 'Europe/Berlin', rule: 'CET-1CEST,M3.5.0,M10.5.0/3' };
  const office = (values: ClauseValue[], negate?: boolean): AttributeClause => ({
    ...clause('now', 'inWindow', values, negate),
    zone: berlin,
  });
  // Monday 4 January 2027 at 10:00 in Berlin, and the Saturday after.
  const monday = '2027-01-04T09:00:00Z';
  const saturday = Date.parse('2027-01-09T09:00:00Z');

  it('matches an instant in any of its windows, read in its zone', () => {
    const at = (now: ContextValue) => ({ key: 'k', now });
    expect(matchAttributeClause(office(['mon-fri 09:00-17:00']), at(monday))).toBe(true);
    expect(matchAttributeClause(office(['mon-fri 10:01-17:00']), at(monday))).toBe(false);
    expect(matchAttributeClause(office(['mon-fri 09:00-17:00']), at(saturday))).toBe(false);
    expect(
      matchAttributeClause(office(['mon-fri 09:00-17:00', 'sat 08:00-12:00']), at(saturday)),
    ).toBe(true);
    expect(matchAttributeClause(office(['mon-fri 09:00-17:00'], true), at(saturday))).toBe(true);
    expect(matchAttributeClause(office(['sat 08:00-12:00']), at([monday, saturday]))).toBe(true);
  });

  it('does not match an attribute that is not an instant, negated or not', () => {
    for (const now of ['2027-01-04', true, 'soon']) {
      const c = { key: 'k', now };
      expect(matchAttributeClause(office(['mon-sun 00:00-24:00']), c)).toBe(false);
      expect(matchAttributeClause(office(['mon-sun 00:00-24:00'], true), c)).toBe(true);
    }
    expect(matchAttributeClause(office(['mon-sun 00:00-24:00']), { key: 'k' })).toBe(false);
  });

  it('does not match with values or a zone that do not parse', () => {
    const c = { key: 'k', now: monday };
    expect(matchAttributeClause(office([3, 'every day']), c)).toBe(false);
    const bad: AttributeClause = {
      ...office(['mon-sun 00:00-24:00']),
      zone: { name: 'x', rule: '?' },
    };
    expect(matchAttributeClause(bad, c)).toBe(false);
    expect(matchAttributeClause(clause('now', 'inWindow', ['mon-sun 00:00-24:00']), c)).toBe(false);
  });

  it('is the only operator that takes a zone, and needs one that parses', () => {
    expect(clauseZoneProblem(office(['mon 09:00-17:00']))).toBeUndefined();
    expect(clauseZoneProblem(clause('a', 'equals', ['x']))).toBeUndefined();
    expect(clauseZoneProblem(clause('now', 'inWindow', ['mon 09:00-17:00']))).toEqual([
      ['zone'],
      'is required by "inWindow"',
    ]);
    expect(clauseZoneProblem({ ...clause('a', 'equals', ['x']), zone: berlin })).toEqual([
      ['zone'],
      'is only used by "inWindow"',
    ]);
    expect(
      clauseZoneProblem({ ...office(['mon 09:00-17:00']), zone: { name: 'b', rule: 'CET' } }),
    ).toEqual([
      ['zone', 'rule'],
      'must be a POSIX TZ rule such as "CET-1CEST,M3.5.0,M10.5.0/3", optionally followed by ";" and offset changes',
    ]);
  });

  it('reports window and zone problems at their paths', () => {
    const flag = validateFlag(
      booleanFlag('f', {
        rules: [
          {
            id: 'r',
            clauses: [
              { ...clause('now', 'inWindow', ['mon 9-5', 4]), zone: { name: 'z', rule: '' } },
            ],
            serve: { variant: 'on' },
          },
        ],
      }),
    );
    expect(flag.ok ? [] : flag.issues.map((i) => i.path)).toEqual([
      'rules[0].clauses[0].zone.rule',
    ]);
    const seg = validateSegment(
      segment('s', {
        rules: [{ id: 'r', clauses: [clause('now', 'inWindow', ['mon 9-5', 4])] }],
      }),
    );
    expect(seg.ok ? [] : seg.issues).toEqual([
      {
        path: 'rules[0].clauses[0].values[0]',
        message: 'must be a window such as "mon-fri 09:00-17:00"',
      },
      {
        path: 'rules[0].clauses[0].values[1]',
        message: 'must be a window such as "mon-fri 09:00-17:00"',
      },
      { path: 'rules[0].clauses[0].zone', message: 'is required by "inWindow"' },
    ]);
  });
});

describe('clauseValueProblems', () => {
  it.each<[AttributeClause, string[]]>([
    [clause('a', 'equals', ['x', 'y']), ['"equals" takes exactly one value']],
    [clause('a', 'in', ['x', 'y', 3]), []],
    [
      clause('a', 'contains', ['', 3]),
      ['0: must be a non-empty string', '1: must be a non-empty string'],
    ],
    [clause('a', 'matches', [5]), ['0: must be a pattern string']],
    [
      clause('a', 'matches', ['(a+)\\1']),
      ['0: invalid pattern: backreferences are not supported at position 4'],
    ],
    [clause('a', 'lt', ['5']), ['0: must be a number']],
    [clause('a', 'gte', [1, 2]), ['"gte" takes exactly one value']],
    [clause('a', 'semverLt', ['two']), ['0: must be a semantic version such as 2.4.0']],
    [clause('a', 'semverGt', ['2.0.0']), []],
    [clause('a', 'before', ['2027-01-04T09:00:00Z']), []],
    [
      clause('a', 'after', ['2027-01-04', 1_798_000_000_000]),
      [
        '"after" takes exactly one value',
        '0: must be an RFC 3339 timestamp such as 2027-01-04T09:00:00Z',
        '1: must be an RFC 3339 timestamp such as 2027-01-04T09:00:00Z',
      ],
    ],
  ])('%j', (c, expected) => {
    expect(clauseValueProblems(c).map(([i, m]) => (i === undefined ? m : `${i}: ${m}`))).toEqual(
      expected,
    );
  });

  it('is applied to flag rules and segment rules with paths', () => {
    const flag = validateFlag(
      booleanFlag('f', {
        rules: [
          {
            id: 'r',
            clauses: [
              { operator: 'inSegment', segments: ['s'] },
              clause('email', 'matches', ['(a+']),
            ],
            serve: { variant: 'on' },
          },
        ],
      }),
    );
    expect(flag.ok ? [] : flag.issues).toEqual([
      {
        path: 'rules[0].clauses[1].values[0]',
        message: 'invalid pattern: missing ")" at position 0',
      },
    ]);
    const seg = validateSegment(
      segment('s', { rules: [{ id: 'r', clauses: [clause('age', 'lt', [1, 2])] }] }),
    );
    expect(seg.ok ? [] : seg.issues).toEqual([
      { path: 'rules[0].clauses[0].values', message: '"lt" takes exactly one value' },
    ]);
  });
});
