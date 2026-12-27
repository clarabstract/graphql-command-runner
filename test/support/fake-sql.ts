// A stand-in for a postgres.js pool, for tests that need no database. It
// answers pg-tenant-guard's own queries the way Postgres would (the scope it
// sets reads back unchanged, the same transaction throughout, nothing left on
// the connection, no wall gaps unless asked), and records each tenant
// transaction with how it ended. A query on the pool itself is the runner's
// startup check, which finds every table as it should be. A mutation's
// `operation_run` row counts as added and is kept in `runs`. Every other query
// returns no rows, so a call with an idempotency key, and an edit that is
// meant to find its record, need a real database.
//
// It tells the guard's queries apart by the names they hold rather than by
// their whole text, so most rewording in the guard doesn't break it: the wall
// check's query returns `check_name`, its version query reads
// `server_version_num`, the opening query sets `app.tenant_id`, and the
// closing one reads `held_cursors`.
import type { Sql } from 'postgres';
import type { FailureRecord } from '../../src/index.ts';

export interface FakeTransaction {
  mode: string;
  /** What pg-tenant-guard set for the transaction, as it sent it. */
  settings: { searchPath: unknown; tenantId: unknown; userId: unknown; roles: unknown };
  outcome: 'committed' | 'rolled back' | 'open';
}

export interface FakeSqlOptions {
  /** Rows the startup wall check reports. */
  wallGaps?: { check_name: string; object: string; detail: string | null }[];
  /** Changes what the guard reads back at the end of the work, as if the work had changed the scope. */
  endState?: (state: Record<string, unknown>) => Record<string, unknown>;
  /** The columns of what the runner's look at a table finds, over what it should be. `undefined` for no such table. */
  tables?: { readonly [table: string]: { readonly [column: string]: string | null } | undefined };
  /** Rights the login has on the `operation_run` table beyond adding to it. */
  otherRights?: string[];
  /** Whether the login can read and lock the versions of a table. */
  versionsUsable?: boolean;
  /** Called for the runner's `ROLLBACK TO SAVEPOINT`. What it throws is what the statement fails with. */
  onRollbackToSavepoint?: () => void;
}

// What `findTable` reads of the runner's own tables, as its SQL makes them, and of any other.
const TABLE = { oid: '1', home: 'public', ordinary: 'true', columns: '', key: 'tenant_id, id', open: 'true', rights: 'SELECT INSERT UPDATE' };
const TABLES: { readonly [table: string]: { readonly [column: string]: string } } = {
  idempotency_key: { columns: 'hash text true, key text true, result text false, tenant_id uuid true, user_id uuid true', key: 'tenant_id, user_id, key' },
  operation_run: {
    columns: 'id uuid true, operation text true, ran_at timestamp with time zone true, records jsonb true, roles text[] true, tenant_id uuid true, user_id uuid true',
    rights: 'INSERT',
  },
};

/** The values of one `operation_run` row, in the runner's order: tenant, id, user, roles, operation, records. */
export type FakeRun = readonly unknown[];

/** When every transaction says it started. */
const STARTED = '1764633600.123456';

export function fakeSql(options: FakeSqlOptions = {}) {
  const transactions: FakeTransaction[] = [];
  const runs: FakeRun[] = [];
  // Queries on the pool itself: only the runner's startup check.
  const pool = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?');
    if (text.includes('as usable')) return Promise.resolve([{ usable: String(options.versionsUsable ?? true) }]);
    if (text.includes('with role as')) return Promise.resolve((options.otherRights ?? []).map((name) => ({ name })));
    const name = values[1] as string;
    const changed = options.tables && name in options.tables ? options.tables[name] : {};
    return Promise.resolve(changed ? [{ ...TABLE, ...TABLES[name], ...changed }] : []);
  };
  const sql = Object.assign(pool, {
    async begin(mode: string, fn: (tx: unknown) => Promise<unknown>) {
      // Only tenant transactions are recorded, not the startup wall check's own.
      let record: FakeTransaction | undefined;
      // Handlers' own queries, and the row for who ran what.
      const tx = (strings: TemplateStringsArray, ...values: unknown[]) => {
        const isRun = strings[0]!.includes('insert into operation_run');
        if (isRun) runs.push(values);
        return Promise.resolve(Object.assign([], { count: isRun ? 1 : 0 }));
      };
      tx.unsafe = async (text: string, values: unknown[] = []): Promise<unknown[]> => {
        if (text.startsWith('ROLLBACK TO SAVEPOINT')) options.onRollbackToSavepoint?.();
        if (text.includes('check_name')) return options.wallGaps ?? [];
        if (text.includes('server_version_num')) return [{ num: 180000, version: '18.0', login: 'service_login' }];
        if (text.includes("set_config('app.tenant_id'")) {
          const [searchPath, tenantId, userId, roles] = values;
          record = { mode, settings: { searchPath, tenantId, userId, roles }, outcome: 'open' };
          transactions.push(record);
          return [{ xact_start: STARTED }];
        }
        if (record && text.includes('held_cursors')) {
          const { tenantId, userId, roles } = record.settings;
          const state = { tenant_id: tenantId, user_id: userId, roles, xact_start: STARTED, temp_tables: 0, held_cursors: 0 };
          return [options.endState ? options.endState(state) : state];
        }
        return [];
      };
      try {
        const out = await fn(tx);
        if (record) record.outcome = 'committed';
        return out;
      } catch (error) {
        if (record) record.outcome = 'rolled back';
        throw error;
      }
    },
  });
  return { sql: sql as unknown as Sql, transactions, runs };
}

/** A `logFailure` that keeps the records it's given. */
export function memoryLog() {
  const records: FailureRecord[] = [];
  return { records, logFailure: (record: FailureRecord) => void records.push(record) };
}
