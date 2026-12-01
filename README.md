# graphql-command-runner

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed.** Written by Claude, an AI coding agent,
> in one unattended session from a brief; no human has read the code. It has
> unit tests and tests against a real PostgreSQL 18, but treat it as
> unaudited. Details in [AI-DECLARATION.md](AI-DECLARATION.md).

The core of the framework runtime. It loads a service's GraphQL schema with
the framework's declarations, matches one handler to each query and
mutation, and runs each operation in one tenant-scoped Postgres transaction
(through [pg-tenant-guard](../pg-tenant-guard)), read-only for a query. It
speaks no protocol: every surface calls its one `execute`, and a GraphQL
server serves its `schema`, whose resolvers do the same work.

## Usage

```ts
import { createCommandRunner, loadTypeDefs, declaredError, newId, notBuilt } from 'graphql-command-runner';

const runner = await createCommandRunner({
  typeDefs: await loadTypeDefs(['spec/schema.graphql', 'spec/framework.graphql']),
  serviceName: 'media-wishlist', // scopes: media-wishlist:read, media-wishlist:write
  sql, // postgres.js, logged in as a role that owns no tables
  handlers: {
    async addItem({ args, tx }) {
      const [row] = await tx`insert into item (id, title, kind)
        values (${newId()}, ${args.title}, ${args.kind.toLowerCase()})
        on conflict do nothing returning id, title, kind, status`;
      if (row) return { item: toItem(row) };
      const [existing] = await tx`select id, title, kind, status from item where title = ${args.title}`;
      return { item: null, errors: [declaredError('TitleTaken', { message: '…', item: toItem(existing) })] };
    },
    items: notBuilt(),
    // …one entry per operation
  },
});

const result = await runner.execute({ document, variables, caller });
```

`caller` is what `authenticate` returns: `{ userId, tenantId, roles, scopes }`,
with IDs in wire form. A GraphQL server puts it in the GraphQL context as
`caller` (`CALLER_KEY`).

## What it does

- **Refuses to start** (`ServiceDefinitionError`, every problem listed) when
  an operation has no handler, a handler has no operation, an operation has
  no `@allow` or allows no roles, `@allow` names an undeclared role, or the
  schema has subscriptions. Then it runs pg-tenant-guard's wall check and
  refuses on any gap (`TenantWallError`).
- **Before a handler runs:** the caller needs `<service>:read` for a query or
  `<service>:write` for a mutation, and one of the operation's `@allow`
  roles. Roles the schema's `Role` enum doesn't declare are ignored. A
  refusal is a GraphQL error with `extensions.code: "PERMISSION_DENIED"`, and
  no transaction opens.
- **IDs:** handlers see UUIDs. Wire IDs are 26 lowercase Crockford base32
  characters; uppercase is accepted, anything else is `BAD_USER_INPUT`
  before any transaction. `newId()` makes UUIDv7s that sort in creation order.
- **Results** are checked against the schema inside the transaction, so a
  result that can't be sent rolls back instead of committing.
- **Declared errors:** a payload whose `errors` list isn't empty is returned
  as it is, and the operation's writes are rolled back.
- **Anything else a handler throws** is rolled back, logged with its cause
  (SQL error code, constraint and so on) and returned as
  `Unexpected error.` with `INTERNAL_SERVER_ERROR`, the same as Yoga's masking.
- `notBuilt()` stands in for an operation that isn't written yet: it counts
  for the one-to-one match, is named in a startup warning, and answers
  `NOT_IMPLEMENTED` after the role and scope checks.

Not built yet: the generated response for each operation, refusing response
shapes not every surface can carry, the wire forms of `Date`, `DateTime`,
`Decimal` and `Cursor` (they pass through unchecked), the per-surface code
table beyond GraphQL, and fields with arguments below the root.

## Tests

```
npm install
npm test        # build, type-check, unit and database tests
npm run test:unit
```

Build `pg-tenant-guard` first. Its `file:` link is a symlink, so a rebuild
there is picked up at once. The database tests start one embedded
PostgreSQL 18 cluster per run and give each test file its own database;
they need Node 24 or later for `--test-global-setup`.

## Design notes

In the ideas vault (`C:\agents\ideas`):

- `framework/how-it-works/surfaces.md`: "One execution path", "Error codes"
- `framework/how-it-works/defining-operations.md` and `core-concepts.md`
- `framework/how-it-works/auth.md`: "One function, each adapter's own hook"
- `framework/how-it-works/storage.md`: "IDs"
- `framework/packages/graphql-operation-spec.md`

The plan is `C:\agents\solutions\framework-runtime\spec\solution-spec.draft.yaml`,
component `graphql-command-runner`.
