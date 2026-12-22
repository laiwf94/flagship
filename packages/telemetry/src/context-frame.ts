/**
 * Whether this process keeps async context in AsyncContextFrame rather than
 * async_hooks.
 *
 * On Node 22, `AsyncLocalStorage` is built on async_hooks by default: once a
 * store is in use, every promise and async resource in the process runs a
 * hook, including each socket write of a fan-out to thousands of streams.
 * With `--experimental-async-context-frame` the context travels with the
 * continuation instead and nothing runs per resource. It is the default from
 * Node 24, where `--no-async-context-frame` turns it off.
 *
 * The answer comes from the process's flags (its own and NODE_OPTIONS), the
 * documented way to choose the implementation.
 */
export const ASYNC_CONTEXT_FRAME_FLAG = '--experimental-async-context-frame';

const DISABLE_FLAG = '--no-async-context-frame';
const DISABLE_EXPERIMENTAL_FLAG = '--no-experimental-async-context-frame';

export interface RuntimeFlags {
  /** The node flags the process started with, `process.execArgv`. */
  execArgv: readonly string[];
  /** `NODE_OPTIONS`, whose flags apply before `execArgv`. */
  nodeOptions: string | undefined;
  /** `process.versions.node`. */
  nodeVersion: string;
}

function currentFlags(): RuntimeFlags {
  return {
    execArgv: process.execArgv,
    nodeOptions: process.env.NODE_OPTIONS,
    nodeVersion: process.versions.node,
  };
}

export function asyncContextFrame(flags: RuntimeFlags = currentFlags()): boolean {
  const major = Number.parseInt(flags.nodeVersion, 10);
  let enabled = major >= 24;
  // NODE_OPTIONS is applied first and the command line after it, so the
  // last flag that says anything wins.
  const all = [...(flags.nodeOptions?.split(/\s+/) ?? []), ...flags.execArgv];
  for (const flag of all) {
    if (flag === ASYNC_CONTEXT_FRAME_FLAG) enabled = true;
    else if (flag === DISABLE_FLAG || flag === DISABLE_EXPERIMENTAL_FLAG) enabled = false;
  }
  return enabled;
}
