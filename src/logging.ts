// The one logger shape the runner, the surfaces and the host write to, and
// what they log about something thrown.

export interface Logger {
  error(message: string, details?: Record<string, unknown>): void;
  warn(message: string, details?: Record<string, unknown>): void;
}

/** The logger used when none is given: `console.error` and `console.warn`. */
export const consoleLogger: Logger = Object.freeze({
  error: (message: string, details?: Record<string, unknown>) => console.error(message, details ?? ''),
  warn: (message: string, details?: Record<string, unknown>) => console.warn(message, details ?? ''),
});

/**
 * `logger`, made safe to call from anywhere: a log line that throws is
 * dropped instead of failing the request that wrote it.
 */
export function neverThrowingLogger(logger: Logger): Logger {
  const call = (write: Logger['error'], message: string, details?: Record<string, unknown>) => {
    try {
      write.call(logger, message, details);
    } catch {
      // Nothing better to do with a log line that can't be written.
    }
  };
  return {
    error: (message, details) => call(logger.error, message, details),
    warn: (message, details) => call(logger.warn, message, details),
  };
}

/**
 * What to log about something thrown: its name, message and stack, the
 * fields a postgres.js error carries, and its cause, the same way. Enough to
 * find the cause; never sent to a caller.
 */
export function errorDetails(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { error };
  const out: Record<string, unknown> = { name: error.name, message: error.message, stack: error.stack };
  for (const key of ['code', 'detail', 'hint', 'constraint_name', 'table_name', 'column_name', 'schema_name', 'where', 'query']) {
    const v = (error as unknown as Record<string, unknown>)[key];
    if (v !== undefined) out[key] = v;
  }
  if (error.cause !== undefined) out['cause'] = errorDetails(error.cause);
  return out;
}
