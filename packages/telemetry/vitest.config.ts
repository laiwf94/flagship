import { defineProject } from 'vitest/config';

export default defineProject({
  resolve: { conditions: ['@flagship/source'] },
  ssr: { noExternal: [/^@flagship\//], resolve: { conditions: ['@flagship/source'] } },
  // As the server runs: async context in AsyncContextFrame, not async_hooks.
  test: { name: 'telemetry', execArgv: ['--experimental-async-context-frame'] },
});
