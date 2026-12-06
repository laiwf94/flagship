// Bundles worker.ts the way a Workers deploy would (one ES module, every
// dependency inlined) and serves it with workerd, the open-source runtime
// behind Cloudflare Workers, on PORT (8787).
//
//   FLAGSHIP_SDK_KEY=fss_... FLAGSHIP_URL=http://localhost:8080 node serve.ts
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rolldown } from 'rolldown';

const here = import.meta.dirname;
const port = Number(process.env.PORT ?? 8787);
const env = {
  FLAGSHIP_SDK_KEY: process.env.FLAGSHIP_SDK_KEY ?? '',
  FLAGSHIP_URL: process.env.FLAGSHIP_URL ?? 'http://localhost:8080',
  FLAGSHIP_MAX_AGE_MS: process.env.FLAGSHIP_MAX_AGE_MS ?? '',
};

const build = await rolldown({
  input: join(here, 'worker.ts'),
  platform: 'neutral',
  resolve: { conditionNames: ['@flagship/source', 'import', 'default'] },
});
const { output } = await build.generate({ format: 'esm', minify: true });
await build.close();
const [chunk] = output;
if (output.length !== 1 || chunk.imports.length > 0 || chunk.dynamicImports.length > 0) {
  throw new Error('expected one self-contained chunk');
}

const dir = mkdtempSync(join(tmpdir(), 'flagship-edge-example-'));
writeFileSync(join(dir, 'worker.mjs'), chunk.code);
const text = (name: string, value: string) =>
  `(name = ${JSON.stringify(name)}, text = ${JSON.stringify(value)})`;
writeFileSync(
  join(dir, 'config.capnp'),
  [
    'using Workerd = import "/workerd/workerd.capnp";',
    'const config :Workerd.Config = (',
    '  services = [',
    '    (name = "main", worker = .worker),',
    // workerd only reaches public addresses unless told otherwise; the demo's server is local.
    '    (name = "internet", network = (allow = ["public", "private", "local"])),',
    '  ],',
    `  sockets = [(name = "http", address = "127.0.0.1:${port}", http = (), service = "main")],`,
    ');',
    'const worker :Workerd.Worker = (',
    '  modules = [(name = "worker.mjs", esModule = embed "worker.mjs")],',
    '  compatibilityDate = "2026-11-01",',
    `  bindings = [${Object.entries(env)
      .map(([k, v]) => text(k, v))
      .join(', ')}],`,
    '  globalOutbound = "internet",',
    ');',
    '',
  ].join('\n'),
);

console.log(
  `[edge] worker bundled: ${chunk.code.length} bytes; workerd on http://127.0.0.1:${port}`,
);
const child = spawn(
  join(here, 'node_modules', '.bin', 'workerd'),
  ['serve', 'config.capnp', '--verbose'],
  { cwd: dir, stdio: 'inherit' },
);
const stop = () => child.kill('SIGTERM');
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
child.on('exit', (code) => {
  rmSync(dir, { recursive: true, force: true });
  process.exit(code ?? 0);
});
