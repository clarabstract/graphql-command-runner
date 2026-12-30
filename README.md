# graphql-command-runner

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed.** Written by Claude, an AI coding agent,
> in unattended sessions from a brief; no human has read the code. It has
> unit tests and tests against a real PostgreSQL 18, but treat it as
> unaudited. Details in [AI-DECLARATION.md](AI-DECLARATION.md).

You give it a service's GraphQL schema, entity specs and one handler per
query or mutation. It checks them, checks your database, and gives you a
runner. Its `execute` takes a GraphQL document and a caller, checks scope,
roles and arguments, runs the handler in one tenant-scoped Postgres
transaction (through pg-tenant-guard), and returns how the call ended. The
transaction commits only when the call succeeded. An edit based on an
outdated copy of a record is refused, and each mutation that succeeds is
recorded with who ran it.

The runner speaks no protocol and reads no HTTP. Whatever sits in front of it
(GraphQL, REST, MCP, ...) authenticates the request, builds a `Caller`, calls
`execute` and sends back the result.

The schema follows the
[operation spec format](https://github.com/clarabstract/spec-component/blob/v0.7/references/operation-spec-format.md).
The runner adds the
[framework declarations](https://github.com/clarabstract/spec-component/blob/v0.7/references/framework-declarations.graphql)
(`@allow`, `@effect`, `@spec`, `Error`, `NotFound`) and `@chat`,
`@notNewValue` and `RecordVersion`, so your schema text must not repeat
them. Entity specs follow the
[entity spec format](https://github.com/clarabstract/spec-component/blob/v0.7/references/entity-spec-format.md).

Requirements: Node.js 22.15 or later, and PostgreSQL 15 or later, which the
startup check enforces through pg-tenant-guard. The service's login must have two
timeouts set, which the runner doesn't check. They are the only limit on a
handler's work:

```sql
ALTER ROLE <login> SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE <login> SET statement_timeout = '60s'; -- at least the service's request timeout
```

Types and rules are documented in the package's `.d.ts` files (start at
`dist/index.d.ts`). This README is the short version. Where the two differ,
the type documentation wins.

## Example

A service that keeps notes. `schema.graphql`:

```graphql
"""A service that keeps short notes for a household."""
schema {
  query: Query
  mutation: Mutation
}

enum Role {
  MEMBER @chat
  ADMIN
}

type Note @spec(path: "entities.note") {
  id: ID!
  body: String!
  authorId: ID!
}

type Query {
  """Every note in the caller's tenant."""
  notes: [Note!]! @allow(roles: [MEMBER, ADMIN])

  """One note, or null when no note in the caller's tenant has that ID."""
  note(id: ID!): Note @allow(roles: [MEMBER, ADMIN])
}

type Mutation {
  """Adds a note. Refused if the tenant already has a note with that body."""
  addNote(body: String!): AddNotePayload!
    @effect(kind: WRITE)
    @allow(roles: [MEMBER])
}

type AddNotePayload {
  note: Note
  errors: [AddNoteError!]!
}

union AddNoteError = BodyTaken

"""The tenant already has a note with exactly this body."""
type BodyTaken implements Error {
  message: String!
  note: Note!
}
```

`entities/note.yaml`:

```yaml
format: https://github.com/clarabstract/spec-component/blob/v0.7/references/entity-spec-format.md
entity: note
description: A short text kept by one household.
identity:
  same-when: Two notes are the same when they have the same {properties.body}.
  referred-to-as: By its text, such as "Buy milk".
label: "{properties.body}"
properties:
  body:
    type: long-text
    required: true
    sensitivity: personal
    sensitivity-category: contact
  author-id:
    meaning: the user who wrote it
    type: short-text
    set-by: system
```

`@chat` lets `MEMBER` count for a caller who doesn't have the service's admin
scope (see "Scopes and roles").

Database setup, run once by the deployment as the role that owns the tables.
The table's policies take the tenant from `app.tenant_id`, which the runner
sets for each transaction. In this example one script makes the service's own
table too. Whatever makes that one, the runner's two tables (`idempotency_key`
and `operation_run`) and the login's grants on them are the deployment
setup's, not the service's own migrations'.

The service's login must not own the tables, and must not be able to create
temporary tables, which Postgres lets every login do by default. The database's
owner or a superuser takes that back once, or the startup check refuses:
`REVOKE TEMPORARY ON DATABASE <database> FROM PUBLIC`.

```ts
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import {
  BadInputError,
  IDEMPOTENCY_KEY_TABLE_SQL,
  OPERATION_RUN_TABLE_SQL,
  createCommandRunner,
  newId,
  type ExecuteResult,
  type Handler,
} from 'graphql-command-runner';

const login = 'notes_service';

const setup = `
SET search_path = public;

CREATE TABLE note (
  tenant_id uuid NOT NULL DEFAULT current_setting('app.tenant_id')::uuid,
  id uuid NOT NULL,
  body text NOT NULL,
  author_id uuid NOT NULL DEFAULT current_setting('app.user_id')::uuid,
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT note_body_key UNIQUE (tenant_id, body)
);
ALTER TABLE note ENABLE ROW LEVEL SECURITY;
ALTER TABLE note FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON note AS RESTRICTIVE
  USING (tenant_id = current_setting('app.tenant_id')::uuid);
CREATE POLICY anyone_inside ON note USING (true);
GRANT SELECT, INSERT ON note TO ${login};

${IDEMPOTENCY_KEY_TABLE_SQL}
GRANT SELECT, INSERT, UPDATE ON idempotency_key TO ${login};

${OPERATION_RUN_TABLE_SQL}
GRANT INSERT ON operation_run TO ${login};
`;

const owner = postgres(process.env.OWNER_DATABASE_URL!, { max: 1 });
await owner.unsafe(setup);
await owner.end();
```

Handlers, one per operation, and the runner:

```ts
interface NoteRow {
  id: string;
  body: string;
  author_id: string;
}

const toNote = (row: NoteRow) => ({ id: row.id, body: row.body, authorId: row.author_id });

const handlers: Record<string, Handler> = {
  async notes({ tx }) {
    const rows = await tx<NoteRow[]>`select id, body, author_id from note order by id`;
    return rows.map(toNote);
  },

  async note({ tx, args }) {
    const [row] = await tx<NoteRow[]>`select id, body, author_id from note where id = ${args.id}`;
    return row ? toNote(row) : null; // null means notFound
  },

  async addNote({ tx, args }) {
    if (args.body.trim() === '') throw new BadInputError('A note must not be blank.');
    const [row] = await tx<NoteRow[]>`
      insert into note (id, body) values (${newId()}, ${args.body})
      on conflict do nothing
      returning id, body, author_id`;
    if (row) return { note: toNote(row) };
    const [existing] = await tx<NoteRow[]>`select id, body, author_id from note where body = ${args.body}`;
    return {
      note: null,
      errors: [{ __typename: 'BodyTaken', message: 'A note with that body exists.', note: toNote(existing!) }],
    };
  },
};

const sql = postgres(process.env.SERVICE_DATABASE_URL!); // logged in as notes_service

const runner = await createCommandRunner({
  name: 'notes',
  schema: readFileSync('schema.graphql', 'utf8'),
  entitySpecs: [readFileSync('entities/note.yaml', 'utf8')],
  handlers,
  sql, // straight to the database, not through a pooler. See "Startup check".
});
```

Running a document and using the result:

```ts
const addNote = runner.service.operations.find((operation) => operation.name === 'addNote')!;

const executed: ExecuteResult = await runner.execute({
  document: addNote.responseDocument,
  variables: { body: 'Buy milk', idempotencyKey: 'retry-safe-1' },
  caller: {
    userId: '01k2p6x0m8f3yq4n7r5v9c1d2e', // wire-form IDs, from your token check
    tenantId: '01k2p6x0m8f3yq4n7r5v9c1d2f',
    roles: ['MEMBER'],
    scopes: ['notes:write'],
  },
});

switch (executed.outcome) {
  case 'ok':
    console.log(executed.result); // { note: { id, body, authorId }, errors: [] }
    break;
  case 'notFound':
  case 'declaredError':
    console.log(executed.errors[0].__typename, executed.errors[0].message);
    break;
  case 'missingScope':
    console.log(executed.scope, executed.message);
    break;
  default:
    console.log(executed.outcome, executed.message); // badInput, notAllowed, outdated, internal
}
```

`execute` never rejects. A surface that serves GraphQL sends
`executed.response`. Every other surface sends `result`, `errors` or
`message` with the code from `OUTCOME_CODES` (below).

## What a handler gets, returns and throws

A handler is called with `{ args, tx, caller }`.

- `args`: the operation's arguments, without `idempotencyKey` and
  `expectedVersion`. An `ID` is a
  lower-case UUID, a `Date` is `YYYY-MM-DD`, a `DateTime` is RFC 3339 in UTC,
  a `Decimal` is a plain decimal string. An argument the caller left out and
  that has no default is absent.
- `tx`: the transaction, from pg-tenant-guard, confined to the caller's
  tenant and read-only for a query. Do all SQL through it. Never end it
  (no SQL `COMMIT` or `ROLLBACK`, no `tx.rollback()`): the call is then
  `internal`, and what it wrote may remain. To carry on after a failed query,
  run that query in `tx.savepoint()`. Wait for every query. One sent and not
  waited for still runs before the call ends, and if it fails, so does an `ok`
  call, or one that found nothing. One sent after the handler has settled may
  run in the same call until its transaction ends, too late for the runner's
  checks: a `COMMIT` sent then can leave writes behind, and a `ROLLBACK`, or a
  savepoint's `rollback()`, can leave an `ok` call without some or all of its
  writes. `tx.rollback()` can't: a call that would be `ok` is then `internal`,
  or the rollback is refused. Once the transaction has ended, every query sent
  through its `tx` is refused, usually with `UNSAFE_TRANSACTION`, so none reaches another call's
  transaction. Don't use `COPY`: one left open or unread can hold its
  connection for good, because neither timeout ends it.
- `caller`: `{ userId, tenantId, roles }`, a copy for this call. IDs are
  UUIDs. `roles` holds only the roles that count (see "Scopes and roles").

A forgotten `await` is easy to miss. postgres.js sends a query only when something
asks for its result, so a bare `` tx`insert …` `` is never sent and the call is
still `ok`. A helper called without `await` that then fails is an unhandled
rejection, which ends the Node process by default.

The runner doesn't look for a forgotten `await`, so lint for it in the service's
build, with [typescript-eslint](https://typescript-eslint.io/getting-started/typed-linting)'s
rules that use types. A line that turns one off says why:

```js
// eslint.config.js
import tseslint from 'typescript-eslint';

export default tseslint.config({
  files: ['src/**/*.ts'],
  extends: [tseslint.configs.base],
  languageOptions: { parserOptions: { projectService: true } },
  rules: {
    '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: false }],
    '@typescript-eslint/no-misused-promises': 'error',
  },
});
```

They don't flag a promise that ends in `.catch(…)`, one kept in a variable and
never awaited, or anything typed `any`, so give a handler's `tx` its type.

It returns, or resolves to, the operation's value as the schema describes it.
An `ID` may be a UUID in any case. A `Date` may be a string or a JS `Date` at
midnight UTC. A `DateTime` may be an RFC 3339 string or a JS `Date`. A
`Decimal` is a string or a `bigint`, never a `number`. A link (an entity held
by a field of another entity) is the linked entity's ID or an object with its
`id`; the rest of that object is dropped. Nullable fields may be left out.
Keys the schema doesn't declare are dropped. Declared errors go in the
payload's `errors` list as objects with `__typename`, `message` and the type's
other fields. Leave `errors` out when there are none.

A query that returns one nullable entity returns `null` for "nothing found".
That ends as `notFound`.

It throws `BadInputError(message)` to refuse its arguments. The caller sees
`message` as written, so never pass on a database error's message. Anything
else it throws, or a value that doesn't fit the schema, is `internal`.

Everything the handler wrote is rolled back for every outcome except `ok`.

Add the tenant to inserts through a column default, as the setup above
does, or by `caller.tenantId`.

## Outcomes

`execute` resolves to an `ExecuteResult` with one of these outcomes.
`OUTCOME_CODES[outcome][surface]` is the framework's table of codes; `null`
means no code on that surface.

| Outcome | graphql | rest | jsonrpc | connect | mcp |
| --- | --- | --- | --- | --- | --- |
| `ok` | none | 200 | none | none | none |
| `notFound` | none | 404 | -32004 | `not_found` | `isError` |
| `declaredError` | none | 409 | -32009 | `failed_precondition` | `isError` |
| `badInput` | `BAD_USER_INPUT` | 400 | -32602 | `invalid_argument` | `isError` |
| `unauthenticated` | `UNAUTHENTICATED` | 401 | 401 | `unauthenticated` | 401 |
| `missingScope` | `FORBIDDEN` | 403 | -32003 | `permission_denied` | 403 |
| `notAllowed` | `FORBIDDEN` | 403 | -32003 | `permission_denied` | `isError` |
| `outdated` | `CONFLICT` | 409 | -32009 | `aborted` | `isError` |
| `internal` | `INTERNAL_SERVER_ERROR` | 500 | -32603 | `internal` | `isError` |

- `ok`: it ran and returned no declared error.
- `notFound`: the payload's first declared error is `NotFound`, or the
  operation returns one nullable entity and the handler gave null.
- `declaredError`: the first declared error is any other.
- `badInput`: the document or an argument was refused, or a handler threw
  `BadInputError`.
- `unauthenticated`: only a surface's token check gives this. `execute` never
  does.
- `missingScope`: the caller lacks the operation's scope.
- `notAllowed`: none of the caller's roles that count is one the operation
  allows.
- `outdated`: an edit was based on a version of a record that isn't its
  version now.
- `internal`: anything else. The message is always `Unexpected error.`

A negative `jsonrpc` number is a JSON-RPC error code. A positive one is an
HTTP status for a request refused whole. For `mcp`, `isError` is a tool
result with `isError: true`, and a number is an HTTP status. The `.d.ts`
documentation of `OUTCOME_CODES` has the rest of the MCP rules.

### `result` and `response`

`response` is for GraphQL. It holds what the document selected: `data` alone
for `ok`, `notFound` and `declaredError`, and `errors` alone, each with
`extensions.code`, for any other outcome.

Everything else is for the other surfaces and doesn't depend on what the
document selected.

- `result` is the operation's value in wire form, with every field the
  operation's `responseShape` lists. A link is a bare ID there. In `response`
  it is whatever the document selected, which for a link is `{ id }` at most.
- `errors` (on `notFound` and `declaredError`) is the payload's declared
  errors, in order, each with `__typename`, `message` and its fields. The
  same errors sit in the payload's `errors` inside `result`, and inside
  `response.data`.
- When a null entity is `notFound`, `result` is `null` and `errors` holds one
  `NotFound` with a message. `response` just has the null.
- `badInput`, `notAllowed`, `outdated` and `internal` have `message`.
  `missingScope` has `message` and `scope`.

Operations come with a ready document for the non-GraphQL surfaces:
`OperationDescription.responseDocument` selects exactly what `result`
describes, with one variable per argument (`expectedVersion` and
`idempotencyKey` included).

## Scopes and roles

Scopes are `<name>:read` for every query and `<name>:write` for every
mutation (here `notes:read` and `notes:write`). A third, `<name>:admin`, is
needed by no operation. None implies another. `runner.service.scopes` has
them.

Not every role the caller lists counts. With the admin scope, every role that
the schema's `Role` enum declares counts. Without it, only `CHAT` and the
roles marked `@chat` do. So a service whose roles aren't `CHAT` marks with
`@chat` each one that should work without the admin scope. `SCRIPT` can't be
marked. Roles that don't count are dropped before the role check, so the
handler, the database's `app.roles` and the run record never see them.
`runner.countedRoles(caller)` gives the ones that do, for a surface that shows
a caller what they may do.

## Edits

A mutation is an edit when the schema says which existing record or records it
acts on and it takes a new value for one of their properties. A removal, or a
transition that takes no new value, isn't one. An edit is refused as
`outdated` when a record has changed since the caller read it.

- Each object type for the entity has a field `version: Int!`, which the
  handler returns. It isn't in the entity spec.
- The runner adds an `expectedVersion` argument: `Int!` for one record, and
  `[RecordVersion!]!` (`{ id, version }`, one for each record, in any order)
  for a list of records. A list holds at most `EDIT_LIMITS.maxRecords`
  (1,000) records.
- Before the handler runs, the runner locks the records and compares their
  versions. The handler has no version to compare.
- The runner has to be able to tell what every argument is for. Each one is the
  record's ID, has a `@spec` path to a property of that entity, or is marked
  `@notNewValue`, such as an amount to add to a stock. A schema that leaves
  this open is refused.

The service supplies the version. The table is named as the entity's key in
snake_case, with `id uuid` and `version integer` columns, and the login needs
to read both and to have `UPDATE` on some column so that it can lock rows. The
database counts the version up on every change, whoever makes it. Neither the
runner nor a handler sets it. For example, if `note` could be edited:

```sql
ALTER TABLE note ADD COLUMN version integer NOT NULL DEFAULT 1;
CREATE FUNCTION count_version() RETURNS trigger LANGUAGE plpgsql AS
  $$ BEGIN NEW.version := OLD.version + 1; RETURN NEW; END $$;
CREATE TRIGGER note_version BEFORE UPDATE ON note
  FOR EACH ROW EXECUTE FUNCTION count_version();
```

The startup check doesn't test that the version goes up. Where it doesn't, an
outdated edit goes through.

## Entities every tenant shares

An entity spec with `belongs-to: every-tenant` describes records that belong to
no tenant and that every tenant reads. Its `written-by` says who may write
them:

```yaml
belongs-to: every-tenant
written-by:
  add: everyone # or a list of roles, or nobody
  change: [ADMIN]
  remove: nobody
```

The table has no `tenant_id`, and has the policies that pg-tenant-guard's
`SharedTable` describes for those roles. The runner tells the startup check
about each such table, so a service whose tables don't match its specs doesn't
start. A mutation can't allow a role that `written-by` doesn't let do what the
mutation does, and a shared entity can't link to one that isn't shared.

`describeService` lists these entities as `sharedEntities`, each with its
table's name and who may add, change and remove records, for whatever grants
the service's login its rights.

The policies are only what holds when a handler's SQL is wrong. A plain update
or delete that they don't allow changes no row and raises nothing, so a
handler that needs to know counts the rows it changed.

## Who ran what

Each mutation that ends `ok` adds one row to `operation_run`, in its own
transaction: the tenant, a random run ID, the user, the roles that counted, the
operation's name, when the transaction began, and `records`, a list of the
entity and ID of each record the operation was given or gave back. No other
argument or value is kept. A query, any other outcome and a repeat of a keyed
call add none.

The deployment setup creates the table with `OPERATION_RUN_TABLE_SQL`, by the
same rules as the key table, and grants the service's login `INSERT` on it and
nothing else. The service can add to the record but can't read, change or
remove it. The role that owns the tables reads it.

## What is refused in a document

`execute` refuses these as `badInput`, before any scope or role check and
before any transaction opens:

- A document over `DOCUMENT_LIMITS`: 10,000 tokens (comments not counted),
  nesting 16 levels deep, or 500 selected fields, counting each alias and each
  spread of a fragment. The full introspection query fits.
- A document that doesn't parse or doesn't validate against the schema.
- A document that doesn't hold exactly one operation definition selecting
  exactly one root field. Root fields count as written: each alias, each
  repeat, each field reached through a fragment, `__typename` beside another
  field, whatever `@skip` and `@include` say.
- A selection on a link that holds anything but `id` and `__typename`. A link
  is an entity reached from inside another entity. The entity an operation
  returns itself, directly or in its payload, page or declared error, is
  selectable in full.
- An `operationName` that doesn't name the document's operation.
- A malformed value written in the document, a variable's default included.

Variable values are checked after the role check, with the same `badInput`
outcome. The wire forms are in the `execute` documentation. IDs are 26
Crockford base32 characters. An edit of several records is refused at the same
point when its list is empty, too long or names a record twice, or when
`expectedVersion` doesn't match the list.

A response over `RESPONSE_LIMITS` (4,000,000 characters of keys and values in
`data`) is also `badInput`, after the handler has run, and everything the call
wrote is undone.

A document whose one root field is `__schema`, `__type` or `__typename` is
introspection. It skips the scope and role checks, opens no transaction and
is `ok` for any caller. Its `result` is `null`.

## Idempotency keys

Every mutation not declared `@effect(idempotent: true)`, and every edit, gets
an optional `idempotencyKey: String` argument, 1 to 255 characters. A handler never sees
it. A call with a key claims it in an insert into the `idempotency_key` table,
inside the operation's own transaction, and the result is written to that row
before the transaction commits. So a call is remembered exactly when its
writes are kept: a call that fails, refuses its input or returns a declared
error leaves nothing, and its retry runs again. A repeat by the same user, in
the same tenant, with the same key, operation and arguments, runs nothing
and returns the remembered result. The same key with other arguments (an
edit's `expectedVersion` included) or on another operation is `badInput`. Two calls with the same key at once: one
runs, the other waits for it and then repeats it, or runs itself if the first
wasn't remembered. That wait relies on the `READ COMMITTED` isolation level,
which is Postgres's default; don't change it for the service's login. The
deployment setup creates the table with `IDEMPOTENCY_KEY_TABLE_SQL`, in the
first schema of its session's `search_path`, and that schema must be one of
the runner's `schemas` option (default `['public']`). The SQL grants nothing,
so the setup grants `SELECT, INSERT, UPDATE` to the service's login, as the
example does.

## Startup check

`createCommandRunner` resolves only after these pass, so there is no runner
that hasn't been checked. It rejects with:

- `ServiceDefinitionError`: the schema, entity specs, handlers or `schemas`
  have a problem. `problems` lists all of them, each with a `check` code to
  match on (`handler_missing`, `no_roles_allowed`, `response_shape_unsupported`
  and so on; `ServiceCheck` lists them). This check needs no database.
- `TenantWallError` (from pg-tenant-guard): the tenant wall has a gap, or the
  login is too privileged.
- `StartupCheckError`: the check couldn't vouch for the database. `reason` is
  one of:
  - `pool_failed`: `sql` couldn't connect or broke, or a query of the check
    failed on it.
  - `timed_out`: the check didn't finish in time.
  - `key_table_unusable`: a mutation takes `idempotencyKey`, and the key table
    is missing, differs from `IDEMPOTENCY_KEY_TABLE_SQL`, or the login lacks
    `SELECT`, `INSERT` or `UPDATE` on it.
  - `run_table_unusable`: the service has a mutation, and `operation_run` is
    missing, differs from `OPERATION_RUN_TABLE_SQL`, or the login lacks
    `INSERT` on it or has any other right on it.
  - `version_unreadable`: an operation edits an entity whose table is missing,
    or the login can't read its `id` and `version` and lock its rows.

The whole check has 30 seconds and writes nothing.

It runs on `sql`, the pool that handlers use. `sql` must be made from the
service's one database address, and that address must go straight to the
database, not through a pooler. Through a pooler the check could see one
database or login and a handler another. The runner can't tell and doesn't
check, so whoever makes the pool must.

## What is logged for an internal outcome

`logFailure(record)` is called once for each `internal` outcome. The default
writes the record to `console.error`. If it throws or its promise rejects,
that is ignored. The record is a `FailureRecord`:

- `operation`: the operation's name from the schema, or `null`.
- `resultPath`: where the handler's value didn't fit the schema, such as
  `addNote.note.body`, or `null`.
- `errors`: the error and each `cause`, at most 10. Each has `type` (the
  error's class name), `code` (a SQLSTATE or a Node or driver code, else
  `null`), `schema`, `table`, `column` and `constraint` for a Postgres error,
  and `stack` (at most 50 `file:line:column` entries).

It holds no error message, SQL, argument, stored value, user or tenant,
because messages can quote any of them. Anything that doesn't fit its field's
form is left out.

## Describing a service for tools

`describeService(definition)` takes the same `name`, `schema` and
`entitySpecs` as `createCommandRunner`, with no database and no handlers. It
returns a `ServiceDescription`: the schema as served (framework declarations
added, and `expectedVersion` and `idempotencyKey` added to each mutation that
takes one), the roles (each with `chat`, whether it counts without the admin
scope), the scopes, and each operation's name, kind, description, roles, scope,
effect, `idempotent`, `responseDocument` and `responseShape`. Use it in build tools that generate REST routes, MCP
tools, admin pages or clients.

It also says what the operations are about:

- `entities`: each entity spec's description, properties, lifecycles and
  `label`, in the spec's own names. A label says how a person recognises one
  record, as text and properties in order. A property in it can have a
  `format`, which says how a date, a time or a number is written there:
  `{properties.joined-at, date, ::yMMM}` reads "Dec 2026".
- `types`: for each object, input and enum type of the schema, which entity,
  property, value, lifecycle, state or transition it and its fields or values
  refer to.
- On each operation, what its `@spec` says it `creates`, `performs`, `changes`
  and `removes`, what each of its `arguments` refers to and whose ID it takes,
  the record or records it acts on (`actsOn`, `actsOnSeveral`) and, for an
  edit, its `versionArgument`.

The runner doesn't fill labels in. Whoever does treats a filled label as plain
text, keeps one whose `sensitivity` isn't `none` out of logs and errors, and
shows it only to someone who may read every property in it. The documentation
of `EntityLabel` has the whole rule.

`runner.service` is the same value. `describeService` throws
`ServiceDefinitionError` for a problem in the definition itself.

```ts
import { readFileSync } from 'node:fs';
import { describeService } from 'graphql-command-runner';

const service = describeService({
  name: 'notes',
  schema: readFileSync('schema.graphql', 'utf8'),
  entitySpecs: [readFileSync('entities/note.yaml', 'utf8')],
});

for (const operation of service.operations) {
  console.log(operation.kind, operation.name, operation.scope, operation.roles, operation.effect);
}
// query notes notes:read [ 'MEMBER', 'ADMIN' ] null
// query note notes:read [ 'MEMBER', 'ADMIN' ] null
// mutation addNote notes:write [ 'MEMBER' ] WRITE

console.log(service.entities[0].label);
// {
//   parts: [ { kind: 'property', property: 'body', link: null } ],
//   sensitivity: 'personal',
//   untrusted: false
// }
```

## Limits and what it doesn't do

- **No page-size cap.** A handler that returns a page picks the default size
  and caps the one a caller asks for. The runner does neither. Without a cap,
  one caller can ask for every row at once.
- **No subscriptions.** A schema that declares one is refused.
- **No `sensitive` or `secret` properties.** An entity spec that marks one is
  refused (`property_too_sensitive`).
- **Every entity needs a `label`.** A spec without one is refused
  (`entity_label_missing`), and so is a label whose properties no one object
  type that an operation returns in full has, along with `id: ID!`
  (`entity_label_not_returned`). A format that can't be read, or that doesn't
  go with the property's type, is refused too (`entity_label_invalid`).
- **What the schema refers to must be in the specs**: a `@spec` naming a
  property, lifecycle, state or transition its entity spec doesn't have is
  refused (`entity_reference_unknown`).
- **Every object type needs a `@spec`.** One that doesn't say whether it is an
  entity or a value type is refused (`object_type_without_spec`), and so is an
  entity field its spec doesn't list, other than `id` and `version: Int!`.
- **Fields the result holds can't take arguments**, and unions and interfaces
  are allowed only as the payload's declared errors.
- **Keys never expire.** Rows of `idempotency_key` are never removed. Each keeps
  a copy of the result, personal properties included, and a SHA-256 hash of
  the arguments. Someone who can read the table can test guesses against that
  hash. Plan the table's access and cleanup yourself. Rows of `operation_run`
  are never removed either.
- **No record history.** `operation_run` says who ran what, not what a record
  held before or after.
- **No column transforms.** Give it a pool without postgres.js's `transform`
  option (such as `postgres.camel`): pg-tenant-guard then refuses every call.
- **It doesn't set up databases.** The deployment setup runs
  `IDEMPOTENCY_KEY_TABLE_SQL`, `OPERATION_RUN_TABLE_SQL` and the grants. The
  service makes its own tables, version triggers and shared table policies.
- **It doesn't authenticate.** It trusts the `Caller` it is given, and checks
  only its form. A request whose tenant the token check can't settle never
  becomes a `Caller`: the token check refuses it as `badInput`. An empty
  `roles` or `scopes` grants nothing.
- **It doesn't send anything.** Codes, bodies, methods and media types belong
  to the surface.
- **A connection lost during commit** can leave a call's writes in place while
  the outcome is `internal`.

## Tests

```
npm install
npm test          # build, type-check, lint, unit and database tests
npm run test:unit
```

pg-tenant-guard is a `file:` dependency and must be built first. The database
tests start one embedded PostgreSQL 18 cluster per run and give each test file
its own database. They need Node 24 or later for `--test-global-setup`.
