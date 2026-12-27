import {
  GraphQLIncludeDirective,
  GraphQLSkipDirective,
  Kind,
  SchemaMetaFieldDef,
  TypeMetaFieldDef,
  getArgumentValues,
  getDirectiveValues,
  getNamedType,
  getVariableValues,
  isAbstractType,
  isObjectType,
  type DocumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  type GraphQLField,
  type GraphQLObjectType,
  type GraphQLResolveInfo,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type SelectionSetNode,
} from 'graphql';
import { RESPONSE_LIMITS } from './document-limits.ts';

interface Selected {
  readonly key: string;
  readonly field: GraphQLField<unknown, unknown> | undefined;
  readonly args: Record<string, unknown>;
  readonly inside: readonly SelectionSetNode[];
}

/**
 * Whether the response to a document that passed every check would come to
 * more keys and values than `RESPONSE_LIMITS` allows, counted as it says. It
 * is worked out from the value the response is read from, and counting stops
 * at the limit, so a response over it is never built: a field may be selected
 * hundreds of times, and introspection goes round in circles.
 */
export function isOverResponseLimit(schema: GraphQLSchema, document: DocumentNode, rootValue: unknown, variables: Record<string, unknown>): boolean {
  const operation = document.definitions.find((d): d is OperationDefinitionNode => d.kind === Kind.OPERATION_DEFINITION)!;
  const fragments = new Map(document.definitions.filter((d): d is FragmentDefinitionNode => d.kind === Kind.FRAGMENT_DEFINITION).map((d) => [d.name.value, d]));
  const { coerced } = getVariableValues(schema, operation.variableDefinitions ?? [], variables);
  // graphql-js refuses the call itself, with its own error.
  if (!coerced) return false;
  const info = { schema } as GraphQLResolveInfo;
  let left: number = RESPONSE_LIMITS.maxCharacters;

  /** What these selections take of an object of this type, one entry for each key of the response. */
  const collect = (type: GraphQLObjectType, sets: readonly SelectionSetNode[]): Selected[] => {
    const nodes = new Map<string, FieldNode[]>();
    const spread = new Set<string>();
    const read = (set: SelectionSetNode) => {
      for (const node of set.selections) {
        if (getDirectiveValues(GraphQLSkipDirective, node, coerced)?.['if'] === true || getDirectiveValues(GraphQLIncludeDirective, node, coerced)?.['if'] === false) continue;
        if (node.kind === Kind.FIELD) {
          const key = (node.alias ?? node.name).value;
          nodes.set(key, [...(nodes.get(key) ?? []), node]);
          continue;
        }
        if (node.kind === Kind.FRAGMENT_SPREAD) {
          if (spread.has(node.name.value)) continue;
          spread.add(node.name.value);
        }
        const fragment = node.kind === Kind.FRAGMENT_SPREAD ? fragments.get(node.name.value)! : node;
        const on = fragment.typeCondition && schema.getType(fragment.typeCondition.name.value);
        if (!on || on === type || (isAbstractType(on) && schema.isSubType(on, type))) read(fragment.selectionSet);
      }
    };
    sets.forEach(read);
    return [...nodes].map(([key, same]) => {
      const { value: name } = same[0]!.name;
      const field = name === '__schema' ? SchemaMetaFieldDef : name === '__type' ? TypeMetaFieldDef : type.getFields()[name];
      return { key, field, args: field ? getArgumentValues(field, same[0]!, coerced) : {}, inside: same.flatMap((node) => node.selectionSet ?? []) };
    });
  };
  const collected = new Map<readonly SelectionSetNode[], Map<GraphQLObjectType, Selected[]>>();
  const selectedOf = (type: GraphQLObjectType, sets: readonly SelectionSetNode[]): Selected[] => {
    const byType = collected.get(sets) ?? new Map<GraphQLObjectType, Selected[]>();
    collected.set(sets, byType);
    const selected = byType.get(type) ?? collect(type, sets);
    byType.set(type, selected);
    return selected;
  };

  const countObject = (type: GraphQLObjectType, sets: readonly SelectionSetNode[], source: unknown) => {
    for (const { key, field, args, inside } of selectedOf(type, sets)) {
      left -= key.length;
      // Only introspection's fields have a resolver. The rest are read by name, as graphql-js does.
      if (!field) left -= type.name.length;
      else count(field, inside, field.resolve ? field.resolve(source, args, undefined, info) : (source as Record<string, unknown>)[field.name]);
      if (left < 0) return;
    }
  };
  const count = (field: GraphQLField<unknown, unknown>, inside: readonly SelectionSetNode[], value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) {
        count(field, inside, item);
        if (left < 0) return;
      }
    } else if (value === null || value === undefined) left -= 'null'.length;
    else if (inside.length === 0) left -= typeof value === 'string' ? value.length || 1 : String(value).length;
    else {
      const declared = getNamedType(field.type);
      const type = isObjectType(declared) ? declared : schema.getType((value as { __typename: string }).__typename);
      countObject(type as GraphQLObjectType, inside, value);
    }
  };
  countObject(schema.getRootType(operation.operation)!, [operation.selectionSet], rootValue);
  return left < 0;
}
