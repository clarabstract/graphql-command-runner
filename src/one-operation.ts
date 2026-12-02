import { Kind, type DocumentNode, type FragmentDefinitionNode, type SelectionSetNode } from 'graphql';

/**
 * Why `document` doesn't run exactly one operation, or undefined when it does.
 * A document runs one operation when it has exactly one operation definition
 * whose selection holds exactly one root field, counting each field as
 * written: the same field under several aliases, the same field twice, root
 * fields inside inline fragments and fragments spread at the root (each spread
 * counted), and `__typename` beside an operation all count. `@skip` and
 * `@include` are not read, so a field that would be skipped still counts.
 * Meant for a document that has already passed validation; an unknown or
 * cyclic fragment counts nothing rather than throwing.
 */
export function oneOperationProblem(document: DocumentNode): string | undefined {
  const operations = document.definitions.filter((d) => d.kind === Kind.OPERATION_DEFINITION);
  if (operations.length !== 1) {
    return `A document runs exactly one operation, so it must hold exactly one operation definition; this one holds ${operations.length}.`;
  }
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const d of document.definitions) if (d.kind === Kind.FRAGMENT_DEFINITION) fragments.set(d.name.value, d);

  const fields: string[] = [];
  const collect = (selectionSet: SelectionSetNode, spreading: readonly string[]) => {
    for (const selection of selectionSet.selections) {
      if (selection.kind === Kind.FIELD) {
        fields.push(selection.alias ? `${selection.alias.value}: ${selection.name.value}` : selection.name.value);
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        collect(selection.selectionSet, spreading);
      } else {
        const name = selection.name.value;
        const fragment = fragments.get(name);
        if (fragment && !spreading.includes(name)) collect(fragment.selectionSet, [...spreading, name]);
      }
    }
  };
  collect(operations[0]!.selectionSet, []);
  if (fields.length !== 1) {
    return `A document runs exactly one operation, so it must select exactly one root field; this one selects ${fields.length}: ${fields.join(', ')}.`;
  }
  return undefined;
}
