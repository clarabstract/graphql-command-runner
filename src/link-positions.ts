// The one definition of where a link is. Each walk down from an operation's
// result starts at `resultPosition` and steps through `positionOf`: the
// generated response document (response-documents.ts), the check of a
// handler's result (values.ts), the check of a caller's document
// (link-selections.ts) and the shape the other surfaces send and describe
// (response-shape.ts).
import {
  getDirectiveValues,
  getNamedType,
  getNullableType,
  isAbstractType,
  isObjectType,
  type GraphQLField,
  type GraphQLInterfaceType,
  type GraphQLNamedType,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLSchema,
} from 'graphql';
import { declaredErrorsField } from './schema.ts';

/** A type exposes an entity when it carries `@spec(path: "entities.<entity>")`, as the operation spec format says. */
const ENTITY_PATH = /^entities\.[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isEntityType(schema: GraphQLSchema, type: GraphQLObjectType): boolean {
  const spec = schema.getDirective('spec');
  if (!spec || !type.astNode) return false;
  try {
    const values = getDirectiveValues(spec, type.astNode) as { path?: unknown } | undefined;
    return typeof values?.path === 'string' && ENTITY_PATH.test(values.path);
  } catch {
    return false;
  }
}

/** Whether a value of `type` is, or may be, an entity: an entity type, or an interface or union with one among its possible types. */
function mayBeEntity(schema: GraphQLSchema, type: GraphQLNamedType): boolean {
  if (isObjectType(type)) return isEntityType(schema, type);
  return isAbstractType(type) && schema.getPossibleTypes(type).some((member) => isEntityType(schema, member));
}

/** Where a value stands, counted down from an operation's result. */
export interface Position {
  /** The value is the operation's own result. */
  readonly result: boolean;
  /** The value is the result's declared errors: each one stands as the operation's own, not inside the result. */
  readonly declaredErrors: boolean;
  /** An object above the value is an entity. */
  readonly insideEntity: boolean;
  /** The value is a link, or a list of links: an entity held by a field inside another entity. Only its ID is given. */
  readonly link: boolean;
}

/** Where an operation's result of `type` stands. Only a single object is a result that may declare errors, not the items of a list. */
export function resultPosition(type: GraphQLOutputType): Position {
  return { result: isObjectType(getNullableType(type)), declaredErrors: false, insideEntity: false, link: false };
}

/**
 * Where the value of `field` stands, for an object of type `parent` standing
 * at `at`. A value narrowed to one of its possible types (a member of the
 * declared errors, a fragment's type condition) stands where it stood.
 */
export function positionOf(schema: GraphQLSchema, parent: GraphQLObjectType | GraphQLInterfaceType, field: GraphQLField<unknown, unknown>, at: Position): Position {
  if (at.result && isObjectType(parent) && declaredErrorsField(parent, schema) === field) {
    return { result: false, declaredErrors: true, insideEntity: false, link: false };
  }
  const insideEntity = at.insideEntity || mayBeEntity(schema, parent);
  return { result: false, declaredErrors: false, insideEntity, link: insideEntity && mayBeEntity(schema, getNamedType(field.type)) };
}
