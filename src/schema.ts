import { readFile } from 'node:fs/promises';
import {
  buildASTSchema,
  concatAST,
  getDirectiveValues,
  getNamedType,
  isEnumType,
  isInterfaceType,
  isNonNullType,
  isObjectType,
  isUnionType,
  parse,
  validateSchema,
  type DocumentNode,
  type GraphQLDirective,
  type GraphQLField,
  type GraphQLObjectType,
  type GraphQLSchema,
} from 'graphql';
import { IDEMPOTENCY_KEY, withIdempotencyKeys } from './idempotency.ts';

/** Reads SDL files, such as a service's `schema.graphql` and `framework.graphql`. */
export async function loadTypeDefs(files: readonly string[]): Promise<string[]> {
  return Promise.all(files.map((file) => readFile(file, 'utf8')));
}

/**
 * Parses the SDL sources, joins them and builds one schema, as the operation
 * spec format says to. Refuses the argument names the framework reserves,
 * then adds the idempotency key argument to every mutation not declared
 * idempotent.
 */
export function buildServiceSchema(typeDefs: readonly string[]): { schema?: GraphQLSchema; problems: string[] } {
  if (!Array.isArray(typeDefs) || typeDefs.length === 0) return { problems: ['no schema was given'] };
  let document: DocumentNode;
  let schema: GraphQLSchema;
  try {
    document = concatAST(typeDefs.map((sdl) => parse(sdl)));
    schema = buildASTSchema(document);
  } catch (error) {
    return { problems: [`the schema doesn't build: ${(error as Error).message}`] };
  }
  const invalid = validateSchema(schema);
  if (invalid.length > 0) return { problems: invalid.map((e) => `the schema is invalid: ${e.message}`) };

  const problems: string[] = [];
  for (const root of [schema.getQueryType(), schema.getMutationType()]) {
    for (const field of Object.values(root?.getFields() ?? {})) {
      for (const arg of field.args) {
        if (RESERVED_ARGUMENT_NAMES.includes(arg.name)) {
          problems.push(`${field.name} has an argument named ${arg.name}, which the framework reserves`);
        }
      }
    }
  }
  const mutation = schema.getMutationType();
  if (!mutation || problems.length > 0) return { schema, problems };
  const effect = schema.getDirective('effect');
  const keyed = new Set(Object.values(mutation.getFields()).filter((f) => !declaredIdempotent(effect, f)).map((f) => f.name));
  if (keyed.size === 0) return { schema, problems };
  return { schema: buildASTSchema(withIdempotencyKeys(document, mutation.name, keyed)), problems };
}

/** `@effect(idempotent: true)`. An invalid `@effect` counts as not idempotent; `readOperations` reports it. */
function declaredIdempotent(effect: GraphQLDirective | null | undefined, field: GraphQLField<unknown, unknown>): boolean {
  if (!effect || !field.astNode) return false;
  try {
    return getDirectiveValues(effect, field.astNode)?.['idempotent'] === true;
  } catch {
    return false;
  }
}

export type OperationKind = 'query' | 'mutation';

export type Effect = 'WRITE' | 'DESTRUCTIVE';

/** The argument names the framework adds to operations itself, so a schema may not use them. */
export const RESERVED_ARGUMENT_NAMES: readonly string[] = Object.freeze(['idempotencyKey', 'tenant']);

export interface Operation {
  name: string;
  kind: OperationKind;
  description: string | null;
  /** The roles `@allow` lets call it. */
  allow: readonly string[];
  /** `@effect(kind:)`: null for a query. */
  effect: Effect | null;
  /** `@effect(idempotent:)`: false for a query. */
  idempotent: boolean;
  /** Whether it takes the framework's idempotency key: a mutation not declared idempotent. */
  takesKey: boolean;
  field: GraphQLField<unknown, unknown>;
  /** Whether the result is a payload with a declared `errors` list. */
  declaresErrors: boolean;
}

/** The `errors` field of a payload, when it is a non-null list of a union whose members all implement `Error`. */
export function declaredErrorsField(type: GraphQLObjectType, schema: GraphQLSchema): GraphQLField<unknown, unknown> | undefined {
  const errors = type.getFields()['errors'];
  if (!errors) return undefined;
  const member = getNamedType(errors.type);
  if (!isUnionType(member)) return undefined;
  const errorInterface = schema.getType('Error');
  if (!errorInterface) return undefined;
  const members = member.getTypes();
  return members.length > 0 && members.every((t) => t.getInterfaces().includes(errorInterface as never)) ? errors : undefined;
}

function payloadDeclaresErrors(field: GraphQLField<unknown, unknown>, schema: GraphQLSchema): boolean {
  const result = isNonNullType(field.type) ? field.type.ofType : field.type;
  return isObjectType(result) && declaredErrorsField(result, schema) !== undefined;
}

/** The values of the schema's `Role` enum: the only roles a caller can hold for this service. */
export function declaredRoles(schema: GraphQLSchema): Set<string> {
  const role = schema.getType('Role');
  return new Set(isEnumType(role) ? role.getValues().map((v) => v.name) : []);
}

function directiveArgs<T>(
  directive: GraphQLDirective | null | undefined,
  field: GraphQLField<unknown, unknown>,
  problems: string[],
): T | undefined {
  if (!directive || !field.astNode) return undefined;
  try {
    return getDirectiveValues(directive, field.astNode) as T | undefined;
  } catch (error) {
    problems.push(`${field.name} has an invalid @${directive.name}: ${(error as Error).message}`);
    return undefined;
  }
}

/** Every query and mutation, with what the runner needs from its directives, plus anything that stops it being served. */
export function readOperations(schema: GraphQLSchema): { operations: Operation[]; problems: string[] } {
  const problems: string[] = [];
  const operations: Operation[] = [];
  const allowDirective = schema.getDirective('allow');
  const effectDirective = schema.getDirective('effect');
  if (!allowDirective) problems.push('the schema declares no @allow directive; include framework.graphql');
  if (!effectDirective) problems.push('the schema declares no @effect directive; include framework.graphql');

  const subscription = schema.getSubscriptionType();
  if (subscription) {
    problems.push(`subscriptions aren't supported: ${Object.keys(subscription.getFields()).join(', ')}`);
  }

  const roots: [OperationKind, GraphQLObjectType | null | undefined][] = [
    ['query', schema.getQueryType()],
    ['mutation', schema.getMutationType()],
  ];
  for (const [kind, root] of roots) {
    if (!root) continue;
    for (const field of Object.values(root.getFields())) {
      let allow: string[] = [];
      const allowValues = directiveArgs<{ roles?: string[] }>(allowDirective, field, problems);
      if (allowValues?.roles && allowValues.roles.length > 0) allow = allowValues.roles;
      else if (allowValues) problems.push(`${field.name} allows no roles`);
      else if (allowDirective && !problems.some((p) => p.startsWith(`${field.name} has an invalid @allow`))) {
        problems.push(`${field.name} has no @allow, so no role may call it`);
      }

      const effectValues = directiveArgs<{ kind: Effect; idempotent: boolean }>(effectDirective, field, problems);
      if (kind === 'query' && effectValues) problems.push(`${field.name} is a query, so it can't have an @effect`);
      if (kind === 'mutation' && effectDirective && !effectValues && !problems.some((p) => p.startsWith(`${field.name} has an invalid @effect`))) {
        problems.push(`${field.name} is a mutation with no @effect`);
      }

      operations.push({
        name: field.name,
        kind,
        description: field.description ?? null,
        allow,
        effect: kind === 'mutation' ? (effectValues?.kind ?? null) : null,
        idempotent: kind === 'mutation' ? (effectValues?.idempotent ?? false) : false,
        takesKey: field.args.some((a) => a.name === IDEMPOTENCY_KEY),
        field,
        declaresErrors: payloadDeclaresErrors(field, schema),
      });
    }
  }
  problems.push(...unservableFields(schema), ...rootTypesBelowTheRoot(schema));
  return { operations, problems };
}

/**
 * Places where a root type could appear below the root: as a field's type,
 * a union's member, or through an interface it implements. graphql-js would
 * run the root type's resolvers there, so one operation could run others, or
 * a mutation could run inside a query.
 */
function rootTypesBelowTheRoot(schema: GraphQLSchema): string[] {
  const roots = new Set<unknown>([schema.getQueryType(), schema.getMutationType(), schema.getSubscriptionType()].filter(Boolean));
  const problems: string[] = [];
  const why = 'operations are only reachable from the root';
  for (const type of Object.values(schema.getTypeMap())) {
    if (type.name.startsWith('__')) continue;
    if (isObjectType(type) || isInterfaceType(type)) {
      for (const field of Object.values(type.getFields())) {
        const named = getNamedType(field.type);
        if (roots.has(named)) problems.push(`${type.name}.${field.name} returns the root type ${named.name}; ${why}`);
      }
    }
    if (isUnionType(type)) {
      for (const member of type.getTypes()) {
        if (roots.has(member)) problems.push(`${type.name} has the root type ${member.name} as a member; ${why}`);
      }
    }
    if (isObjectType(type) && roots.has(type)) {
      for (const i of type.getInterfaces()) problems.push(`${type.name} implements ${i.name}; a root type may not implement an interface`);
    }
  }
  return problems;
}

/**
 * Non-null fields below the root that take arguments. The runner resolves
 * only root fields, so such a field could only ever fail.
 */
function unservableFields(schema: GraphQLSchema): string[] {
  const roots = new Set([schema.getQueryType(), schema.getMutationType(), schema.getSubscriptionType()]);
  const problems: string[] = [];
  for (const type of Object.values(schema.getTypeMap())) {
    if (!isObjectType(type) || roots.has(type) || type.name.startsWith('__')) continue;
    for (const field of Object.values(type.getFields())) {
      if (field.args.length > 0 && isNonNullType(field.type)) {
        problems.push(`${type.name}.${field.name} takes arguments and is non-null, but only operations can take arguments`);
      }
    }
  }
  return problems;
}
