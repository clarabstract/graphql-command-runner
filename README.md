# graphql-command-runner

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed.** Written by Claude, an AI coding agent,
> in unattended sessions from a brief; no human has read the code. It has
> unit tests and tests against a real PostgreSQL 18, but treat it as
> unaudited. Details in [AI-DECLARATION.md](AI-DECLARATION.md).

The core of the framework runtime. It loads a service's GraphQL schema with
the framework's declarations, matches one handler to each query and
mutation, and runs each operation in one tenant-scoped Postgres transaction
(through [pg-tenant-guard](../pg-tenant-guard)), read-only for a query. It
speaks no protocol and reads no HTTP: every surface calls its one `execute`,
and it hands the surfaces what they need as plain data: each operation's
description, roles, effect and generated response document, and the table
of each outcome's code on each surface.

## Usage

```ts
import { createCommandRunner, loadTypeDefs, declaredError, badInput, newId } from 'graphql-command-runner';

const runner = await createCommandRunner({
  typeDefs: await loadTypeDefs(['spec/schema.graphql', 'spec/framework.graphql']),
  serviceName: 'media-wishlist', // scopes: media-wishlist:read, media-wishlist:write
  sql, // postgres.js, logged in as a role that owns no tables
  handlers: {
    async addItem({ args, tx }) {
      if (args.title.trim() === '') throw badInput('A title must not be blank.');
      const [row] = await tx`insert into item (id, title, kind)
        values (${newId()}, ${args.title}, ${args.kind.toLowerCase()})
        on conflict do nothing returning id, title, kind, status`;
      if (row) return { item: toItem(row) };
      const [existing] = await tx`select id, title, kind, status from item where title = ${args.title}`;
      return { item: null, errors: [declaredError('TitleTaken', { message: '…', item: toItem(existing) })] };
    },
    // …exactly one entry per operation
  },
});

const result = await runner.execute({ document, variables, operationName, caller });
```

`caller` is what `authenticate` returns: `{ userId, tenantId, roles, scopes }`,
with IDs in wire form. `document` is text or an already parsed
`DocumentNode`; either way it is validated against `runner.schema`.

## Exports

| Name | What it is |
| --- | --- |
| `createCommandRunner(options)` | Resolves to `{ schema, operations, contextFor, execute, documentProblems }`, or rejects with `ServiceDefinitionError` / `TenantWallError`. Options: `typeDefs`, `handlers`, `sql`, `serviceName`, and optionally `logger` and `wallCheck` (`{ schemas? }`) |
| `describeService(typeDefs)` | `{ schema, operations }` as `createCommandRunner` would serve them (framework scalars applied, `idempotencyKey` added, no resolvers), with no database or handlers: for build tools such as a contract generator. Throws `ServiceDefinitionError` naming every problem in the schema itself |
| `execute({ document, variables?, operationName?, caller })` | The one in-process path. Resolves to a GraphQL `ExecutionResult`; never rejects |
| `documentProblems(document)` | Why `execute` would refuse a document whoever sent it (doesn't parse or holds more than `MAX_DOCUMENT_TOKENS` tokens, doesn't validate, not exactly one operation, more of a linked entity selected than its ID, nested too deeply to read), one line each; empty if none. For a surface to check every document registered with it at startup |
| `operations` | Frozen plain data, one entry per operation: `name`, `kind` (`'query' \| 'mutation'`), `description`, `allow`, `effect` (`'WRITE' \| 'DESTRUCTIVE' \| null`), `idempotent`, `responseDocument`, `nullIsNotFound` (the result is a nullable entity, so null means nothing was found in the tenant) |
| `OUTCOME_CODES`, `outcomeCode(outcome, surface)` | The framework's code table, below |
| `NOT_FOUND_TYPENAME`, `NOT_FOUND_MESSAGE` | `'NotFound'`, and `'Nothing was found in this tenant.'`: the error every surface but GraphQL answers for a null entity result |
| `outcomeOf(result, operation)`, `outcomeOfError(error)`, `outcomeOfDeclaredError(error)` | Which outcome a result, an error or a declared error is |
| `declaredError(typename, fields)` | Builds an entry for a payload's `errors` list |
| `badInput(message)` | An error a handler throws to refuse its arguments as bad input: rolled back, sent with `message` and the bad-input code |
| `decodeId`, `encodeId`, `isWireId`, `newId`, `newWireId` | IDs: UUIDv7 inside, 26 lowercase Crockford base32 characters on the wire |
| `parseDateText`, `parseDateTimeText`, `parseDecimalText` | The wire forms of the framework scalars, for surfaces that need them |
| `RESERVED_ARGUMENT_NAMES` | `idempotencyKey`, `tenant` |
| `MAX_DOCUMENT_TOKENS`, `DOCUMENT_TOO_DEEP` | 10,000: the most tokens a document given as text may hold; and the message for a document nested too deeply to read. For a server that parses or validates documents itself before calling `execute`: see "Document size" |
| `isEntityType(schema, type)` | Whether an object type is an entity (`@spec(path: "entities.<entity>")`): the rule by which the generated response sends a link inside an entity as its ID |
| `responseShape(schema, responseDocument)`, `withLinksAsIds(shape, value)` | The shape of an operation's generated response, and a value `execute` returned for it with each link turned from `{ id }` into the linked entity's bare ID: the plain result every surface but GraphQL sends |
| `Logger`, `consoleLogger`, `neverThrowingLogger(logger)`, `errorDetails(error)` | The logger shape the runner, surfaces and host write to; the console one used by default; one whose failures are dropped instead of thrown; and what to log about something thrown (name, message, stack, postgres.js fields, cause) |
| `IDEMPOTENCY_KEY_TABLE_SQL` | The key table, for the service's migration: see "Idempotency keys" |
| `CALLER_KEY`, `contextFor(caller)` | The GraphQL context that carries the caller, for a server that calls graphql-js on `schema` itself |
| `MASKED_MESSAGE` | `Unexpected error.` |

## Outcomes and their codes

| Outcome | graphql | connect | rest | jsonrpc | mcp |
| --- | --- | --- | --- | --- | --- |
| `notFound` | `NOT_FOUND` | `not_found` | 404 | -32004 | `isError` |
| `declaredError` | `FAILED_PRECONDITION` | `failed_precondition` | 409 | -32009 | `isError` |
| `badInput` | `BAD_USER_INPUT` | `invalid_argument` | 400 | -32602 | `isError` |
| `unauthenticated` | `UNAUTHENTICATED` | `unauthenticated` | 401 | 401 | 401 |
| `notAllowed` | `PERMISSION_DENIED` | `permission_denied` | 403 | -32003 | `isError` |
| `internal` | `INTERNAL_SERVER_ERROR` | `internal` | 500 | -32603 | `isError` |

On GraphQL, declared errors (`NotFound` and the rest) stay in the
payload's `errors` list with their `__typename` and fields; their GraphQL
codes are only for use outside a payload. The runner itself raises only
`notAllowed`, `badInput` and `internal` (a handler raises `badInput` with
`badInput(message)`, and `internal` by throwing anything else);
`unauthenticated` belongs to the surfaces' token check.

**Telling outcomes apart:** every error in a result from `execute` carries
one of the table's GraphQL codes in `extensions.code`, and nothing else
does, so `outcomeOfError` reads it back. For a result of an operation's
generated response document, `outcomeOf(result, operation)` (an entry of
`operations`) gives the outcome, or `undefined` for success: an error
outside the payload wins; a null result is `notFound` when the operation's
result is a nullable entity (a query for one record that found nothing in
the tenant) and a success carrying null otherwise; else the first entry of the payload's `errors` list is
`notFound` when its `__typename` is `NotFound` and `declaredError`
otherwise. No message text is read.

## What it does

- **Refuses to start** (`ServiceDefinitionError`, every problem listed at
  once) when operations and handlers don't match one to one (each mismatch
  named), a handler isn't a function, an operation has no `@allow` or
  allows no roles, `@allow` names an undeclared role, a mutation has no
  `@effect` or a query has one, an operation has an argument named
  `idempotencyKey` or `tenant`, a generated response would hold a shape not
  every surface can carry (a union or interface other than the payload's
  declared errors, a list of lists, a list whose items may be null, a type
  inside itself, or the query or mutation type, naming the operation and the field path), a linked entity has no non-null `id: ID!`, a root type
  (`Query`, `Mutation`, `Subscription`) appears anywhere but the root (as a
  field's type, a union member, or through an interface it implements), a default value of a
  `Date`, `DateTime`, `Decimal` or `ID` isn't valid (an `ID` default must be 26
  Crockford base32 characters; the problem names the operation and argument), a non-null field below
  the root takes arguments, or the schema has subscriptions. Then it runs
  pg-tenant-guard's wall check and refuses on any gap (`TenantWallError`),
  so the database must meet what that check asks, including PostgreSQL 15
  or later (see pg-tenant-guard's README, which also says why a
  transaction-mode connection pooler isn't supported). Last, if any
  mutation takes an idempotency key, it refuses to start unless the login
  can select, insert and update an `idempotency_key` table on its search path.
- **One operation per document:** `execute` refuses, as `BAD_USER_INPUT`,
  before any handler runs or any transaction opens, a document that doesn't
  hold exactly one operation definition selecting exactly one root field.
  Every root field counts as written: the same field under several aliases
  or twice, fields inside inline fragments and fragments spread at the root
  (each spread), `__typename` beside an operation, and a field marked
  `@skip`. `documentProblems` applies the same rule, so a surface can refuse
  to start on a registered document that breaks it.
- **Document size:** a document given as text is parsed with a limit of
  `MAX_DOCUMENT_TOKENS` (10,000) tokens, and one over it is
  `BAD_USER_INPUT` (graphql-js's message, which names the limit). A real
  document here runs one operation and is a few hundred tokens at most; the
  limit bounds what a caller's text can make the runner parse and validate.
  It doesn't bound nesting on its own (2,500 levels fit in it, and how deep
  is too deep depends on the stack left), so a document whose parsing or
  checking runs out of stack is also `BAD_USER_INPUT`, `The document is
  nested too deeply.`, and logs nothing. A document given already parsed
  has no token limit: whoever parsed it applies one.
- **A link gives only the ID:** a link is an entity reached from inside
  another entity (`Booking.room`, or a list of them), on GraphQL as on
  every other surface. A field inside an entity whose type is an interface
  or union that an entity belongs to is a link too. A declared error of the
  operation's result is not inside that result, even when the result is an
  entity itself. `execute` refuses, as `BAD_USER_INPUT` and before
  any handler runs or any transaction opens, a document whose selection on
  a link holds anything but `id` and `__typename`: another field or a
  deeper link, written plainly, under an alias, or through an inline or
  named fragment, and whether or not `@skip` would drop it. The message
  names the link and the field. The entity an operation itself returns
  (directly, or in its payload, page or declared error) is selectable in
  full. `documentProblems` applies the same rule. Returning linked entities
  on request (expansion) is not built.
- **Handlers run only as root fields of their own kind:** resolvers are
  attached to root fields only, and each one also checks that it sits
  directly under its own root in a document of its own kind (a mutation
  never runs in a query document), failing as a masked `internal` if not.
- **Before a handler runs:** the caller needs `<service>:read` for a query
  or `<service>:write` for any mutation, and one of the operation's
  `@allow` roles. Every role name the schema's `Role` enum doesn't declare is
  dropped, whatever it looks like (not a GraphQL name, empty, not even a
  string), and never refuses the call; only the declared ones reach the
  transaction and the handler, and the role check runs on what is left.
  A refusal is `PERMISSION_DENIED`, and no transaction opens.
- **One transaction per operation:** the tenant, user and declared roles
  are set transaction-locally, so nothing carries over to the next
  transaction on the connection. A query's transaction is read-only.
  Handlers find tables through the login's own `search_path`.
- **Results** are checked against the schema inside the transaction, so a
  result that can't be sent rolls back instead of committing. Only the
  schema's fields are kept, and of a linked entity only its ID (see "What a
  handler returns for a link").
- **Declared errors:** a payload whose `errors` list isn't empty is returned
  as it is, and the operation's writes are rolled back.
- **Bad input from a handler:** a handler that throws `badInput(message)`
  refuses its arguments. Its writes are rolled back, and the caller gets
  `message` with `BAD_USER_INPUT` (the `badInput` row of the table on
  every other surface). Only an error made by `badInput` counts: another
  error carrying the same code is an unexpected failure. `message` reaches
  the caller as written, so don't pass a database error's message to
  `badInput`: it can name tables, constraints and values.
- **Anything else** a handler throws, or a result with no wire form, is
  rolled back, logged with its cause (stack, SQL error code, constraint,
  query) and returned as `Unexpected error.` with `INTERNAL_SERVER_ERROR`.

## Idempotency keys

Every mutation not declared `@effect(idempotent: true)` gets an optional
`idempotencyKey: String` argument, added to the schema at startup, so it
travels like any other argument on every surface (the generated response
documents declare `$idempotencyKey`). Queries and idempotent mutations don't
take one; sending one is bad input. A handler never sees the key.

- A keyed call is checked like any other (scope, roles, arguments) and runs
  in its own transaction, which first claims the key with an insert into
  `idempotency_key`. The result is written to that row before the
  transaction commits, so it is kept exactly when the operation's writes
  are: a call that throws, refuses its input or returns a declared error
  leaves no row, and its retry runs again.
- A repeat by the same user in the same tenant with the same key, on the
  same operation with the same arguments, runs nothing and returns the
  remembered result (any selection of it). The same key with other
  arguments or on another operation is `BAD_USER_INPUT`. Arguments are
  compared by a SHA-256 hash of the decoded arguments the handler would get
  (IDs as UUIDs, scalars normalised).
- Two calls with the same key at once: the second's insert waits on the
  first's row, then finds its result once it commits, or runs itself if it
  rolled back. This relies on the default `READ COMMITTED` isolation:
  under a login whose default isolation is repeatable read or stricter,
  concurrent duplicates run the handler once, but the waiting callers get an
  internal error instead of the first result.
- A key is 1 to 255 characters with no NUL; anything else is `BAD_USER_INPUT`. Keys are
  kept for good.

The runner doesn't migrate databases: include `IDEMPOTENCY_KEY_TABLE_SQL` in
the service's migration, run as the table owner, with `:service_login`
replaced by the service's login. It is an ordinary tenant table (`tenant_id`
in the primary key, forced row-level security, the restrictive tenant
policy), so the wall check covers it, and the login gets `SELECT, INSERT,
UPDATE` on it:

```sql
CREATE TABLE idempotency_key (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  key text NOT NULL,
  operation text NOT NULL,
  arguments_hash text NOT NULL,
  result jsonb,
  PRIMARY KEY (tenant_id, user_id, key)
);
-- plus ENABLE and FORCE ROW LEVEL SECURITY, the tenant_wall and anyone_inside policies, and the grant
```

## Wire forms, and what a handler sees

| Scalar | On the wire | Handler receives | Handler may return |
| --- | --- | --- | --- |
| `ID` | 26 lowercase Crockford base32 characters; ASCII uppercase accepted in, checked before any case folding | a UUID string | a UUID string (any case) |
| `Date` | `YYYY-MM-DD` | that string | that string, or a JS `Date` at exactly midnight UTC (what postgres.js gives for a `date` column) |
| `DateTime` | RFC 3339 with an offset in; always UTC (`Z`) out, fraction kept to the digit (up to 9), trailing zeros dropped | the UTC string | an RFC 3339 string with an offset, or a valid JS `Date` (millisecond precision) |
| `Decimal` | a plain decimal string, no exponent; a leading `+` and leading zeros are dropped, `-0` becomes `0`, the scale is kept | the normalised string | a plain decimal string, or a `bigint`; never a JS `number` |
| `Cursor` | a string | the string | a string |

Inputs must be strings, in variables and in document literals alike: an Int
or Float literal or a JSON number for a `Decimal` is bad input, as is
anything malformed, wherever it sits (an argument, an input object, a
list). Malformed `Date`, `DateTime` and `Decimal` values are refused while
the variables are read, before any role check; malformed IDs are refused
after the role check, with the path (`pair.first`, `ids[1]`), and so is
any string argument (a `String`, a `Cursor`, the idempotency key) holding
a NUL character, which Postgres text can't store. Either way it
is `BAD_USER_INPUT` and no transaction opens. Year 0000 and leap seconds
aren't accepted. To keep microseconds from a `timestamptz`, select it as
RFC 3339 text rather than letting postgres.js make a JS `Date`.

### What a handler returns for a link

For a field of an entity whose type is another entity (`room: Room!`,
`backup: Room`, `neighbours: [Room!]!`), a handler returns, for each
linked entity, either its ID (a UUID string) or an object carrying at least
its `id`. The caller gets the ID either way, on every surface: as
`{ id }` on GraphQL and as the bare ID elsewhere. Anything else in the
object is dropped inside the runner and never sent, so a handler doesn't
have to load a linked entity to return a link to it. A nullable link may be
null or left out. Anything else (a number, a string that isn't a UUID, an
object with no `id`) is a fault of the handler: rolled back, logged, and
answered as `Unexpected error.`

## The generated response

One rule, from the schema alone, picks the fields every surface but GraphQL
returns (a GraphQL document picks its own, within the same rule for links):

- scalars and enums are included, and so are object types that aren't
  entities (value types, payloads, pages, error types), in full;
- an entity is an object type with `@spec(path: "entities.<entity>")`, as
  the operation spec format writes it. One the operation returns, directly
  or inside its payload, page or error, is included in full;
- inside an entity, a link to another entity is selected as `{ id }`, and a
  list of links as a list of `{ id }`;
- fields that take arguments are left out;
- the payload's declared errors come with `__typename` and each member
  type's fields.

Each document is named after its operation and declares one variable per
argument, with the argument's name and type (nullable when the argument has
a default), so a surface passes the operation's arguments as `variables`.

## Tests

```
npm install
npm test        # build, type-check, unit and database tests
npm run test:unit
```

Build `pg-tenant-guard` first. Its `file:` link is a symlink, so a rebuild
there is picked up at once. The database tests start one embedded
PostgreSQL 18 cluster per run, give each test file its own database, and
stop the cluster with `pg_ctl` at the end. They need Node 24 or later for
`--test-global-setup`. `test/fixtures` holds copies of the spec format's
example schema (room booking) and media-wishlist-service's schema, which
the response document tests run on; refresh them by hand when those change.
The unit tests' stand-in for postgres.js (`test/support/fake-sql.ts`)
answers pg-tenant-guard's own scope and wall queries, and the runner's
startup check of the key table. It tells them apart by
the values they carry (the guard's setting names) and the wall query's
`check_name` column, not by their text, but a new column the guard reads
back still needs adding there.

## Design notes

In the ideas vault (`C:\agents\ideas`):

- `framework/how-it-works/surfaces.md`: "One execution path", "Error codes"
- `framework/how-it-works/defining-operations.md` and `core-concepts.md`
- `framework/how-it-works/auth.md`: "One function, each adapter's own hook"
- `framework/how-it-works/storage.md`: "IDs"

The plan is `C:\agents\solutions\framework-runtime\spec\solution-spec.yaml`,
component `graphql-command-runner`.
