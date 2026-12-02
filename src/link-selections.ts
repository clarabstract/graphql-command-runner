import {
  Kind,
  getNamedType,
  isCompositeType,
  isUnionType,
  type DocumentNode,
  type FragmentDefinitionNode,
  type GraphQLCompositeType,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type SelectionSetNode,
} from 'graphql';
import { positionOf, resultPosition, type Position } from './link-positions.ts';

/**
 * Why `document` reads past a link, or undefined when it doesn't. A link
 * (see `positionOf`) gives only the linked entity's ID: its selection may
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
   * Checks a selection on a value of type `parent` standing at `at`. When
   * that is a link, `link` names the field that holds it (`Booking.room`).
   */
  const check = (selectionSet: SelectionSetNode, parent: GraphQLCompositeType, at: Position, link: string): string | undefined => {
    for (const selection of selectionSet.selections) {
      let problem: string | undefined;
      if (selection.kind === Kind.FIELD) {
        const name = selection.name.value;
        if (at.link) {
          if (name === 'id' || name === '__typename') continue;
          return `A link gives only the linked entity's ID, so ${link} may select only id; this document selects ${name}.`;
        }
        // A union has no fields of its own to select.
        if (isUnionType(parent)) continue;
        const field = parent.getFields()[name];
        const type = field && getNamedType(field.type);
        if (!field || !selection.selectionSet || !isCompositeType(type)) continue;
        // A field of the root is an operation, and its value that operation's result.
        const position = parent === root ? resultPosition(field.type) : positionOf(schema, parent, field, at);
        problem = check(selection.selectionSet, type, position, position.link ? `${parent.name}.${name}` : '');
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        const type = selection.typeCondition ? schema.getType(selection.typeCondition.name.value) : parent;
        if (isCompositeType(type)) problem = check(selection.selectionSet, type, at, link);
      } else {
        problem = checkFragment(selection.name.value, at, link);
      }
      if (problem) return problem;
    }
    return undefined;
  };

  const checkFragment = (name: string, at: Position, link: string): string | undefined => {
    const key = `${name} ${at.result} ${at.declaredErrors} ${at.insideEntity} ${at.link} ${link}`;
    if (known.has(key)) return known.get(key);
    // Counted as sound while it is worked out, so a cycle adds nothing.
    known.set(key, undefined);
    const fragment = fragments.get(name);
    const type = fragment && schema.getType(fragment.typeCondition.name.value);
    const problem = fragment && isCompositeType(type) ? check(fragment.selectionSet, type, at, link) : undefined;
    known.set(key, problem);
    return problem;
  };

  // The root's own position is never read: each of its fields starts from `resultPosition`.
  return check(operation.selectionSet, root, resultPosition(root), '');
}
