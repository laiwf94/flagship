// The conformance cases through @flagship/edge in each runtime it targets:
// Node in process, and a self-contained bundle under Deno (with no
// permissions) and under workerd, the runtime behind Workers.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadCases } from '@flagship/conformance';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runAll, runCase, type Report } from '../test/conformance.js';
import { bundle } from './bundle.js';
import { REPORT_MARK } from './mark.js';

const cases = loadCases();
const bin = (name: string) => join(import.meta.dirname, '..', 'node_modules', '.bin', name);

/** What a run that evaluated every test and applied every patch reports. */
const clean = cases.map((c) => ({
  name: c.name,
  evaluations: c.tests.length,
  patches: c.patches?.length ?? 0,
  failures: [],
}));

function run(cmd: string, args: string[], cwd: string, env: Record<string, string> = {}) {
  return new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env } });
    let output = '';
    child.stdout.on('data', (d: Buffer) => (output += d.toString()));
    child.stderr.on('data', (d: Buffer) => (output += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, output });
    });
  });
}

function reportOf(output: string): Report {
  const line = output.split('\n').find((l) => l.includes(REPORT_MARK));
  if (line === undefined) throw new Error(`no report in the output:\n${output}`);
  return JSON.parse(line.slice(line.indexOf(REPORT_MARK) + REPORT_MARK.length)) as Report;
}

describe('the conformance cases', () => {
  it('include patches to stream, so the edge runs check checksums too', () => {
    expect(cases.length).toBeGreaterThanOrEqual(6);
    expect(clean.some((c) => c.patches > 0)).toBe(true);
  });
});

describe.each(cases)('conformance through @flagship/edge in Node: $name', (c) => {
  it('evaluates every test and verifies every patch', async () => {
    expect(await runCase(c)).toEqual(clean.find((x) => x.name === c.name));
  });
});

describe('conformance through @flagship/edge in other runtimes', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'flagship-edge-runtimes-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports a failing case as failing', async () => {
    const broken = structuredClone(cases[0]!);
    const t = broken.tests.find((x) => x.expect.reason !== 'ERROR')!;
    t.expect = { reason: 'ERROR', errorCode: 'FLAG_NOT_FOUND' };
    const report = await runAll('node', [broken]);
    expect(report.cases[0]?.failures).toEqual([
      expect.stringMatching(new RegExp(`^${t.name}: expected .*FLAG_NOT_FOUND`)),
    ]);
  });

  it('passes under Deno with no permissions', async () => {
    const b = await bundle(join(import.meta.dirname, 'deno.ts'), cases);
    writeFileSync(join(dir, 'deno.mjs'), b.code);
    const { code, output } = await run(
      bin('deno'),
      ['run', '--quiet', '--no-prompt', '--no-config', '--no-lock', 'deno.mjs'],
      dir,
      { DENO_DIR: join(dir, 'deno-cache'), DENO_NO_UPDATE_CHECK: '1', NO_COLOR: '1' },
    );
    expect(code, output).toBe(0);
    const report = reportOf(output);
    expect(report.runtime).toBe('deno');
    expect(report.cases).toEqual(clean);
  }, 60_000);

  it('passes under workerd', async () => {
    const b = await bundle(join(import.meta.dirname, 'worker.ts'), cases);
    writeFileSync(join(dir, 'worker.mjs'), b.code);
    writeFileSync(
      join(dir, 'config.capnp'),
      [
        'using Workerd = import "/workerd/workerd.capnp";',
        'const config :Workerd.Config = (services = [(name = "conformance", worker = .worker)]);',
        'const worker :Workerd.Worker = (',
        '  modules = [(name = "worker.mjs", esModule = embed "worker.mjs")],',
        '  compatibilityDate = "2026-11-01",',
        ');',
        '',
      ].join('\n'),
    );
    const { code, output } = await run(bin('workerd'), ['test', 'config.capnp'], dir);
    expect(code, output).toBe(0);
    expect(output).toMatch(/\[ PASS \] conformance\b/);
    const report = reportOf(output);
    expect(report.runtime).toBe('workerd');
    expect(report.cases).toEqual(clean);
  }, 60_000);
});
