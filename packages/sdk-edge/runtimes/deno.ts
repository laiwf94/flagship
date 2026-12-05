// Bundled with the conformance cases and run as `deno run` with no
// permissions: the client talks only to the in-memory FakeServer.
import cases from 'flagship:cases';
import { runAll } from '../test/conformance.js';
import { REPORT_MARK } from './mark.js';

const report = await runAll('deno', cases);
// eslint-disable-next-line no-console -- the report is this program's output
console.log(REPORT_MARK + JSON.stringify(report));
