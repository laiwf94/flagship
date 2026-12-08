const LEVELS = { debug: 20, info: 30, warn: 40, error: 50, silent: 100 } as const;
export type Level = keyof typeof LEVELS;

export interface Logger {
  debug(obj: object, msg: string): void;
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

function serialise(value: unknown): unknown {
  if (value instanceof Error) {
    return { type: value.name, message: value.message, stack: value.stack };
  }
  return value;
}

/** One JSON object per line, in the shape pino writes, without the dependency. */
export function createLogger(
  level: Level,
  write: (line: string) => void = (line) => {
    process.stdout.write(line);
  },
): Logger {
  const at = (name: Exclude<Level, 'silent'>) => (obj: object, msg: string) => {
    if (LEVELS[name] < LEVELS[level]) return;
    const fields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) fields[k] = serialise(v);
    write(`${JSON.stringify({ level: LEVELS[name], time: Date.now(), ...fields, msg })}\n`);
  };
  return { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}
