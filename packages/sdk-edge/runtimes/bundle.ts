// Bundles @flagship/edge the way an application's bundler would: one
// minified ES module with every dependency inlined and nothing left to import.

import { gzipSync } from 'node:zlib';
import type { ConformanceCase } from '@flagship/conformance/compare';
import { rolldown, type Plugin } from 'rolldown';

export interface Bundle {
  code: string;
  bytes: number;
  gzipBytes: number;
}

const CASES_ID = '\0flagship:cases';

/** Serves `flagship:cases`. The data goes through JSON.parse so keys such as __proto__ stay plain keys. */
function casesPlugin(cases: ConformanceCase[]): Plugin {
  return {
    name: 'flagship-cases',
    resolveId: (id) => (id === 'flagship:cases' ? CASES_ID : null),
    load: (id) =>
      id === CASES_ID
        ? `export default JSON.parse(${JSON.stringify(JSON.stringify(cases))});`
        : null,
  };
}

export async function bundle(input: string, cases?: ConformanceCase[]): Promise<Bundle> {
  const warnings: string[] = [];
  const build = await rolldown({
    input,
    // No Node or browser assumptions: what workerd and Deno both provide.
    platform: 'neutral',
    resolve: { conditionNames: ['@flagship/source', 'import', 'default'] },
    plugins: cases === undefined ? [] : [casesPlugin(cases)],
    onLog: (level, log) => {
      if (level === 'warn') warnings.push(log.message);
    },
  });
  try {
    const { output } = await build.generate({ format: 'esm', minify: true });
    // An unresolved import is a warning that leaves the import in place.
    if (warnings.length > 0) throw new Error(`bundling ${input}:\n${warnings.join('\n')}`);
    const chunks = output.filter((o) => o.type === 'chunk');
    const [chunk] = chunks;
    if (chunk === undefined || chunks.length !== 1) throw new Error('expected one chunk');
    if (chunk.imports.length > 0 || chunk.dynamicImports.length > 0) {
      throw new Error(
        `the bundle still imports ${[...chunk.imports, ...chunk.dynamicImports].join(', ')}`,
      );
    }
    const bytes = Buffer.byteLength(chunk.code);
    return { code: chunk.code, bytes, gzipBytes: gzipSync(chunk.code).length };
  } finally {
    await build.close();
  }
}
