import {
  Kind,
  getNamedType,
  isCompositeType,
  isObjectType,
  isUnionType,
  type DocumentNode,
  type FragmentDefinitionNode,
  type GraphQLCompositeType,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type SelectionSetNode,
} from 'graphql';
import { isEntityType } from './response-documents.ts';

/**
 * Why `document` reads past a link, or undefined when it doesn't. A link is
 * an entity reached from inside another entity (the rule the generated
 * response uses), and it gives only the linked entity's ID: its selection may
 * hold `id` and `__typename` and nothing else, however the selection is
 * written (aliases, inline fragments, named fragments). An entity the
 * operation itself returns, directly or inside its payload, page or declared
 * error, is not a link and may be selected in full. `@skip` and `@include`
 * are not read, so a field that would be skipped still counts.
 *
 * Meant for a document that has already passed validation; an unknown type,
 * field or fragment, or a cyclic fragment, is passed over rather than thrown
 * on. Each fragment is worked out once for each place it can stand, so
 * fragments that each spread the next one twice cost as little as they read.
 */
export function linkProblem(schema: GraphQLSchema, document: DocumentNode): string | undefined {
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const d of document.definitions) if (d.kind === Kind.FRAGMENT_DEFINITION) fragments.set(d.name.value, d);
  const operation = document.definitions.find((d): d is OperationDefinitionNode => d.kind === Kind.OPERATION_DEFINITION);
  const root = operation && schema.getRootType(operation.operation);
  if (!root) return undefined;

  const known = new Map<string, string | undefined>();

  /**
   * Checks a selection on a value of type `parent`. `insideEntity`: an object
   * above the value is an entity. `link`: the value is itself a link, named
   * by the field that holds it (`Booking.room`).
   */
  const check = (selectionSet: SelectionSetNode, parent: GraphQLCompositeType, insideEntity: boolean, link: string | undefined): string | undefined => {
    const inside = insideEntity || (isObjectType(parent) && isEntityType(schema, parent));
    for (const selection of selectionSet.selections) {
      let problem: string | undefined;
      if (selection.kind === Kind.FIELD) {
        const name = selection.name.value;
        if (link) {
          if (name === 'id' || name === '__typename') continue;
          return `A link gives only the linked entity's ID, so ${link} may select only id; this document selects ${name}.`;
        }
        const field = isUnionType(parent) ? undefined : parent.getFields()[name];
        const type = field && getNamedType(field.type);
        if (!selection.selectionSet || !isCompositeType(type)) continue;
        const isLink = inside && isObjectType(type) && isEntityType(schema, type);
        problem = check(selection.selectionSet, type, inside, isLink ? `${parent.name}.${name}` : undefined);
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        const type = selection.typeCondition ? schema.getType(selection.typeCondition.name.value) : parent;
        if (isCompositeType(type)) problem = check(selection.selectionSet, type, inside, link);
      } else {
        problem = checkFragment(selection.name.value, inside, link);
      }
      if (problem) return problem;
    }
    return undefined;
  };

  const checkFragment = (name: string, insideEntity: boolean, link: string | undefined): string | undefined => {
    const key = `${name} ${insideEntity} ${link ?? ''}`;
    if (known.has(key)) return known.get(key);
    // Counted as sound while it is worked out, so a cycle adds nothing.
    known.set(key, undefined);
    const fragment = fragments.get(name);
    const type = fragment && schema.getType(fragment.typeCondition.name.value);
    const problem = fragment && isCompositeType(type) ? check(fragment.selectionSet, type, insideEntity, link) : undefined;
    known.set(key, problem);
    return problem;
  };

  return check(operation.selectionSet, root, false, undefined);
}
