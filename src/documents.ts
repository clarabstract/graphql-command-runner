// Step 1 of `execute`: whether a document may run at all, whoever sent it.
// The same check is made of each generated document.
import {
  GraphQLError,
  Kind,
  NoFragmentCyclesRule,
  NoUnusedFragmentsRule,
  TypeInfo,
  parse,
  specifiedRules,
  typeFromAST,
  validate,
  visit,
  visitWithTypeInfo,
  type ArgumentNode,
  type DocumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  type FragmentSpreadNode,
  type GraphQLInputType,
  type GraphQLSchema,
  type InlineFragmentNode,
  type OperationDefinitionNode,
  type SelectionNode,
  type SelectionSetNode,
  type TypeNode,
  type ValueNode,
  type VariableDefinitionNode,
} from 'graphql';
import { DOCUMENT_LIMITS } from './document-limits.ts';
import { IDEMPOTENCY_KEY } from './idempotency.ts';
import { keyProblem, literalProblem } from './inputs.ts';
import { linkProblem } from './link-selections.ts';
import { oneOperationProblem } from './one-operation.ts';

/** A document that passed step 1. */
export interface CheckedDocument {
  readonly document: DocumentNode;
  readonly definition: OperationDefinitionNode;
  /** Its one root field. */
  readonly field: FieldNode;
  /** The root field and each fragment it stands in, any of which may carry `@skip` or `@include`. */
  readonly selections: readonly SelectionNode[];
}

/** A document that step 1 refuses, with why. */
export interface RefusedDocument {
  readonly errors: readonly GraphQLError[];
  /** It is over `DOCUMENT_LIMITS`. */
  readonly tooLarge: boolean;
}

// The text names the limit and no fixed code, so it is told apart by where it comes from: only `parse` with a limit throws it.
const TOO_MANY_TOKENS = /token limit|more that [0-9]+ tokens/i;

/** Checks a document's text, as step 1 of `execute` describes, apart from `operationName`. */
export function checkDocument(schema: GraphQLSchema, text: unknown): CheckedDocument | RefusedDocument {
  const refused = (problem: string | GraphQLError | readonly GraphQLError[], tooLarge = false): RefusedDocument => ({
    errors: typeof problem === 'string' ? [new GraphQLError(problem)] : problem instanceof GraphQLError ? [problem] : problem,
    tooLarge,
  });
  if (typeof text !== 'string') return refused('The document must be text.');
  try {
    let document: DocumentNode;
    try {
      document = parse(text, { maxTokens: DOCUMENT_LIMITS.maxTokens });
    } catch (error) {
      if (!(error instanceof GraphQLError)) throw error;
      return refused(error, TOO_MANY_TOKENS.test(error.message));
    }
    // The limits come first: they bound what every later check can cost.
    const deep = depthProblem(document);
    if (deep) return refused(deep, true);
    if (hasTooManyFields(document)) return refused(`The document selects more than ${DOCUMENT_LIMITS.maxFields} fields.`, true);
    const several = oneOperationProblem(document);
    if (several) return refused(several);
    const definition = document.definitions.find((d) => d.kind === Kind.OPERATION_DEFINITION)!;
    // graphql-js's own rules say nothing of an operation whose root type the schema doesn't have.
    if (!schema.getRootType(definition.operation) || definition.operation === 'subscription') {
      return refused(new GraphQLError(`The schema has no ${definition.operation} operations.`, { nodes: definition }));
    }
    // First what `maxFields` can't see: a fragment that is never spread, or that leads back to itself. The rules after can cost the square of a document's fields.
    const unbounded = validate(schema, document, [NoFragmentCyclesRule, NoUnusedFragmentsRule], { maxErrors: 10 });
    if (unbounded.length > 0) return refused(unbounded);
    const invalid = validate(schema, document, specifiedRules, { maxErrors: 10 });
    if (invalid.length > 0) return refused(invalid);
    const problem = linkProblem(schema, document) ?? valueProblem(schema, document, definition);
    if (problem) return refused(problem);
    return { document, definition, ...rootField(document, definition) };
  } catch (error) {
    // Nested so deeply that reading it ran out of stack.
    if (error instanceof RangeError) return refused(`The document is nested more than ${DOCUMENT_LIMITS.maxDepth} levels deep.`, true);
    throw error;
  }
}

function fragmentsOf(document: DocumentNode): Map<string, FragmentDefinitionNode> {
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const d of document.definitions) if (d.kind === Kind.FRAGMENT_DEFINITION) fragments.set(d.name.value, d);
  return fragments;
}

/** Whether an operation of the document selects more than `maxFields` fields, as written, with a fragment's counted everywhere it is spread. */
function hasTooManyFields(document: DocumentNode): boolean {
  const over = DOCUMENT_LIMITS.maxFields + 1;
  const fragments = fragmentsOf(document);
  // Each fragment is counted once, up to the limit. While one is being counted it adds nothing, so a cycle ends.
  const known = new Map<string, number>();
  const fieldsIn = (set: SelectionSetNode): number => {
    let count = 0;
    for (const selection of set.selections) {
      if (selection.kind === Kind.FRAGMENT_SPREAD) count += ofFragment(selection.name.value);
      else count += (selection.kind === Kind.FIELD ? 1 : 0) + (selection.selectionSet ? fieldsIn(selection.selectionSet) : 0);
      if (count >= over) return over;
    }
    return count;
  };
  const ofFragment = (name: string): number => {
    const done = known.get(name);
    if (done !== undefined) return done;
    known.set(name, 0);
    const fragment = fragments.get(name);
    const count = fragment ? fieldsIn(fragment.selectionSet) : 0;
    known.set(name, count);
    return count;
  };
  return document.definitions.some((d) => d.kind === Kind.OPERATION_DEFINITION && fieldsIn(d.selectionSet) >= over);
}

/** Why a document nests too deeply, or undefined when it doesn't. A fragment's own selections count at the level it is spread on. */
function depthProblem(document: DocumentNode): string | undefined {
  const { maxDepth } = DOCUMENT_LIMITS;
  const fragments = fragmentsOf(document);
  // Each fragment is measured once. While one is being measured it counts as flat, so a cycle, which validation refuses, adds nothing.
  const known = new Map<string, number>();
  const levels = (set: SelectionSetNode): number => {
    let below = 0;
    for (const selection of set.selections) {
      if (selection.kind === Kind.FRAGMENT_SPREAD) below = Math.max(below, ofFragment(selection.name.value) - 1);
      else if (selection.selectionSet) below = Math.max(below, levels(selection.selectionSet));
    }
    return below + 1;
  };
  const ofFragment = (name: string): number => {
    const done = known.get(name);
    if (done !== undefined) return done;
    known.set(name, 1);
    const fragment = fragments.get(name);
    const depth = fragment ? levels(fragment.selectionSet) : 1;
    known.set(name, depth);
    return depth;
  };
  const inValue = (value: ValueNode): number => {
    const parts = value.kind === Kind.LIST ? value.values : value.kind === Kind.OBJECT ? value.fields.map((f) => f.value) : undefined;
    return parts ? 1 + parts.reduce((most, part) => Math.max(most, inValue(part)), 0) : 0;
  };
  const inType = (type: TypeNode): number => (type.kind === Kind.NAMED_TYPE ? 0 : inType(type.type) + (type.kind === Kind.LIST_TYPE ? 1 : 0));

  for (const d of document.definitions) {
    if ((d.kind === Kind.OPERATION_DEFINITION || d.kind === Kind.FRAGMENT_DEFINITION) && levels(d.selectionSet) > maxDepth) {
      return `The document is nested more than ${maxDepth} levels deep.`;
    }
  }
  let problem: string | undefined;
  const checkValue = (value: ValueNode | undefined) => {
    if (value && inValue(value) > maxDepth) problem ??= `A value in the document is nested more than ${maxDepth} levels deep.`;
    return false;
  };
  visit(document, {
    Argument: (node: ArgumentNode) => checkValue(node.value),
    VariableDefinition(node: VariableDefinitionNode) {
      if (inType(node.type) > maxDepth) problem ??= `A variable's type is nested more than ${maxDepth} levels deep.`;
      checkValue(node.defaultValue);
    },
  });
  return problem;
}

/**
 * Why a valid document is refused for one of its values, which isn't in wire form.
 */
function valueProblem(schema: GraphQLSchema, document: DocumentNode, definition: OperationDefinitionNode): GraphQLError | undefined {
  let problem: GraphQLError | undefined;
  const refuse = (message: string | undefined, node: ArgumentNode | VariableDefinitionNode) => {
    if (message) problem ??= new GraphQLError(message, { nodes: node });
  };
  const defaults = new Map(definition.variableDefinitions?.map((v) => [v.variable.name.value, v.defaultValue]));
  const typeInfo = new TypeInfo(schema);
  visit(
    document,
    visitWithTypeInfo(typeInfo, {
      VariableDefinition(node) {
        const type = typeFromAST(schema, node.type) as GraphQLInputType | undefined;
        if (type && node.defaultValue) refuse(literalProblem(type, node.defaultValue, `$${node.variable.name.value}`), node);
      },
      Argument(node) {
        const type = typeInfo.getArgument()?.type;
        if (type) refuse(literalProblem(type, node.value, node.name.value), node);
        if (node.name.value !== IDEMPOTENCY_KEY || typeInfo.getParentType() !== schema.getMutationType()) return;
        // A variable's own value is checked at step 4. The default it would take is written here.
        const value = node.value.kind === Kind.VARIABLE ? defaults.get(node.value.name.value) : node.value;
        if (value?.kind === Kind.STRING) refuse(keyProblem(value.value), node);
      },
    }),
  );
  return problem;
}

/** The one root field of a document that has one, and the fragments it stands in. */
function rootField(document: DocumentNode, definition: OperationDefinitionNode): { field: FieldNode; selections: readonly SelectionNode[] } {
  const fragments = fragmentsOf(document);
  const around: (InlineFragmentNode | FragmentSpreadNode)[] = [];
  const find = (set: SelectionSetNode): FieldNode | undefined => {
    for (const selection of set.selections) {
      if (selection.kind === Kind.FIELD) return selection;
      around.push(selection);
      const found = find(selection.kind === Kind.INLINE_FRAGMENT ? selection.selectionSet : fragments.get(selection.name.value)!.selectionSet);
      if (found) return found;
      around.pop();
    }
    return undefined;
  };
  const field = find(definition.selectionSet)!;
  return { field, selections: [...around, field] };
}
