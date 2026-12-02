---
version: "0.1.2"
level: auto
processes:
  design: copilot
  implementation: auto
  testing: auto
  documentation: auto
---

This format is based on [AI-DECLARATION.md](https://ai-declaration.md/en/0.1.2).

## Notes

- Written by Claude (Opus 5.5), an AI coding agent, in two unattended sessions from briefs: the first slice before the plan was reviewed, then a second session bringing it in line with the approved plan (outcome table, operations as plain data, reserved argument names, framework scalar wire forms, generated response documents, refusing unsupported response shapes; the `notBuilt()` stand-in removed). A later Claude session repaired the tests after the tenant guard was hardened and added one operation per document, `badInput` for handlers, a `searchPath` setting and naming the operation when a response would reach a root type. A later Claude session removed the `searchPath` setting again when the tenant guard was simplified. Another added idempotency keys. The design came from the owner's design notes and solution plan; the code, tests and documentation are Claude's. Nobody has reviewed the code.
- What checks exist: unit tests, run against a stand-in for postgres.js, for the ID encoding and UUIDv7 ordering; every startup refusal (one-to-one matching, `@allow`, `@effect`, reserved argument names, each unsupported response shape, links without IDs); role and scope checks; ID conversion in arguments, lists and input objects from literals and variables; the wire forms of `Date`, `DateTime` and `Decimal` in and out, and refusing malformed ones; the outcome table, `outcomeCode` and reading outcomes back from results; the generated response documents, including on the spec format's example schema and media-wishlist-service's schema; result checking, masking and logging, including a scope change the tenant guard reports. After a review by another AI agent found two defects by probe (root types used as field types let one operation run others, and non-ASCII characters that case-fold to ASCII passed as IDs), both were fixed with tests that reproduce them. Tests against a real PostgreSQL 18.7 (embedded-postgres) cover tenant isolation, all-or-nothing writes on declared errors, thrown errors, bad results and constraint violations, read-only queries, the caller's settings inside the transaction and their absence after it on the same connection, a generated response document run end to end, the framework scalars through Postgres and back, and refusing an untrusted database at startup, and a handler that moves the tenant or leaves a temporary table being rolled back and masked. For idempotency keys: unit tests for which operations take the key, refusing a key where none is taken or one of the wrong length, and refusing to start without the key table; database tests for a repeat returning the first result without running the handler, roles and scopes checked on a repeat, other arguments or another operation refused, nothing remembered after a failure or a declared error, keys kept apart by tenant and user, and concurrent duplicates running once (and running again after the first fails).
- What doesn't: no human code review, no security audit, no fuzzing, no tests through any surface (GraphQL, Connect, MCP, REST, JSON-RPC), and no test of idempotency keys through a surface or under a non-default transaction isolation level.
