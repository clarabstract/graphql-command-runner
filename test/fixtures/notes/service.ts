// Handlers and table for the notes test service. Handlers never name the
// tenant: the table's default and its policy supply it.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TransactionSql } from 'postgres';
import { declaredError, newId, type Handler } from '../../../src/index.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SCHEMA_FILES = [path.join(here, 'framework.graphql'), path.join(here, 'schema.graphql')];

export function notesTable(serviceLogin: string): string {
  return `
CREATE TABLE note (
  tenant_id uuid NOT NULL DEFAULT current_setting('app.tenant_id')::uuid,
  id uuid NOT NULL,
  body text NOT NULL,
  colour text NOT NULL CHECK (colour IN ('red', 'blue')),
  author_id uuid NOT NULL DEFAULT current_setting('app.user_id')::uuid,
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT note_body_key UNIQUE (tenant_id, body)
);
ALTER TABLE note ENABLE ROW LEVEL SECURITY;
ALTER TABLE note FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON note AS RESTRICTIVE USING (tenant_id = current_setting('app.tenant_id')::uuid);
CREATE POLICY anyone_inside ON note USING (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON note TO ${serviceLogin};
`;
}

interface NoteRow {
  id: string;
  body: string;
  colour: string;
  author_id: string;
}

const toNote = (row: NoteRow) => ({ id: row.id, body: row.body, colour: row.colour.toUpperCase(), authorId: row.author_id });

async function insertNote(tx: TransactionSql, body: string, colour = 'RED') {
  const [row] = await tx<NoteRow[]>`
    insert into note (id, body, colour) values (${newId()}, ${body}, ${colour.toLowerCase()})
    on conflict do nothing
    returning id, body, colour, author_id`;
  return row;
}

export const handlers: Record<string, Handler> = {
  async notes({ tx }) {
    const rows = await tx<NoteRow[]>`select id, body, colour, author_id from note order by id`;
    return rows.map(toNote);
  },
  async note({ tx, args }) {
    const [row] = await tx<NoteRow[]>`select id, body, colour, author_id from note where id = ${args.id}`;
    return row ? toNote(row) : null;
  },
  async transactionSettings({ tx }) {
    const [row] = await tx`
      select current_setting('app.tenant_id') t, current_setting('app.user_id') u, current_setting('app.roles') r,
             current_setting('transaction_read_only') ro`;
    return { tenantId: row!.t, userId: row!.u, roles: row!.r, readOnly: row!.ro === 'on' };
  },
  async writeFromQuery({ tx, args }) {
    const row = await insertNote(tx, args.body);
    return row ? toNote(row) : null;
  },
  adminReport() {
    return 'all good';
  },
  echoIds({ args }) {
    return [...args.ids, args.pair?.first ?? '-', args.pair?.second ?? '-'];
  },
  async addNote({ tx, args }) {
    const row = await insertNote(tx, args.body, args.colour);
    if (row) return { note: toNote(row) };
    const [existing] = await tx<NoteRow[]>`select id, body, colour, author_id from note where body = ${args.body}`;
    return { note: null, errors: [declaredError('BodyTaken', { message: 'A note with that body exists.', note: toNote(existing!) })] };
  },
  async addNoteThenRefuse({ tx, args }) {
    const row = await insertNote(tx, args.body);
    return { note: null, errors: [declaredError('BodyTaken', { message: 'Refused after writing.', note: toNote(row!) })] };
  },
  async addNoteThenThrow({ tx, args }) {
    await insertNote(tx, args.body);
    throw new Error('secret internal detail: /srv/app/handler.ts line 42');
  },
  async addNoteBadResult({ tx, args }) {
    const row = await insertNote(tx, args.body);
    return { note: { ...toNote(row!), colour: 'GREEN' } };
  },
  async addNoteTwice({ tx, args }) {
    await tx`insert into note (id, body, colour) values (${newId()}, ${args.body}, 'red')`;
    await tx`insert into note (id, body, colour) values (${newId()}, ${args.body}, 'red')`;
    return { note: null };
  },
  async removeNote({ tx, args }) {
    const deleted = await tx`delete from note where id = ${args.id}`;
    if (deleted.count === 0) return { id: null, errors: [declaredError('NotFound', { message: 'No note has that ID.' })] };
    return { id: args.id };
  },
  async markNoteRead({ tx, args }) {
    const [row] = await tx`select id from note where id = ${args.id}`;
    if (!row) return { id: null, errors: [declaredError('NotFound', { message: 'No note has that ID.' })] };
    return { id: args.id };
  },
  // Through Postgres and back: the date comes back as postgres.js's JS Date,
  // the date-time as RFC 3339 text with microseconds, the decimal as numeric text.
  async scalarValues({ tx, args }) {
    const [row] = await tx`
      select ${args.day ?? null}::date as day,
             to_char(${args.at ?? null}::timestamptz at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at,
             ${args.amount ?? null}::numeric as amount`;
    return row ?? null;
  },
};
