import { bundleCli } from './bundle.js';

process.exitCode = await bundleCli(process.argv.slice(2), process.env, {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
});
