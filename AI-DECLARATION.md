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

- Written by Claude, an AI coding agent, in several unattended sessions from briefs. The latest one rewrote the source to match a public API contract that the owner approved: one `execute` that resolves to an outcome, entity specs, generated documents and response shapes, document and response limits, a startup check, roles that count, versions for edits, records every tenant shares, a record of who ran each mutation, idempotency keys and failure records that hold no message text. The design came from the owner's design notes and that contract; the code, tests and documentation are Claude's. Nobody has reviewed the code.
- What checks exist: unit tests, run against a stand-in for postgres.js, for every reason a service definition is refused, the generated documents and response shapes, the document rules and limits, role and scope checks, the wire forms of IDs and scalars, results that don't fit the schema, and what is logged for a failure. Tests against a real PostgreSQL 18.7 (embedded-postgres) cover tenant isolation, all-or-nothing writes, read-only queries, the caller's settings inside the transaction and their absence after it, handlers that end or change their transaction or hide a failed query, a lost connection, idempotency keys (repeats, other arguments, concurrent duplicates, keys kept apart by tenant and user), edits based on an outdated version (alone, together and at once), shared records, the record of who ran what, and the ways the startup check refuses a database.
- What doesn't: no human code review, no security audit, no fuzzing, no tests through any surface (GraphQL, Connect, MCP, REST, JSON-RPC), no test through a connection pooler or against a replica, and no test of idempotency keys under a non-default transaction isolation level.
