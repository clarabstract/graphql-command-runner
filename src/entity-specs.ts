// The service's entity specs, and what the schema's types have to match in them.
import {
  Kind,
  getNullableType,
  isObjectType,
  visit,
  type DirectiveNode,
  type GraphQLObjectType,
  type GraphQLSchema,
  type ValueNode,
} from 'graphql';
import { parseAllDocuments } from 'yaml';
import { entityOf } from './link-positions.ts';
import { report, type Problems } from './problems.ts';
import { isRootType, specPathOf, type ServiceSchema } from './service-schema.ts';

const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SENSITIVITIES: ReadonlySet<unknown> = new Set(['none', 'personal', 'sensitive', 'confidential', 'secret']);
const TOO_SENSITIVE: ReadonlySet<unknown> = new Set(['sensitive', 'secret']);

/** The names of one entity's properties and definitions. */
interface EntitySpec {
  readonly properties: readonly string[];
  readonly definitions: readonly string[];
}

/** Each entity with a spec, by name. One whose spec is invalid is there as `null`. */
export type EntitySpecs = ReadonlyMap<string, EntitySpec | null>;

type Mapping = Record<string, unknown>;

const isMapping = (value: unknown): value is Mapping => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The one YAML document in `text`, or why it can't be read. */
function readYaml(text: unknown): { value: unknown } | { problem: string } {
  if (typeof text !== 'string') return { problem: 'it is not text' };
  try {
    // With merge keys read, a property can't take a sensitivity through `<<` unseen.
    const documents = parseAllDocuments(text, { merge: true, logLevel: 'error' });
    const [document, ...more] = documents;
    if (!document || more.length > 0) return { problem: 'it must hold exactly one YAML document' };
    const error = document.errors[0];
    if (error) return { problem: `it is not YAML: ${error.message.split('\n')[0]}` };
    return { value: document.toJS() };
  } catch (error) {
    return { problem: `it is not YAML: ${(error as Error).message}` };
  }
}

/** Reads the entity specs, and reports what is wrong with each on its own. */
export function readEntitySpecs(texts: unknown, problems: Problems): EntitySpecs {
  const specs = new Map<string, EntitySpec | null>();
  for (const [index, text] of (Array.isArray(texts) ? (texts as unknown[]) : []).entries()) {
    const read = readYaml(text);
    const spec = 'value' in read && isMapping(read.value) ? read.value : undefined;
    const name = spec?.['entity'];
    if (!spec || typeof name !== 'string' || !KEBAB.test(name)) {
      report(problems, 'entity_spec_invalid', `entitySpecs[${index}]`, 'problem' in read ? read.problem : 'it names no entity: `entity` must be a kebab-case name');
      continue;
    }
    const object = `entities.${name}`;
    const invalid = (what: string) => {
      report(problems, 'entity_spec_invalid', object, what);
      specs.set(name, null);
    };
    if (specs.has(name)) {
      invalid('more than one entity spec is for this entity');
      continue;
    }
    const properties = spec['properties'] ?? {};
    const definitions = spec['definitions'] ?? {};
    specs.set(name, { properties: Object.keys(properties), definitions: isMapping(definitions) ? Object.keys(definitions) : [] });
    if (!isMapping(properties)) {
      invalid('`properties` is not a mapping');
      continue;
    }
    for (const [key, property] of Object.entries(properties)) {
      if (property !== null && !isMapping(property)) {
        invalid(`the property ${key} is not a mapping`);
        continue;
      }
      if (!property || !Object.hasOwn(property, 'sensitivity')) continue;
      const level = property['sensitivity'];
      if (!SENSITIVITIES.has(level)) invalid(`the property ${key} has a sensitivity the format doesn't have`);
      else if (TOO_SENSITIVE.has(level)) {
        report(problems, 'property_too_sensitive', `${object}.properties.${key}`, `it is marked ${String(level)}, and the runner can't keep such a value out of results`);
      }
    }
  }
  return specs;
}

const camelCase = (kebab: string) => kebab.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/** Every string written in one of `node`'s arguments. */
function stringsIn(node: DirectiveNode): string[] {
  const found: string[] = [];
  const read = (value: ValueNode) => {
    if (value.kind === Kind.STRING) found.push(value.value);
    else if (value.kind === Kind.LIST) value.values.forEach(read);
  };
  node.arguments?.forEach((arg) => read(arg.value));
  return found;
}

/** Reports each place where the schema's types and the entity specs don't meet. */
export function checkTypesAgainstSpecs(service: ServiceSchema, specs: EntitySpecs, problems: Problems): void {
  const { schema, document } = service;
  checkObjectTypes(service, problems);

  visit(document, {
    Directive(node) {
      if (node.name.value !== 'spec') return;
      for (const text of stringsIn(node)) {
        // A reference with a colon before its first part is to another package's or a solution's item.
        const entity = /^entities\.([^.]*)/.exec(text)?.[1];
        if (entity !== undefined && !specs.has(entity)) {
          report(problems, 'entity_spec_missing', `entities.${entity}`, 'the schema refers to it, and no entity spec for it was given');
        }
      }
    },
  });

  for (const type of Object.values(schema.getTypeMap())) {
    const entity = isObjectType(type) ? entityOf(schema, type) : undefined;
    const spec = entity === undefined ? undefined : specs.get(entity);
    if (!isObjectType(type) || !entity || !spec) continue;
    for (const field of Object.values(type.getFields())) {
      if (field.name === 'id') continue;
      const path = specPathOf(schema, field);
      const known =
        path === undefined
          ? spec.properties.some((p) => camelCase(p) === field.name)
          : spec.properties.some((p) => path === `entities.${entity}.properties.${p}`) || spec.definitions.some((d) => path === `entities.${entity}.definitions.${d}`);
      if (known) continue;
      report(
        problems,
        'entity_field_without_property',
        `${type.name}.${field.name}`,
        path === undefined ? `entities.${entity} has no property of that name` : `its @spec names ${path}, which is no property or definition of entities.${entity}`,
      );
    }
  }
}

const VALUE_TYPE_PATH = /^(?:[^:\s]+:)?value-types\.[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Reports each object type that doesn't say whether it is an entity. */
function checkObjectTypes({ schema, operations }: ServiceSchema, problems: Problems): void {
  const returned = new Set(operations.map((op) => getNullableType(op.field.type)));
  const error = schema.getType('Error');
  const exempt = (type: GraphQLObjectType) =>
    type.name.startsWith('__') ||
    isRootType(schema, type) ||
    type.getInterfaces().some((i) => i === error) ||
    (/.(?:Page|Payload)$/.test(type.name) && returned.has(type));
  for (const type of Object.values(schema.getTypeMap())) {
    if (!isObjectType(type) || exempt(type) || entityOf(schema, type) !== undefined) continue;
    if (VALUE_TYPE_PATH.test(specPathOf(schema, type) ?? '')) continue;
    report(problems, 'object_type_without_spec', type.name, 'it has no @spec whose path is an entity or a value type, so it is not known whether it is an entity');
  }
}
