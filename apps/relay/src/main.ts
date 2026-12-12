import { BundleError } from './bundle.js';
import { ConfigError, loadConfig } from './config.js';
import { createLogger } from './log.js';
import { startRelay } from './relay.js';

let config;
try {
  config = loadConfig(process.env);
} catch (err) {
  if (err instanceof ConfigError) {
    process.stderr.write(`${err.message}\n`);
    process.exit(2);
  }
  throw err;
}
const logger = createLogger(config.logLevel);
let relay;
try {
  relay = await startRelay(config, { logger });
} catch (err) {
  if (err instanceof BundleError) {
    process.stderr.write(`the relay will not start from its offline bundle: ${err.message}\n`);
    process.exit(2);
  }
  throw err;
}

let stopping = false;
const stop = (signal: string) => {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'relay shutting down');
  relay.close().then(
    () => process.exit(0),
    (err: unknown) => {
      logger.error({ err }, 'relay shutdown failed');
      process.exit(1);
    },
  );
};
process.on('SIGTERM', () => {
  stop('SIGTERM');
});
process.on('SIGINT', () => {
  stop('SIGINT');
});
