import { Kind, type DocumentNode, type FragmentDefinitionNode, type SelectionSetNode } from 'graphql';

/** How many root fields a refusal names; past that it says "more than". */
const NAMED = 5;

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
 *
 * It stops counting once it has more than a handful, and works each fragment
 * out once, so a small document whose fragments each spread the next one
 * twice costs as little as it reads.
 */
export function oneOperationProblem(document: DocumentNode): string | undefined {
  const operations = document.definitions.filter((d) => d.kind === Kind.OPERATION_DEFINITION);
  if (operations.length !== 1) {
    return `A document runs exactly one operation, so it must hold exactly one operation definition; this one holds ${operations.length}.`;
  }
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const d of document.definitions) if (d.kind === Kind.FRAGMENT_DEFINITION) fragments.set(d.name.value, d);

  // Each fragment's root fields, at most NAMED + 1 of them. A fragment being
  // worked out when it is spread again (a cycle) adds nothing.
  const known = new Map<string, readonly string[]>();
  const working = new Set<string>();
  const collect = (selectionSet: SelectionSetNode, into: string[]) => {
    for (const selection of selectionSet.selections) {
      if (into.length > NAMED) return;
      if (selection.kind === Kind.FIELD) {
        into.push(selection.alias ? `${selection.alias.value}: ${selection.name.value}` : selection.name.value);
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        collect(selection.selectionSet, into);
      } else {
        for (const field of fieldsOf(selection.name.value)) {
          if (into.length > NAMED) return;
          into.push(field);
        }
      }
    }
  };
  const fieldsOf = (name: string): readonly string[] => {
    const done = known.get(name);
    if (done) return done;
    const fragment = fragments.get(name);
    if (!fragment || working.has(name)) return [];
    working.add(name);
    const fields: string[] = [];
    collect(fragment.selectionSet, fields);
    working.delete(name);
    known.set(name, fields);
    return fields;
  };

  const fields: string[] = [];
  collect(operations[0]!.selectionSet, fields);
  if (fields.length === 1) return undefined;
  const count = fields.length > NAMED ? `more than ${NAMED}` : String(fields.length);
  const names = fields.slice(0, NAMED).join(', ') + (fields.length > NAMED ? ', …' : '');
  return `A document runs exactly one operation, so it must select exactly one root field; this one selects ${count}${names ? `: ${names}` : ''}.`;
}
