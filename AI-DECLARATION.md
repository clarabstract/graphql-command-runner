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

- Written by Claude (Opus 5.5), an AI coding agent, in one unattended session from a brief. The design came from the owner's design notes and solution plan; the code, tests and documentation are Claude's. Nobody has reviewed the code.
- What checks exist: unit tests for the ID encoding and UUIDv7 ordering, every startup refusal, role and scope checks, ID conversion in arguments, lists and input objects, result checking, masking and logging, run against a stand-in for postgres.js; and tests against a real PostgreSQL 18.7 (embedded-postgres) for tenant isolation, all-or-nothing writes on declared errors, thrown errors, bad results and constraint violations, read-only queries, the caller's settings inside the transaction, and refusing an untrusted database at startup.
- What doesn't: no human code review, no security audit, no fuzzing, and nothing for the parts not built yet (generated responses, unsupported response shapes, the framework's date and decimal scalars, surfaces other than GraphQL).
