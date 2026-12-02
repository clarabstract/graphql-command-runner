// What an operation's answer looks like on every surface but GraphQL: its
// generated response document, read against the schema, with each link to
// another entity turned from `{ id }` into the bare ID. A surface that
// describes its answers (REST's OpenAPI document) reads the same shape.
import {
  Kind,
  getNullableType,
  isAbstractType,
  isListType,
  isNonNullType,
  isObjectType,
  parse,
  type GraphQLLeafType,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type SelectionSetNode,
} from 'graphql';
import { isEntityType } from './link-positions.ts';

// This walk keeps its own rule rather than `positionOf`, so what the other
// surfaces send stays byte for byte what it was. The two differ in one place:
// a declared error of a result that is itself an entity counts here as inside
// that entity, so an entity held by such an error is sent as its ID though the
// generated document selects it in full.

export type ResponseShape = { nullable: boolean } & (
  | { kind: 'leaf'; type: GraphQLLeafType }
  | { kind: 'typename'; name: string }
  /** An entity reached from inside another entity: sent as its bare ID. */
  | { kind: 'link'; type: GraphQLObjectType }
  | { kind: 'list'; item: ResponseShape }
  | ObjectShape
  /** A payload's declared errors: one object shape per member type. */
  | { kind: 'abstract'; members: ReadonlyMap<string, ObjectShape> }
);

export interface ObjectShape {
  kind: 'object';
  type: GraphQLObjectType;
  fields: readonly (readonly [key: string, shape: ResponseShape])[];
}

/** The shape of the answer to an operation's generated response document. */
export function responseShape(schema: GraphQLSchema, responseDocument: string): ResponseShape {
  const operation = parse(responseDocument).definitions.find((d): d is OperationDefinitionNode => d.kind === Kind.OPERATION_DEFINITION);
  const root = operation && schema.getRootType(operation.operation);
  const selection = operation?.selectionSet.selections[0];
  if (!root || selection?.kind !== Kind.FIELD) throw new TypeError('a generated response document has no root field');
  const field = root.getFields()[selection.name.value];
  if (!field) throw new TypeError(`the schema has no root field ${selection.name.value}`);
  return shapeOf(schema, field.type, selection.selectionSet, false);
}

function shapeOf(schema: GraphQLSchema, type: GraphQLOutputType, selection: SelectionSetNode | undefined, insideEntity: boolean): ResponseShape {
  const nullable = !isNonNullType(type);
  const t = getNullableType(type);
  if (isListType(t)) return { nullable, kind: 'list', item: shapeOf(schema, t.ofType, selection, insideEntity) };
  if (isObjectType(t)) {
    const entity = isEntityType(schema, t);
    if (entity && insideEntity) return { nullable, kind: 'link', type: t };
    return { nullable, ...objectShape(schema, t, selection, insideEntity || entity) };
  }
  if (isAbstractType(t)) {
    const members = new Map(schema.getPossibleTypes(t).map((member) => [member.name, objectShape(schema, member, selection, insideEntity)]));
    return { nullable, kind: 'abstract', members };
  }
  return { nullable, kind: 'leaf', type: t };
}

function objectShape(schema: GraphQLSchema, type: GraphQLObjectType, selection: SelectionSetNode | undefined, insideEntity: boolean): ObjectShape {
  return { kind: 'object', type, fields: fieldsOf(schema, type, selection, insideEntity) };
}

/** The fields `selection` picks on an object of `type`, inline fragments for other types skipped. */
function fieldsOf(schema: GraphQLSchema, type: GraphQLObjectType, selection: SelectionSetNode | undefined, insideEntity: boolean): [string, ResponseShape][] {
  const fields: [string, ResponseShape][] = [];
  for (const node of selection?.selections ?? []) {
    if (node.kind === Kind.FIELD) {
      const key = node.alias?.value ?? node.name.value;
      if (node.name.value === '__typename') {
        fields.push([key, { nullable: false, kind: 'typename', name: type.name }]);
        continue;
      }
      const field = type.getFields()[node.name.value];
      if (!field) throw new TypeError(`${type.name} has no field ${node.name.value}`);
      fields.push([key, shapeOf(schema, field.type, node.selectionSet, insideEntity)]);
    } else if (node.kind === Kind.INLINE_FRAGMENT) {
      if (!node.typeCondition || node.typeCondition.name.value === type.name) fields.push(...fieldsOf(schema, type, node.selectionSet, insideEntity));
    } else {
      throw new TypeError('a generated response document spreads a named fragment');
    }
  }
  return fields;
}

/** `value` as `execute` returned it for the operation, with each link turned into the linked entity's bare ID. */
export function withLinksAsIds(shape: ResponseShape, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  switch (shape.kind) {
    case 'leaf':
    case 'typename':
      return value;
    case 'link':
      return (value as { id?: unknown }).id ?? null;
    case 'list':
      return (value as unknown[]).map((item) => withLinksAsIds(shape.item, item));
    case 'object':
      return objectBody(shape, value);
    case 'abstract': {
      const member = shape.members.get(String((value as { __typename?: unknown }).__typename));
      return member ? objectBody(member, value) : value;
    }
  }
}

function objectBody(shape: ObjectShape, value: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, field] of shape.fields) out[key] = withLinksAsIds(field, (value as Record<string, unknown>)[key]);
  return out;
}

