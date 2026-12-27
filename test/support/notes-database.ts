// A database of the notes service's own, set up as its migration would.
import type { Sql } from 'postgres';
import {
  IDEMPOTENCY_KEY_TABLE_SQL,
  OPERATION_RUN_TABLE_SQL,
  createCommandRunner,
  type Caller,
  type CommandRunner,
  type CommandRunnerOptions,
  type FailureRecord,
  type Handler,
} from '../../src/index.ts';
import { handlers, notesTable } from '../fixtures/notes/service.ts';
import { ROLES, createTestDatabase, type TestDatabase } from './cluster.ts';
import { fixtureDefinition } from './definitions.ts';
import { memoryLog } from './fake-sql.ts';
import { newWireId } from './ids.ts';

export const KEY_TABLE_GRANT = `GRANT SELECT, INSERT, UPDATE ON idempotency_key TO ${ROLES.service};`;
export const RUN_TABLE_GRANT = `GRANT INSERT ON operation_run TO ${ROLES.service};`;
export const NOTES_MIGRATION = [notesTable(ROLES.service), IDEMPOTENCY_KEY_TABLE_SQL, KEY_TABLE_GRANT, OPERATION_RUN_TABLE_SQL, RUN_TABLE_GRANT].join('\n');

export interface NotesDatabase {
  readonly db: TestDatabase;
  /** The service's pool. */
  readonly sql: Sql;
  readonly superuser: Sql;
  /** Every failure logged by the runners `start` gave. */
  readonly records: FailureRecord[];
  /** Starts the notes service, with some of its handlers replaced. */
  start(overrides?: Record<string, Handler>, options?: Partial<CommandRunnerOptions>): Promise<CommandRunner>;
  /** How many notes with this body are in the database, whoever's they are. */
  stored(body: string): Promise<number>;
}

/** Creates one. `migration` runs as the table owner, in place of the service's own. */
export async function createNotesDatabase(label: string, migration = NOTES_MIGRATION): Promise<NotesDatabase> {
  const db = await createTestDatabase(label);
  await db.migrate(migration);
  const sql = db.connect(ROLES.service);
  const superuser = db.connect(ROLES.superuser);
  const { records, logFailure } = memoryLog();
  return {
    db,
    sql,
    superuser,
    records,
    start: (overrides = {}, options = {}) =>
      createCommandRunner({ ...fixtureDefinition('notes'), handlers: { ...handlers, ...overrides }, sql, logFailure, ...options }),
    stored: async (body) => (await superuser`select count(*)::int as n from note where body = ${body}`)[0]!['n'] as number,
  };
}

/** Someone new, in a tenant of their own, with the admin scope, so that every role they're given counts. */
export function someone(): Caller {
  return { userId: newWireId(), tenantId: newWireId(), roles: ['MEMBER'], scopes: ['notes:read', 'notes:write', 'notes:admin'] };
}
