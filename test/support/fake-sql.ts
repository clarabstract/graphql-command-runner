// A stand-in for a postgres.js pool, for tests that need no database. It
// answers pg-tenant-guard's own queries the way Postgres would (the scope it
// sets reads back unchanged, no temporary tables, no wall gaps unless asked),
// and records each transaction with how it ended. Every other query returns
// no rows.
import type { Sql } from 'postgres';

export interface FakeTransaction {
  mode: string;
  /** The values pg-tenant-guard set: name, value, name, value, name, value. */
  settings: unknown[];
  outcome: 'committed' | 'rolled back' | 'open';
}

export interface FakeSqlOptions {
  /** Rows the startup wall check reports. */
  wallGaps?: { check_name: string; object: string; detail: string | null }[];
  /** Changes what the guard reads back at the end of the work, as if the work had changed the scope. */
  endState?: (state: Record<string, unknown>) => Record<string, unknown>;
}

export function fakeSql(options: FakeSqlOptions = {}) {
  const transactions: FakeTransaction[] = [];
  const sql = {
    async begin(mode: string, fn: (tx: unknown) => Promise<unknown>) {
      // Only tenant transactions are recorded, not the startup wall check's own.
      const record: FakeTransaction = { mode, settings: [], outcome: 'open' };
      let scope: Record<string, unknown> = {};
      const tx = (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join('?');
        if (text.includes('set_config') && text.includes('temp_relations')) {
          record.settings = values;
          transactions.push(record);
          scope = { tenant_id: values[1], user_id: values[3], roles: values[5], temp_relations: 0 };
          return Promise.resolve([{ ...scope }]);
        }
        return Promise.resolve(Object.assign([], { count: 0 }));
      };
      tx.unsafe = (text: string) => {
        if (text.includes('temp_relations')) {
          const state = { ...scope };
          return Promise.resolve([options.endState ? options.endState(state) : state]);
        }
        if (text.includes('check_name')) return Promise.resolve(options.wallGaps ?? []);
        return Promise.resolve([]);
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
