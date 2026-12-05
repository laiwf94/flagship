// Bundled with the conformance cases and run by `workerd test`, which calls
// the test handler of every worker in the config.
import cases from 'flagship:cases';
import { runAll } from '../test/conformance.js';
import { REPORT_MARK } from './mark.js';

export default {
  async test(): Promise<void> {
    const report = await runAll('workerd', cases);
    // eslint-disable-next-line no-console -- the report is this worker's output
    console.log(REPORT_MARK + JSON.stringify(report));
    const failed = report.cases.filter((c) => c.failures.length > 0).map((c) => c.name);
    if (failed.length > 0) throw new Error(`conformance failed: ${failed.join(', ')}`);
  },
};
