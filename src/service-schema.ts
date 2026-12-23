// The service's GraphQL schema with the framework's declarations added, and
// what its directives say about each operation.
import {
  buildASTSchema,
  concatAST,
  getDirectiveValues,
  getNamedType,
  isAbstractType,
  isEnumType,
  isInterfaceType,
  isObjectType,
  parse,
  validateSchema,
  visit,
  Kind,
  Source,
  type DefinitionNode,
  type DirectiveNode,
  type DocumentNode,
  type GraphQLArgument,
  type GraphQLEnumType,
  type GraphQLField,
  type GraphQLInputField,
  type GraphQLInputObjectType,
  type GraphQLObjectType,
  type GraphQLSchema,
  type InputValueDefinitionNode,
  type ObjectTypeDefinitionNode,
  type ObjectTypeExtensionNode,
} from 'graphql';
import { FRAMEWORK_DECLARATIONS } from './framework.ts';
import { IDEMPOTENCY_KEY, MAX_KEY_LENGTH } from './idempotency.ts';
import { report, type Problems } from './problems.ts';
import { applyScalarRules } from './scalars.ts';

/** The argument names the framework adds to operations itself, so a schema may not use them. */
const RESERVED_ARGUMENT_NAMES: readonly string[] = [IDEMPOTENCY_KEY, 'tenant'];

const KEY_ARGUMENT: InputValueDefinitionNode = (() => {
  const document = parse(
    `type T { f(
      "Optional, 1 to ${MAX_KEY_LENGTH} characters. A repeat of this call with the same key, by the same user in the same tenant and with the same arguments, runs nothing and returns the first call's result. The same key with other arguments, or on another operation, is refused."
      ${IDEMPOTENCY_KEY}: String
    ): Int }`,
    { noLocation: true },
  );
  return (document.definitions[0] as ObjectTypeDefinitionNode).fields![0]!.arguments![0]!;
})();

export interface Operation {
  readonly name: string;
  readonly kind: 'query' | 'mutation';
  readonly description: string | null;
  /** The roles `@allow` lets call it. */
  readonly roles: readonly string[];
  readonly effect: 'WRITE' | 'DESTRUCTIVE' | null;
  readonly idempotent: boolean;
  /** Whether it takes an `idempotencyKey`. */
  readonly keyed: boolean;
  readonly field: GraphQLField<unknown, unknown>;
}

export interface ServiceSchema {
  readonly schema: GraphQLSchema;
  /** The service's own definitions, without the framework's. */
  readonly document: DocumentNode;
  /** Queries, then mutations, each in schema order. */
  readonly operations: readonly Operation[];
}

/** The arguments of a field's `@name`, or undefined when it has none. `buildServiceSchema` has checked them. */
function directiveOn<T>(schema: GraphQLSchema, name: string, field: GraphQLField<unknown, unknown>): T | undefined {
  return getDirectiveValues(schema.getDirective(name)!, field.astNode!) as T | undefined;
}

/** The `path` of the `@spec` on a type, field or argument. A type's may be on an extension of it. */
export function specPathOf(
  schema: GraphQLSchema,
  on: GraphQLObjectType | GraphQLInputObjectType | GraphQLEnumType | GraphQLField<unknown, unknown> | GraphQLInputField | GraphQLArgument,
): string | undefined {
  for (const node of [on.astNode, ...('extensionASTNodes' in on ? on.extensionASTNodes : [])]) {
    const path = node && getDirectiveValues(schema.getDirective('spec')!, node)?.['path'];
    if (typeof path === 'string') return path;
  }
  return undefined;
}

/**
 * Builds the schema as served, and reports every `schema_invalid` problem. No
 * schema comes back when there is one: nothing further can be said of it.
 */
export function buildServiceSchema(text: unknown, problems: Problems): ServiceSchema | undefined {
  const invalid = (error: unknown) => {
    const { message, locations } = error as { message?: unknown; locations?: readonly { line: number; column: number }[] };
    const at = locations?.[0];
    report(problems, 'schema_invalid', 'schema', `${String(message)}${at ? ` (at ${at.line}:${at.column})` : ''}`);
  };
  if (typeof text !== 'string') {
    report(problems, 'schema_invalid', 'schema', 'it is not text');
    return undefined;
  }

  let document: DocumentNode;
  let merged: DocumentNode;
  let schema: GraphQLSchema;
  try {
    document = parse(new Source(text, 'schema'));
    const framework = parse(new Source(FRAMEWORK_DECLARATIONS, 'framework declarations'));
    const extended = frameworkExtensions(framework, document);
    if (extended.length > 0) {
      for (const name of extended) report(problems, 'schema_invalid', 'schema', `it extends ${name}, which the framework declares`);
      return undefined;
    }
    merged = concatAST([document, framework]);
    schema = buildASTSchema(merged);
    const errors = validateSchema(schema);
    if (errors.length > 0) {
      errors.forEach(invalid);
      return undefined;
    }
  } catch (error) {
    // buildASTSchema joins every error it found into one message, a paragraph each.
    for (const message of String((error as Error).message).split('\n\n')) invalid({ message, locations: (error as { locations?: unknown }).locations });
    return undefined;
  }

  const role = schema.getType('Role');
  if (!isEnumType(role)) report(problems, 'schema_invalid', 'schema', 'Role is not an enum');
  const before = problems.length;
  checkDirectiveValues(schema, merged, invalid);
  if (problems.length > before || !isEnumType(role)) return undefined;

  const mutation = schema.getMutationType();
  const keyed = new Set<string>();
  for (const field of Object.values(mutation?.getFields() ?? {})) {
    const idempotent = directiveOn<{ idempotent?: boolean }>(schema, 'effect', field)?.idempotent === true;
    if (!idempotent && !field.args.some((arg) => arg.name === IDEMPOTENCY_KEY)) keyed.add(field.name);
  }
  if (mutation && keyed.size > 0) schema = buildASTSchema(withKeyArguments(merged, mutation.name, keyed), { assumeValid: true });
  applyScalarRules(schema);
  return { schema, document, operations: readOperations(schema, keyed) };
}

/** The framework's types that `document` extends. An extension could change what the runner relies on, such as `Effect`'s values. */
function frameworkExtensions(framework: DocumentNode, document: DocumentNode): string[] {
  const nameOf = (d: DefinitionNode) => ('name' in d && d.name ? d.name.value : undefined);
  const own = new Set(framework.definitions.map(nameOf));
  const isExtension = (d: DefinitionNode) => d.kind.endsWith('Extension') && d.kind !== Kind.SCHEMA_EXTENSION;
  return [...new Set(document.definitions.filter(isExtension).map(nameOf))].filter((name) => name !== undefined && own.has(name)) as string[];
}

/** graphql-js checks that a schema's directives exist and have their arguments, but not that the values fit. */
function checkDirectiveValues(schema: GraphQLSchema, document: DocumentNode, invalid: (error: unknown) => void): void {
  visit(document, {
    Directive(node: DirectiveNode) {
      const directive = schema.getDirective(node.name.value);
      if (!directive) return;
      try {
        getDirectiveValues(directive, { directives: [node] });
      } catch (error) {
        invalid({ message: `@${node.name.value}: ${(error as Error).message}`, locations: (error as { locations?: unknown }).locations });
      }
    },
  });
}

/** `document` with the key argument added to each field of the mutation type named in `keyed`. */
function withKeyArguments(document: DocumentNode, mutationType: string, keyed: ReadonlySet<string>): DocumentNode {
  const addKey = (node: ObjectTypeDefinitionNode | ObjectTypeExtensionNode) =>
    node.name.value !== mutationType
      ? undefined
      : { ...node, fields: node.fields?.map((f) => (keyed.has(f.name.value) ? { ...f, arguments: [...(f.arguments ?? []), KEY_ARGUMENT] } : f)) };
  return visit(document, { ObjectTypeDefinition: addKey, ObjectTypeExtension: addKey });
}

function readOperations(schema: GraphQLSchema, keyed: ReadonlySet<string>): Operation[] {
  const read = (kind: Operation['kind'], root: GraphQLObjectType | null | undefined): Operation[] =>
    Object.values(root?.getFields() ?? {}).map((field) => {
      const effect = kind === 'mutation' ? directiveOn<{ kind: 'WRITE' | 'DESTRUCTIVE'; idempotent: boolean }>(schema, 'effect', field) : undefined;
      return {
        name: field.name,
        kind,
        description: field.description ?? null,
        roles: [...new Set(directiveOn<{ roles: string[] }>(schema, 'allow', field)?.roles ?? [])],
        effect: effect?.kind ?? null,
        idempotent: effect?.idempotent ?? false,
        keyed: kind === 'mutation' && keyed.has(field.name),
        field,
      };
    });
  return [...read('query', schema.getQueryType()), ...read('mutation', schema.getMutationType())];
}

/** Reports what is wrong with the operations themselves: their names, directives and argument names. */
export function checkOperations({ schema, operations }: ServiceSchema, problems: Problems): void {
  for (const name of Object.keys(schema.getSubscriptionType()?.getFields() ?? {})) {
    report(problems, 'subscription_declared', name, 'subscriptions are not supported');
  }
  const queries = new Set(operations.filter((op) => op.kind === 'query').map((op) => op.name));
  for (const op of operations) {
    if (op.kind === 'mutation' && queries.has(op.name)) {
      report(problems, 'operation_name_repeated', op.name, 'it is both a query and a mutation, so one handler cannot serve both');
    }
    if (op.roles.length === 0) report(problems, 'no_roles_allowed', op.name, 'it has no @allow naming a role, so nobody could call it');
    const hasEffect = directiveOn(schema, 'effect', op.field) !== undefined;
    if (op.kind === 'mutation' && !hasEffect) report(problems, 'effect_missing', op.name, 'it is a mutation with no @effect');
    if (op.kind === 'query' && hasEffect) report(problems, 'effect_on_query', op.name, 'it is a query, so it cannot have an @effect');
    for (const arg of op.field.args) {
      // The key the runner itself added is the one allowed use of a reserved name.
      if (!RESERVED_ARGUMENT_NAMES.includes(arg.name) || (arg.name === IDEMPOTENCY_KEY && op.keyed)) continue;
      report(problems, 'argument_name_reserved', `${op.name}.${arg.name}`, `the framework reserves the argument name ${arg.name}`);
    }
  }
}

/**
 * Reports each field that returns the query or mutation type, or an abstract
 * type that may be one: one operation could reach others through it.
 */
export function checkRootTypesUnreachable(schema: GraphQLSchema, problems: Problems): void {
  for (const type of Object.values(schema.getTypeMap())) {
    if (type.name.startsWith('__') || !(isObjectType(type) || isInterfaceType(type))) continue;
    for (const field of Object.values(type.getFields())) {
      const returned = getNamedType(field.type);
      const reached = isAbstractType(returned) ? schema.getPossibleTypes(returned) : [returned];
      const root = reached.find((t) => isRootType(schema, t));
      if (root) report(problems, 'root_type_returned', `${type.name}.${field.name}`, `it can return ${root.name}, and operations are only reachable from the root`);
    }
  }
}

/** Whether `type` is the query or mutation type. */
export function isRootType(schema: GraphQLSchema, type: unknown): boolean {
  return type === schema.getQueryType() || type === schema.getMutationType();
}

/** The values of the schema's `Role` enum, in order. */
export function declaredRoles(schema: GraphQLSchema): { name: string; description: string | null }[] {
  const role = schema.getType('Role');
  return isEnumType(role) ? role.getValues().map((v) => ({ name: v.name, description: v.description ?? null })) : [];
}
