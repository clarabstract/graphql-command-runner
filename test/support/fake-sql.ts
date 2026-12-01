// A stand-in for a postgres.js pool, for tests that need no database: the
// startup wall check finds no gaps, and each transaction is recorded with how
// it ended.
import type { Sql } from 'postgres';

export interface FakeTransaction {
  mode: string;
  settings: unknown[];
  outcome: 'committed' | 'rolled back' | 'open';
}

export function fakeSql() {
  const transactions: FakeTransaction[] = [];
  const sql = {
    async unsafe() {
      return [];
    },
    async begin(mode: string, fn: (tx: unknown) => Promise<unknown>) {
      const record: FakeTransaction = { mode, settings: [], outcome: 'open' };
      transactions.push(record);
      let first = true;
      const tx = (_strings: TemplateStringsArray, ...values: unknown[]) => {
        if (first) record.settings = values;
        first = false;
        return Promise.resolve(Object.assign([], { count: 0 }));
      };
      try {
        const out = await fn(tx);
        record.outcome = 'committed';
        return out;
      } catch (error) {
        record.outcome = 'rolled back';
        throw error;
      }
    },
  };
  return { sql: sql as unknown as Sql, transactions };
}

/** A logger that keeps what it's given. */
export function memoryLogger() {
  const entries: { level: 'error' | 'warn'; message: string; details?: Record<string, unknown> }[] = [];
  return {
    entries,
    error(message: string, details?: Record<string, unknown>) {
      entries.push({ level: 'error', message, ...(details ? { details } : {}) });
    },
    warn(message: string, details?: Record<string, unknown>) {
      entries.push({ level: 'warn', message, ...(details ? { details } : {}) });
    },
  };
}
