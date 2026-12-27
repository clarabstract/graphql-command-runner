/**
 * What the framework declares for every service, added to each schema. The
 * text of framework-declarations.graphql in spec-component v0.7:
 * https://github.com/clarabstract/spec-component/blob/v0.7/references/framework-declarations.graphql
 */
export const FRAMEWORK_DECLARATIONS = `# Declarations the framework merges into every schema. An app schema
# never repeats them. Copied into each service's spec/ as
# framework.graphql so the schema parses on its own.

scalar Date
scalar DateTime
scalar Decimal
scalar Cursor

interface Error {
  message: String!
}

"""The record the operation addresses doesn't exist."""
type NotFound implements Error {
  message: String!
}

enum Effect {
  """Writes or changes records."""
  WRITE
  """Deletes a record or moves it into a final state."""
  DESTRUCTIVE
}

directive @effect(kind: Effect!, idempotent: Boolean! = false) on FIELD_DEFINITION
directive @calls(provider: String!, sends: [String!]!) on FIELD_DEFINITION
directive @allow(roles: [Role!]!) on FIELD_DEFINITION
directive @spec(
  path: String
  creates: [String!]
  performs: [String!]
  changes: [String!]
  removes: [String!]
  enforces: [String!]
  requires: [String!]
  applies: [String!]
  serves: [String!]
) on SCHEMA | OBJECT | FIELD_DEFINITION | ARGUMENT_DEFINITION | ENUM | SCALAR | INPUT_OBJECT | INPUT_FIELD_DEFINITION
directive @emits(events: [String!]!) on FIELD_DEFINITION
directive @tags(names: [String!]!) on FIELD_DEFINITION
`;

/** What the runner adds to those, as `ServiceDefinition` describes. */
export const RUNNER_DECLARATIONS = `
"""This role counts for a caller without the service's admin scope."""
directive @chat on ENUM_VALUE

"""This isn't the new value of a property of a record the operation acts on."""
directive @notNewValue on ARGUMENT_DEFINITION | INPUT_FIELD_DEFINITION

"""One record, and the version of it that an edit was based on."""
input RecordVersion {
  id: ID!
  """The record's \`version\` when it was last read."""
  version: Int!
}
`;
