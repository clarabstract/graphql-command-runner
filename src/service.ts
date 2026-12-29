// A service's definition, read and checked as a whole, with no database.
import { print, type GraphQLSchema } from 'graphql';
import { checkDocument, type CheckedDocument } from './documents.ts';
import { checkLabelsReturned, describeEntities } from './entity-labels.ts';
import { checkTypesAgainstSpecs, readEntitySpecs, type EntitySpecs } from './entity-specs.ts';
import { checkEdits, checkSharedRoles } from './edit-checks.ts';
import { ServiceDefinitionError } from './errors.ts';
import { deepFrozen } from './frozen.ts';
import { checkDefaults } from './inputs.ts';
import { snakeCase } from './names.ts';
import { report, type Problems } from './problems.ts';
import { generateResponseDocument, nullIsNotFound, readResponseShape } from './response-shape.ts';
import { buildServiceSchema, checkOperations, checkRootTypesUnreachable, declaredRoles, type Operation } from './service-schema.ts';
import { checkReferences, describeReferences, describeTypes } from './spec-references.ts';
import type { EntityDescription, OperationDescription, ResponseShape, ServiceDefinition, ServiceDescription, SharedEntityDescription, TypeDescription } from './types.ts';

/** An operation with everything the schema alone decides about it. */
export interface PreparedOperation extends Operation {
  readonly responseShape: ResponseShape;
  readonly responseDocument: string;
  /** Whether a null result means nothing was found. */
  readonly nullIsNotFound: boolean;
  /** The scope a caller needs. */
  readonly scope: string;
}

export interface PreparedService {
  readonly name: string;
  readonly schema: GraphQLSchema;
  readonly specs: EntitySpecs;
  readonly scopes: ServiceDescription['scopes'];
  readonly roles: ServiceDescription['roles'];
  readonly operations: readonly PreparedOperation[];
  /** What `describeService` gives for each operation, in the same order. */
  readonly operationDescriptions: readonly OperationDescription[];
  readonly entities: readonly EntityDescription[];
  /** What `describeService` gives, and what the startup check goes by. */
  readonly sharedEntities: readonly SharedEntityDescription[];
  readonly types: readonly TypeDescription[];
  /** Each generated document, already checked, by its text. */
  readonly checked: ReadonlyMap<string, CheckedDocument>;
}

const SERVICE_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** The author's definition, copied, so that nothing done to it later changes the service. */
export function copyDefinition({ name, schema, entitySpecs }: ServiceDefinition): ServiceDefinition {
  return { name, schema, entitySpecs: Array.isArray(entitySpecs) ? [...(entitySpecs as readonly string[])] : [] };
}

/** The entities every tenant reads, in the order of their specs. */
function describeShared(specs: EntitySpecs): SharedEntityDescription[] {
  return [...specs].flatMap(([entity, spec]) => {
    if (!spec?.shared) return [];
    const { add, change, remove } = spec.shared;
    return [{ entity, table: snakeCase(entity), add, change, remove }];
  });
}

/**
 * Reads a definition, and adds every problem it has to `problems`. There is no
 * `service` when it has any, and no `operationNames` when its schema doesn't
 * say what they are.
 */
export function prepareService(definition: ServiceDefinition, problems: Problems): { service?: PreparedService; operationNames?: readonly string[] } {
  const before = problems.length;
  const { name } = definition;
  if (typeof name !== 'string' || !SERVICE_NAME.test(name)) {
    report(problems, 'service_name_invalid', String(name), 'a service name is words of the letters a to z and digits, joined by single hyphens, starting with a letter');
  }
  const scopes = { read: `${name}:read`, write: `${name}:write`, admin: `${name}:admin` };
  // Read first, because which operations are edits depends on them. The schema's problems still come first.
  const specProblems: Problems = [];
  const specs = readEntitySpecs(definition.entitySpecs, specProblems);
  const built = buildServiceSchema(definition.schema, specs, problems);
  problems.push(...specProblems);
  if (!built) return {};

  const { schema } = built;
  const operationNames = built.operations.map((op) => op.name);
  checkOperations(built, problems);
  checkDefaults(schema, problems);
  const beforeRoots = problems.length;
  checkRootTypesUnreachable(schema, problems);
  // A result that could hold a root type has no shape, so no document is made from what is left of one.
  const shapesAreWhole = problems.length === beforeRoots;

  const operations: PreparedOperation[] = [];
  const checked = new Map<string, CheckedDocument>();
  for (const operation of built.operations) {
    const responseShape = readResponseShape(schema, operation, problems);
    if (!responseShape || !shapesAreWhole) continue;
    const check = checkDocument(schema, generateResponseDocument(operation, responseShape));
    if ('errors' in check) {
      const { message } = check.errors[0]!;
      if (!check.tooLarge) throw new Error(`The document generated for ${operation.name} is not valid: ${message}`);
      report(problems, 'response_document_too_large', operation.name, `its generated document is too large: ${message}`);
      continue;
    }
    const responseDocument = print(check.document);
    checked.set(responseDocument, check);
    operations.push({
      ...operation,
      responseShape: deepFrozen(responseShape),
      responseDocument,
      nullIsNotFound: nullIsNotFound(schema, operation),
      scope: operation.kind === 'query' ? scopes.read : scopes.write,
    });
  }
  checkTypesAgainstSpecs(built, specs, problems);
  checkReferences(built, specs, problems);
  checkEdits(built, specs, problems);
  checkSharedRoles(built, specs, problems);
  checkLabelsReturned(built, specs, problems);
  if (problems.length > before) return { operationNames };
  const roles = declaredRoles(schema).map(({ name: role, description, marked }) => ({ name: role, description, chat: marked || role === 'CHAT' }));
  const operationDescriptions = operations.map((op): OperationDescription => ({
    name: op.name,
    kind: op.kind,
    description: op.description,
    roles: op.roles,
    scope: op.scope,
    effect: op.effect,
    idempotent: op.idempotent,
    responseDocument: op.responseDocument,
    responseShape: op.responseShape,
    ...describeReferences(schema, specs, op),
  }));
  return {
    operationNames,
    service: { name, schema, specs, scopes, roles, operations, operationDescriptions, entities: describeEntities(specs), sharedEntities: deepFrozen(describeShared(specs)), types: describeTypes(built, specs), checked },
  };
}

/** What `describeService` gives for a service that has no problem. */
export function descriptionOf({ name, schema, roles, scopes, operationDescriptions, entities, sharedEntities, types }: PreparedService): ServiceDescription {
  return Object.freeze({
    name,
    description: schema.description ?? null,
    // Not frozen: graphql-js keeps notes of its own on it.
    schema,
    roles: deepFrozen(roles),
    scopes: deepFrozen(scopes),
    operations: deepFrozen(operationDescriptions),
    entities: deepFrozen(entities),
    sharedEntities,
    types: deepFrozen(types),
  });
}

/**
 * Describes the service `createCommandRunner` would run from the
 * same definition. It needs no database and no handlers, and gives
 * no way to run an operation.
 *
 * An operation's result, and its generated document, hold fields
 * chosen from the schema by one rule:
 *
 * - Scalars, enums and value types are included, in full.
 * - An entity the operation returns, directly or inside its
 *   payload, page or declared error, is included in full. An entity
 *   is an object type whose `@spec` has an entity as its `path`. An
 *   object type that doesn't say whether it is one is refused, as
 *   `object_type_without_spec` says.
 * - A link from that entity to another is that entity's ID, and a
 *   list of links is a list of IDs.
 * - A service where one of these fields takes arguments is refused,
 *   as `field_takes_arguments` says.
 *
 * It also gives out each entity's properties, lifecycles and label,
 * and what in the schema refers to them. Every property an entity's
 * label needs is on one object the service returns, as
 * `entity_label_not_returned` says. A link there is only an ID, so
 * showing the linked record's own label takes another read.
 *
 * And it gives out which entities every tenant reads, with the name
 * of each one's table and the roles that may write to it, so whoever
 * sets up the database doesn't read the entity specs again. It has
 * seen no database, so `sharedEntities` says what a setup checks
 * before it grants anything.
 *
 * @throws {ServiceDefinitionError} The definition has a problem
 *   that `ServiceCheck` lists, other than one about handlers or
 *   `schemas`.
 */
export function describeService(definition: ServiceDefinition): ServiceDescription {
  const problems: Problems = [];
  const { service } = prepareService(copyDefinition(definition), problems);
  if (!service) throw new ServiceDefinitionError(problems);
  return descriptionOf(service);
}
