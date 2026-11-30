import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as evaluator from './evaluator.js';
import * as core from './index.js';

const here = dirname(fileURLToPath(import.meta.url));

/** Modules a file imports at run time: `import type` and `export type` lines are erased. */
function runtimeImports(file: string): string[] {
  const text = readFileSync(join(here, file), 'utf8');
  const out: string[] = [];
  for (const m of text.matchAll(/^(?:import|export)\s+(type\s+)?[^;]*?from\s+'([^']+)';/gms)) {
    if (m[1] === undefined) out.push(m[2] as string);
  }
  return out;
}

describe('@flagship/core/evaluator', () => {
  it('reaches no module that imports zod', () => {
    const seen = new Set<string>();
    const visit = (file: string, via: string[]): void => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const spec of runtimeImports(file)) {
        expect({ spec, via: [...via, file] }).not.toEqual(
          expect.objectContaining({ spec: expect.stringMatching(/^zod/) }),
        );
        if (spec.startsWith('./')) visit(spec.slice(2).replace(/\.js$/, '.ts'), [...via, file]);
      }
    };
    visit('evaluator.ts', []);
    expect(seen).not.toContain('model.ts');
    expect(seen).toContain('shape.ts');
    expect(seen).toContain('evaluate.ts');
  });

  it('exports the same functions as the main entry', () => {
    for (const [name, value] of Object.entries(evaluator)) {
      expect(core[name as keyof typeof core], name).toBe(value);
    }
  });

  it('sees through type-only imports when walking the graph', () => {
    expect(runtimeImports('validate.ts')).not.toContain('zod');
    expect(runtimeImports('model.ts')).toContain('zod');
  });
});
