// A database of the workshop service's own, set up as its migration would.
import type { Sql } from 'postgres';
import { IDEMPOTENCY_KEY_TABLE_SQL, OPERATION_RUN_TABLE_SQL, createCommandRunner, type Caller, type CommandRunner, type FailureRecord, type Handler } from '../../src/index.ts';
import { handlers, workshopTables } from '../fixtures/workshop/service.ts';
import { ROLES, createTestDatabase, type TestDatabase } from './cluster.ts';
import { fixtureDefinition } from './definitions.ts';
import { memoryLog } from './fake-sql.ts';
import { newWireId } from './ids.ts';
import { KEY_TABLE_GRANT, RUN_TABLE_GRANT } from './notes-database.ts';

export interface WorkshopDatabase {
  readonly db: TestDatabase;
  readonly superuser: Sql;
  /** Every failure logged by the runners `start` gave. */
  readonly records: FailureRecord[];
  start(overrides?: Record<string, Handler>, sql?: Sql): Promise<CommandRunner>;
}

export async function createWorkshopDatabase(label: string): Promise<WorkshopDatabase> {
  const db = await createTestDatabase(label);
  await db.migrate([workshopTables(ROLES.service), IDEMPOTENCY_KEY_TABLE_SQL, KEY_TABLE_GRANT, OPERATION_RUN_TABLE_SQL, RUN_TABLE_GRANT].join('\n'));
  const pool = db.connect(ROLES.service);
  const { records, logFailure } = memoryLog();
  return {
    db,
    superuser: db.connect(ROLES.superuser),
    records,
    start: (overrides = {}, sql = pool) => createCommandRunner({ ...fixtureDefinition('workshop'), handlers: { ...handlers, ...overrides }, sql, logFailure }),
  };
}

/** A member of a workshop of their own. */
export function member(over: Partial<Caller> = {}): Caller {
  return { userId: newWireId(), tenantId: newWireId(), roles: ['MEMBER'], scopes: ['workshop:read', 'workshop:write'], ...over };
}
