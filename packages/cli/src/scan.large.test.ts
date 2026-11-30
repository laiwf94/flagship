import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CODE_REFERENCE_LIMITS, codeReferencesUploadSchema } from '@flagship/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scan } from './scan.js';

// The scanner on a generated repository of 100,000 source files: 500
// directories of 200 files each, about 1 KiB apiece, with a reference in
// every 97th file, plus an ignored dependency tree that must not be entered.
// The budget is 30 seconds for the scan itself, the time `flagship scan`
// adds to a CI job; generating the tree is not counted.

const FILES = 100_000;
const PER_DIR = 200;
const EVERY = 97;
const IGNORED = 5_000;
const BUDGET_MS = 30_000;
const KEYS = Array.from({ length: 200 }, (_, i) => `flag-${i}`);

let root: string;
let bytes = 0;
let generateMs = 0;

/** A plausible source file: imports, a function body, comments and one or two flag lookups. */
function source(i: number): string {
  const lines = [
    `import { helper${i % 13} } from '../lib/helper${i % 13}';`,
    `import type { Props } from './types';`,
    '',
    `/** Component ${i}: renders a list of items with a heading. */`,
    `export function Component${i}(props: Props): string {`,
    `  const items = props.items.filter((x) => x.visible && x.rank > ${i % 50});`,
    `  const heading = props.title ?? "Untitled ${i}";`,
    '  // Not a reference: flag-0 outside quotes, and "flag-0x" is another key.',
    `  const label = \`\${heading}: \${items.length} of \${props.items.length}\`;`,
  ];
  if (i % EVERY === 0) {
    lines.push(`  if (flags.get('${KEYS[i % KEYS.length]}')) return label.toUpperCase();`);
  }
  if (i % (EVERY * 10) === 0) lines.push(`  track("flag-1", { id: ${i} });`);
  lines.push(
    `  return items.map((x) => helper${i % 13}(x.name)).join(", ") + label;`,
    '}',
    '',
    ...Array.from({ length: 8 }, (_, n) => `// padding line ${n} keeps files near a kilobyte.`),
  );
  return `${lines.join('\n')}\n`;
}

beforeAll(() => {
  const started = performance.now();
  root = mkdtempSync(join(tmpdir(), 'flagship-scan-100k-'));
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n*.log\n');
  for (let d = 0; d < FILES / PER_DIR; d++) {
    const dir = join(root, 'src', `pkg${String(d).padStart(3, '0')}`);
    mkdirSync(dir, { recursive: true });
    for (let f = 0; f < PER_DIR; f++) {
      const i = d * PER_DIR + f;
      const text = source(i);
      bytes += Buffer.byteLength(text);
      writeFileSync(join(dir, `c${String(f).padStart(3, '0')}.ts`), text);
    }
  }
  // Ignored: a dependency tree full of references, and a log file.
  for (let d = 0; d < IGNORED / PER_DIR; d++) {
    const dir = join(root, 'node_modules', `dep${d}`);
    mkdirSync(dir, { recursive: true });
    for (let f = 0; f < PER_DIR; f++) writeFileSync(join(dir, `i${f}.js`), "'flag-0'\n");
  }
  writeFileSync(join(root, 'build.log'), "'flag-0'\n");
  generateMs = performance.now() - started;
}, 300_000);

// Deleting the tree takes about as long as writing it, so it gets the same budget; neither
// counts towards the scan's own limit.
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
}, 300_000);

describe('scanning a 100,000-file repository', () => {
  it(`finds every reference in under ${BUDGET_MS / 1000} seconds`, async () => {
    const started = performance.now();
    const r = await scan({ root, keys: KEYS, context: 1 });
    const ms = performance.now() - started;

    // Every reference, counted exactly, and nothing from ignored paths.
    const expected = new Map<string, number>();
    for (let i = 0; i < FILES; i += EVERY) {
      const key = KEYS[i % KEYS.length]!;
      expected.set(key, (expected.get(key) ?? 0) + 1);
    }
    for (let i = 0; i < FILES; i += EVERY * 10) expected.set('flag-1', expected.get('flag-1')! + 1);
    const counts = Object.fromEntries(Object.entries(r.references).map(([k, v]) => [k, v.count]));
    expect(counts).toEqual(Object.fromEntries([...expected].sort(([a], [b]) => (a < b ? -1 : 1))));
    expect(r.filesScanned).toBe(FILES + 1); // and the .gitignore itself
    expect(r.filesSkipped).toBe(0);
    expect(r.bytesScanned).toBe(bytes + Buffer.byteLength('node_modules/\n*.log\n'));
    const hunks = Object.values(r.references).reduce((n, e) => n + e.hunks.length, 0);
    // Each reference is in a hunk of its own: no file has two for one flag.
    expect(hunks + r.hunksDropped).toBe([...expected.values()].reduce((a, b) => a + b, 0));
    expect(hunks).toBeLessThanOrEqual(CODE_REFERENCE_LIMITS.hunksPerUpload);
    const upload = codeReferencesUploadSchema.safeParse({
      repository: 'generated',
      branch: 'main',
      filesScanned: r.filesScanned,
      references: r.references,
    });
    expect(upload.success, JSON.stringify(upload.error?.issues.slice(0, 3))).toBe(true);

    process.stdout.write(
      `scan of ${FILES.toLocaleString('en')} files (${(bytes / 2 ** 20).toFixed(1)} MiB) on ` +
        `${r.workers} of ${availableParallelism()} cores: ${Math.round(ms)} ms ` +
        `(generated in ${Math.round(generateMs)} ms)\n`,
    );
    expect(ms).toBeLessThan(BUDGET_MS);
  }, 120_000);
});
