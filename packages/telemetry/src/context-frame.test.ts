import { execFileSync } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, expect, it } from 'vitest';
import { ASYNC_CONTEXT_FRAME_FLAG, asyncContextFrame } from './context-frame.js';

const flags = (execArgv: string[], nodeOptions?: string, nodeVersion = '22.23.4') => ({
  execArgv,
  nodeOptions,
  nodeVersion,
});

/**
 * Node's async_hooks-based AsyncLocalStorage has a `_propagate` hook on its
 * prototype; the AsyncContextFrame one does not. Internal, so only tests look.
 */
const hookBased = (ctor: typeof AsyncLocalStorage) => '_propagate' in ctor.prototype;

describe('asyncContextFrame', () => {
  it('is off on Node 22 unless the flag is given', () => {
    expect(asyncContextFrame(flags([]))).toBe(false);
    expect(asyncContextFrame(flags([ASYNC_CONTEXT_FRAME_FLAG]))).toBe(true);
    expect(asyncContextFrame(flags(['--enable-source-maps'], ASYNC_CONTEXT_FRAME_FLAG))).toBe(true);
    expect(
      asyncContextFrame(flags([], `  --max-old-space-size=512   ${ASYNC_CONTEXT_FRAME_FLAG} `)),
    ).toBe(true);
  });

  it('lets the last flag win, with the command line after NODE_OPTIONS', () => {
    expect(
      asyncContextFrame(flags(['--no-experimental-async-context-frame'], ASYNC_CONTEXT_FRAME_FLAG)),
    ).toBe(false);
    expect(
      asyncContextFrame(flags([ASYNC_CONTEXT_FRAME_FLAG], '--no-experimental-async-context-frame')),
    ).toBe(true);
    expect(
      asyncContextFrame(
        flags([ASYNC_CONTEXT_FRAME_FLAG, '--no-experimental-async-context-frame'], undefined),
      ),
    ).toBe(false);
  });

  it('is on from Node 24 unless turned off', () => {
    expect(asyncContextFrame(flags([], undefined, '24.1.0'))).toBe(true);
    expect(asyncContextFrame(flags(['--no-async-context-frame'], undefined, '24.1.0'))).toBe(false);
    expect(asyncContextFrame(flags([], '--no-async-context-frame', '25.0.0'))).toBe(false);
  });

  it('runs these tests on AsyncContextFrame, as the server runs', () => {
    expect(asyncContextFrame()).toBe(true);
    expect(hookBased(AsyncLocalStorage)).toBe(false);
  });

  it('agrees with the implementation Node picks for each way of starting it', () => {
    const probe =
      "const { AsyncLocalStorage } = require('node:async_hooks');" +
      "process.stdout.write(String('_propagate' in AsyncLocalStorage.prototype))";
    const run = (execArgv: string[], nodeOptions: string | undefined) => {
      const { NODE_OPTIONS: _, ...env } = process.env;
      return execFileSync(process.execPath, [...execArgv, '-e', probe], {
        env: nodeOptions === undefined ? env : { ...env, NODE_OPTIONS: nodeOptions },
        encoding: 'utf8',
      });
    };
    const cases: [string[], string | undefined][] = [
      [[], undefined],
      [[ASYNC_CONTEXT_FRAME_FLAG], undefined],
      [[], ASYNC_CONTEXT_FRAME_FLAG],
      [['--no-experimental-async-context-frame'], ASYNC_CONTEXT_FRAME_FLAG],
    ];
    for (const [execArgv, nodeOptions] of cases) {
      const usesHooks = run(execArgv, nodeOptions) === 'true';
      expect(
        asyncContextFrame({ execArgv, nodeOptions, nodeVersion: process.versions.node }),
        `${execArgv.join(' ')} / NODE_OPTIONS=${nodeOptions ?? ''}`,
      ).toBe(!usesHooks);
    }
  });
});
