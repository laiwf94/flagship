import type { Tracer } from '@flagship/telemetry';
import type { Logger } from 'pino';
import { buildApp, type App } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { createDatabase, migrate, type Db } from '../src/db/database.js';
import { createLogger } from '../src/log.js';
import { createTestDatabase } from './db.js';

export interface TestApp {
  app: App;
  db: Db;
  url: string;
  config: Config;
  logs: string[];
  logger: Logger;
  close: () => Promise<void>;
}

/** A migrated database of its own and an app on top of it, with captured logs. */
export async function testApp(
  overrides: Partial<Config> = {},
  extra: { now?: () => Date; tracer?: Tracer } = {},
): Promise<TestApp> {
  const { url, drop } = await createTestDatabase();
  const { db } = createDatabase({
    url,
    maxConnections: 10,
    ...(extra.tracer ? { tracer: extra.tracer } : {}),
  });
  await migrate(db);
  const logs: string[] = [];
  const logger = createLogger('info', {
    write: (line: string) => {
      logs.push(line);
    },
  });
  const config = {
    ...loadConfig({ FLAGSHIP_DATABASE_URL: url }),
    // A test clock runs years ahead of the database's, which stamps audit and
    // event rows: the hourly retention turn would drop the very months a test
    // just wrote to. Tests of retention pass their own policies.
    ...(extra.now ? { retentionDays: { exposures: 0, events: 0, audit: 0 } } : {}),
    ...overrides,
  };
  const app = await buildApp({
    config,
    db,
    logger,
    ...(extra.now ? { now: extra.now } : {}),
    ...(extra.tracer ? { tracer: extra.tracer } : {}),
  });
  return {
    app,
    db,
    url,
    config,
    logs,
    logger,
    close: async () => {
      await app.close();
      await db.destroy();
      await drop();
    },
  };
}
