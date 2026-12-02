// A stand-in for a postgres.js pool, for tests that need no database. It
// answers pg-tenant-guard's own queries the way Postgres would (the scope it
// sets reads back unchanged, the same transaction throughout, nothing left on
// the connection, no wall gaps unless asked), and records each tenant
// transaction with how it ended. Every other query returns no rows.
//
// It tells the guard's queries apart by what they carry rather than by their
// text, so a rewording in the guard doesn't break it: the wall check's query
// is the one that returns `check_name`, and its version query the one that
// reads `server_version_num`; the opening query is the one sent with the
// guard's setting names as values; every other query the guard sends itself
// (through `tx.unsafe`) reads the state back, and gets the scope as set, with
// every column the guard reads (no temporary schema, so the guard sends no
// count of temporary objects).
import type { Sql } from 'postgres';
import { SETTINGS } from 'pg-tenant-guard';

export interface FakeTransaction {
  mode: string;
  /** The values pg-tenant-guard set: name, value, name, value, name, value. */
  settings: unknown[];
  /** The search_path the guard pinned. */
  searchPath: unknown;
  outcome: 'committed' | 'rolled back' | 'open';
}

export interface FakeSqlOptions {
  /** Rows the startup wall check reports. */
  wallGaps?: { check_name: string; object: string; detail: string | null }[];
  /** Changes what the guard reads back at the end of the work, as if the work had changed the scope. */
  endState?: (state: Record<string, unknown>) => Record<string, unknown>;
}

const isOpening = (values: readonly unknown[]) =>
  values[0] === SETTINGS.tenantId && values[2] === SETTINGS.userId && values[4] === SETTINGS.roles;

export function fakeSql(options: FakeSqlOptions = {}) {
  const transactions: FakeTransaction[] = [];
  const sql = {
    async begin(mode: string, fn: (tx: unknown) => Promise<unknown>) {
      // Only tenant transactions are recorded, not the startup wall check's own.
      const record: FakeTransaction = { mode, settings: [], searchPath: undefined, outcome: 'open' };
      let scope: Record<string, unknown> | undefined;
      // Handlers' own queries, and the wall check's set_config of its search_path.
      const tx = (strings: TemplateStringsArray, ..._values: unknown[]) =>
        strings.join('').includes('server_version_num')
          ? Promise.resolve([{ num: 180000, version: '18.0' }])
          : Promise.resolve(Object.assign([], { count: 0 }));
      tx.unsafe = (text: string, values: unknown[] = []) => {
        if (text.includes('check_name')) return Promise.resolve(options.wallGaps ?? []);
        if (!scope && isOpening(values)) {
          record.settings = values.slice(0, 6);
          record.searchPath = values[6];
          transactions.push(record);
          scope = {
            tenant_id: values[1],
            user_id: values[3],
            roles: values[5],
            search_path: values[6],
            session_tenant_id: null,
            session_user_id: null,
            session_roles: null,
            db_role: 'service',
            login: 'service',
            read_only: mode === 'read only' ? 'on' : 'off',
            xact_start: '1764633600.123456',
            temp_schema: false,
            held_cursors: 0,
          };
          return Promise.resolve([{ ...scope }]);
        }
        if (scope) {
          const state = { ...scope };
          return Promise.resolve([options.endState ? options.endState(state) : state]);
        }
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
