import {
  getDirectiveValues,
  getNullableType,
  isEnumType,
  isInterfaceType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  isUnionType,
  parse,
  print,
  validate,
  type GraphQLArgument,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLSchema,
} from 'graphql';
import { declaredErrorsField, type Operation } from './schema.ts';

// One rule, from the schema alone, for the fields every surface but GraphQL
// returns for an operation:
// - scalars and enums are included;
// - object types that aren't entities (value types, payloads, pages, errors)
//   are included in full;
// - an entity reached outside any entity is included in full;
// - an entity reached from inside another entity is a link, sent as `{ id }`;
// - fields that take arguments are left out;
// - the payload's declared errors come with `__typename` and each member's fields.
// A shape not every surface can carry faithfully is a startup problem.

/** A type exposes an entity when it carries `@spec(path: "entities.<entity>")`, as the operation spec format says. */
const ENTITY_PATH = /^entities\.[a-z0-9]+(?:-[a-z0-9]+)*$/;

// Asked of every object in every result, so each type is worked out once.
const entityTypes = new WeakMap<GraphQLObjectType, boolean>();

export function isEntityType(schema: GraphQLSchema, type: GraphQLObjectType): boolean {
  let entity = entityTypes.get(type);
  if (entity === undefined) {
    entity = false;
    const spec = schema.getDirective('spec');
    try {
      const values = spec && type.astNode ? (getDirectiveValues(spec, type.astNode) as { path?: unknown } | undefined) : undefined;
      entity = typeof values?.path === 'string' && ENTITY_PATH.test(values.path);
    } catch {
      // An invalid @spec marks nothing.
    }
    entityTypes.set(type, entity);
  }
  return entity;
}

interface Walk {
  schema: GraphQLSchema;
  operation: string;
  problems: string[];
}

function refuse(walk: Walk, path: string, what: string): string {
  walk.problems.push(`${walk.operation}'s generated response would hold ${what} at ${path}, which not every surface can carry`);
  return '';
}

/** The selection set for a value of `type` at `path`, or '' for a leaf. */
function selectType(walk: Walk, type: GraphQLOutputType, path: string, insideEntity: boolean, stack: readonly GraphQLObjectType[]): string {
  let t = getNullableType(type) as GraphQLOutputType;
  if (isListType(t)) {
    const item = t.ofType as GraphQLOutputType;
    if (!isNonNullType(item)) return refuse(walk, path, 'a list whose items may be null');
    t = item.ofType;
    if (isListType(t)) return refuse(walk, path, 'a list of lists');
  }
  if (isScalarType(t) || isEnumType(t)) return '';
  if (isUnionType(t)) return refuse(walk, path, `a union (${t.name})`);
  if (isInterfaceType(t)) return refuse(walk, path, `an interface (${t.name})`);
  if (!isObjectType(t)) return refuse(walk, path, `an unsupported type (${String(t)})`);
  return selectObject(walk, t, path, insideEntity, stack, false);
}

function selectObject(
  walk: Walk,
  type: GraphQLObjectType,
  path: string,
  insideEntity: boolean,
  stack: readonly GraphQLObjectType[],
  isPayload: boolean,
): string {
  const s = walk.schema;
  if (type === s.getQueryType() || type === s.getMutationType() || type === s.getSubscriptionType()) {
    walk.problems.push(`${walk.operation}'s generated response would reach the root type ${type.name} at ${path}, so one document could run several operations`);
    return '';
  }
  const entity = isEntityType(walk.schema, type);
  if (entity && insideEntity) {
    const id = type.getFields()['id'];
    // A link is sent as its entity's ID, so the ID must always be there: `id: ID!`.
    if (!id || !isNonNullType(id.type) || id.type.ofType !== walk.schema.getType('ID')) {
      return refuse(walk, path, `a link to ${type.name}, which has no id: ID! field`);
    }
    return '{ id }';
  }
  if (stack.includes(type)) return refuse(walk, path, `${type.name} inside itself`);
  const errorsField = isPayload ? declaredErrorsField(type, walk.schema) : undefined;
  const parts: string[] = [];
  for (const field of Object.values(type.getFields())) {
    if (field.args.length > 0) continue;
    const fieldPath = `${path}.${field.name}`;
    if (field === errorsField) {
      parts.push(`${field.name} ${selectDeclaredErrors(walk, field.type, fieldPath)}`);
      continue;
    }
    const sub = selectType(walk, field.type, fieldPath, insideEntity || entity, [...stack, type]);
    parts.push(sub ? `${field.name} ${sub}` : field.name);
  }
  if (parts.length === 0) return refuse(walk, path, `${type.name}, which has no field without arguments`);
  return `{ ${parts.join(' ')} }`;
}

function selectDeclaredErrors(walk: Walk, type: GraphQLOutputType, path: string): string {
  const list = getNullableType(type);
  if (!isListType(list) || !isNonNullType(list.ofType)) return refuse(walk, path, 'a list whose items may be null');
  const union = list.ofType.ofType;
  if (!isUnionType(union)) return refuse(walk, path, 'declared errors that are not a union');
  const members = union.getTypes().map((member) => {
    const fields = selectObject(walk, member, `${path}(${member.name})`, false, [], false);
    return `... on ${member.name} ${fields}`;
  });
  return `{ __typename ${members.join(' ')} }`;
}

function variableType(arg: GraphQLArgument): string {
  // A non-null argument with a default may be left out, so its variable may be too.
  return arg.defaultValue !== undefined && isNonNullType(arg.type) ? String(arg.type.ofType) : String(arg.type);
}

/**
 * The GraphQL document every surface but GraphQL runs for `operation`: its
 * variables are the operation's arguments, named the same, and it selects
 * what the rule above gives. Returns problems instead when it can't be made.
 */
export function generateResponseDocument(schema: GraphQLSchema, operation: Operation): { document?: string; problems: string[] } {
  const walk: Walk = { schema, operation: operation.name, problems: [] };
  const { field } = operation;
  const result = getNullableType(field.type) as GraphQLOutputType;
  const selection = isObjectType(result)
    ? selectObject(walk, result, field.name, false, [], operation.declaresErrors)
    : selectType(walk, field.type, field.name, false, []);
  if (walk.problems.length > 0) return { problems: walk.problems };

  const variables = field.args.map((a) => `$${a.name}: ${variableType(a)}`).join(', ');
  const args = field.args.map((a) => `${a.name}: $${a.name}`).join(', ');
  const text =
    `${operation.kind} ${operation.name}${variables ? `(${variables})` : ''} ` +
    `{ ${field.name}${args ? `(${args})` : ''} ${selection} }`;
  const document = parse(text);
  const invalid = validate(schema, document);
  if (invalid.length > 0) {
    return { problems: invalid.map((e) => `${operation.name}'s generated response document doesn't validate: ${e.message}`) };
  }
  return { document: print(document), problems: [] };
}
