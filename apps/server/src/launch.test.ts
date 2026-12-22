import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASYNC_CONTEXT_FRAME_FLAG } from '@flagship/telemetry';
import { describe, expect, it } from 'vitest';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (file: string) => readFileSync(path.join(REPO, file), 'utf8');

/**
 * Every way the server is started runs it on AsyncContextFrame, so tests,
 * benchmarks and the image all measure and ship the same runtime. Each entry
 * is the line that starts the server; it must carry the flag.
 */
const LAUNCHES: { file: string; starts: RegExp }[] = [
  // The server stage's CMD; the relay keeps no async context.
  { file: 'Dockerfile', starts: /^CMD \[.*"dist\/main\.js"\]$/m },
  { file: 'apps/server/package.json', starts: /"start": ".*dist\/main\.js"/ },
  {
    file: 'bench/fanout.mjs',
    starts: /spawn\(process\.execPath, \[.*'apps\/server\/dist\/main\.js'\]/,
  },
  {
    file: 'bench/scale/local.sh',
    starts: /exec node .*dist\/main\.js\n(?=\) >"\$LOGS\/server\.log")/,
  },
];

describe('starting the server', () => {
  it.each(LAUNCHES)('$file starts it on AsyncContextFrame', ({ file, starts }) => {
    const text = read(file);
    const lines = text.match(new RegExp(starts.source, `${starts.flags}g`)) ?? [];
    expect(lines.length, `no server start found in ${file}`).toBeGreaterThan(0);
    // The Dockerfile's relay stage starts dist/main.js too: only the last CMD is the server's.
    const line = file === 'Dockerfile' ? lines.at(-1) : lines[0];
    const flag = file === 'bench/fanout.mjs' ? 'CONTEXT_FRAME' : ASYNC_CONTEXT_FRAME_FLAG;
    expect(line).toContain(flag);
    if (flag === 'CONTEXT_FRAME') {
      expect(text).toContain(`const CONTEXT_FRAME = '${ASYNC_CONTEXT_FRAME_FLAG}';`);
    }
  });

  it('starts it on AsyncContextFrame for the end-to-end tests', () => {
    expect(read('e2e/global-setup.ts')).toMatch(
      new RegExp(`\\[\\s*'${ASYNC_CONTEXT_FRAME_FLAG}',\\s*'apps/server/dist/main\\.js'\\s*\\]`),
    );
  });

  it('runs the tests that keep trace context on AsyncContextFrame', () => {
    for (const config of [
      'apps/server/vitest.config.ts',
      'packages/streaming/vitest.config.ts',
      'packages/telemetry/vitest.config.ts',
    ]) {
      expect(read(config), config).toContain(`execArgv: ['${ASYNC_CONTEXT_FRAME_FLAG}']`);
    }
  });

  it('is the last CMD of the Dockerfile, the default target', () => {
    const stages = read('Dockerfile').match(/^FROM .* AS (\w+)$/gm) ?? [];
    expect(stages.at(-1)).toMatch(/ AS server$/);
  });
});
