import { readFile } from 'node:fs/promises';
import {
  buildASTSchema,
  concatAST,
  getDirectiveValues,
  getNamedType,
  isAbstractType,
  isEnumType,
  isObjectType,
  parse,
  validateSchema,
  type GraphQLField,
  type GraphQLObjectType,
  type GraphQLSchema,
} from 'graphql';

/** Reads SDL files, such as a service's `schema.graphql` and `framework.graphql`. */
export async function loadTypeDefs(files: readonly string[]): Promise<string[]> {
  return Promise.all(files.map((file) => readFile(file, 'utf8')));
}

/** Parses the SDL sources, joins them and builds one schema, as the operation spec format says to. */
export function buildServiceSchema(typeDefs: readonly string[]): { schema?: GraphQLSchema; problems: string[] } {
  if (typeDefs.length === 0) return { problems: ['no schema was given'] };
  let schema: GraphQLSchema;
  try {
    schema = buildASTSchema(concatAST(typeDefs.map((sdl) => parse(sdl))));
  } catch (error) {
    return { problems: [`the schema doesn't build: ${(error as Error).message}`] };
  }
  const invalid = validateSchema(schema);
  if (invalid.length > 0) return { problems: invalid.map((e) => `the schema is invalid: ${e.message}`) };
  return { schema, problems: [] };
}

export type OperationKind = 'query' | 'mutation';

export interface Operation {
  name: string;
  kind: OperationKind;
  /** The roles `@allow` lets call it. */
  allow: readonly string[];
  field: GraphQLField<unknown, unknown>;
  /** Whether the result is a payload with a declared `errors` list. */
  declaresErrors: boolean;
}

function payloadDeclaresErrors(field: GraphQLField<unknown, unknown>, schema: GraphQLSchema): boolean {
  const result = getNamedType(field.type);
  if (!isObjectType(result)) return false;
  const errors = result.getFields()['errors'];
  if (!errors) return false;
  const member = getNamedType(errors.type);
  if (!isAbstractType(member)) return false;
  const errorInterface = schema.getType('Error');
  return schema.getPossibleTypes(member).every((t) => t.getInterfaces().some((i) => i === errorInterface));
}

/** The values of the schema's `Role` enum: the only roles a caller can hold for this service. */
export function declaredRoles(schema: GraphQLSchema): Set<string> {
  const role = schema.getType('Role');
  return new Set(isEnumType(role) ? role.getValues().map((v) => v.name) : []);
}

/** Every query and mutation, with what the runner needs from its directives, plus anything that stops it being served. */
export function readOperations(schema: GraphQLSchema): { operations: Operation[]; problems: string[] } {
  const problems: string[] = [];
  const operations: Operation[] = [];
  const allowDirective = schema.getDirective('allow');
  if (!allowDirective) problems.push('the schema declares no @allow directive; include framework.graphql');

  const subscription = schema.getSubscriptionType();
  if (subscription) {
    problems.push(`subscriptions aren't supported: ${Object.keys(subscription.getFields()).join(', ')}`);
  }

  const roots: [OperationKind, GraphQLObjectType | null | undefined][] = [
    ['query', schema.getQueryType()],
    ['mutation', schema.getMutationType()],
  ];
  for (const [kind, root] of roots) {
    if (!root) continue;
    for (const field of Object.values(root.getFields())) {
      let allow: string[] = [];
      if (allowDirective && field.astNode) {
        let values: { roles?: string[] } | undefined;
        try {
          values = getDirectiveValues(allowDirective, field.astNode) as { roles?: string[] } | undefined;
        } catch (error) {
          problems.push(`${field.name} has an invalid @allow: ${(error as Error).message}`);
          operations.push({ name: field.name, kind, allow, field, declaresErrors: payloadDeclaresErrors(field, schema) });
          continue;
        }
        if (!values) problems.push(`${field.name} has no @allow, so no role may call it`);
        else if (!values.roles || values.roles.length === 0) problems.push(`${field.name} allows no roles`);
        else allow = values.roles;
      } else if (allowDirective) {
        problems.push(`${field.name} has no @allow, so no role may call it`);
      }
      operations.push({ name: field.name, kind, allow, field, declaresErrors: payloadDeclaresErrors(field, schema) });
    }
  }
  return { operations, problems };
}
