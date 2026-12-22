/**
 * The exporter thread's entry point: started by ThreadedOtlpExporter with
 * its setup as workerData.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { serveExports, type ExportThreadSetup } from './export-thread.js';

if (parentPort !== null) {
  serveExports(parentPort, workerData as ExportThreadSetup);
}
