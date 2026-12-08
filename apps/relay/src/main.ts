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
const relay = await startRelay(config, { logger });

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
