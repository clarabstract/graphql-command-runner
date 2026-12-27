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
import { isScalar, parseAllDocuments, visit as visitYaml, type Document } from 'yaml';
import { readLabels } from './entity-labels.ts';
import { entityOf } from './link-positions.ts';
import { camelCase } from './names.ts';
import { report, type Problems } from './problems.ts';
import { isRecordVersion } from './record-references.ts';
import { isRootType, specPathOf, type ServiceSchema } from './service-schema.ts';
import type { LabelPart, LifecycleDescription, PropertyDescription } from './types.ts';

const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ENTITY_REFERENCE = /^entities\.[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** A value of the schema's `Role` enum, by GraphQL's form of a name. */
const ROLE = /^[_A-Za-z][_0-9A-Za-z]*$/;
const SENSITIVITIES: ReadonlySet<unknown> = new Set(['none', 'personal', 'sensitive', 'confidential', 'secret']);
const TOO_SENSITIVE: ReadonlySet<unknown> = new Set(['sensitive', 'secret']);

type PropertyType = PropertyDescription['type'];
type BuiltIn = Extract<PropertyType, { kind: 'built-in' }>['type'];
const BUILT_INS: ReadonlySet<string> = new Set<BuiltIn>(['short-text', 'long-text', 'whole-number', 'decimal', 'yes-no', 'date', 'date-time']);

/** Who may write the records of an entity every tenant shares, as `written-by` says: roles, each once, or for `add` everyone. */
export interface WrittenBy {
  readonly add: readonly string[] | 'everyone';
  readonly change: readonly string[];
  readonly remove: readonly string[];
}

/** What one entity's spec says, as far as the runner reads it. */
export interface EntitySpec {
  readonly name: string;
  readonly description: string;
  readonly properties: ReadonlyMap<string, PropertyDescription>;
  readonly lifecycles: ReadonlyMap<string, LifecycleDescription>;
  readonly definitions: ReadonlySet<string>;
  /** Set when every tenant shares its records, and null when they belong to one. */
  readonly shared: WrittenBy | null;
  /** Null when it is missing or invalid, which has been reported. */
  readonly label: readonly LabelPart[] | null;
}

/** Each entity with a spec, by name, in the order given. One whose spec is invalid is there as `null`. */
export type EntitySpecs = ReadonlyMap<string, EntitySpec | null>;

// Maps, not objects: they keep the spec's order whatever the keys are.
type Mapping = ReadonlyMap<unknown, unknown>;

const isMapping = (value: unknown): value is Mapping => value instanceof Map;

/**
 * Makes each key the text it is written as: YAML reads the key `007` as the
 * number 7. Gives a key that one mapping then has twice.
 */
function keysAsWritten(document: Document): string | undefined {
  let repeated: string | undefined;
  visitYaml(document, {
    Map(_, map) {
      const keys = new Set<string>();
      for (const { key } of map.items) {
        // A merge key's value is a symbol, and stays one.
        if (!isScalar(key) || typeof key.value === 'symbol') continue;
        if (typeof key.value !== 'string') key.value = key.source ?? String(key.value);
        const written = key.value as string;
        if (keys.has(written)) repeated ??= written;
        keys.add(written);
      }
    },
  });
  return repeated;
}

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
    const repeated = keysAsWritten(document as Document);
    if (repeated !== undefined) return { problem: `it has the key ${repeated} twice in one mapping` };
    return { value: document.toJS({ mapAsMap: true }) };
  } catch (error) {
    return { problem: `it is not YAML: ${(error as Error).message}` };
  }
}

/** A single YAML value as text: `true` and `5` need no quotes to be a state's meaning. */
function textOf(value: unknown): string | undefined {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : undefined;
}

/** Reads one entity's spec, all but its label. Calls `invalid` for each thing that isn't as the format has it, and `links` for each entity it links to. */
class EntityReader {
  readonly #spec: Mapping;
  readonly #invalid: (what: string) => void;
  readonly #links: (entity: string) => void;
  readonly #tooSensitive: (property: string, level: string) => void;

  constructor(spec: Mapping, invalid: (what: string) => void, links: (entity: string) => void, tooSensitive: (property: string, level: string) => void) {
    this.#spec = spec;
    this.#invalid = invalid;
    this.#links = links;
    this.#tooSensitive = tooSensitive;
  }

  read(name: string): Omit<EntitySpec, 'label'> {
    const lifecycles = new Map<string, LifecycleDescription>();
    for (const [key, value] of this.#entries(this.#spec, 'lifecycles', 'the entity', false)) {
      lifecycles.set(key, this.#lifecycle(key, value));
    }
    const properties = new Map<string, PropertyDescription>();
    for (const [key, value] of this.#entries(this.#spec, 'properties', 'the entity', true)) {
      const property = this.#property(key, value);
      if (property) properties.set(key, property);
    }
    for (const lifecycle of lifecycles.keys()) {
      const holders = [...properties.values()].filter(({ type }) => type.kind === 'lifecycle' && type.lifecycle === lifecycle);
      if (holders.length !== 1) this.#invalid(`the lifecycle ${lifecycle} must be the type of exactly one property, and it is of ${holders.length}`);
    }
    for (const { name: property, type } of properties.values()) {
      if (type.kind === 'lifecycle' && !lifecycles.has(type.lifecycle)) this.#invalid(`the property ${property} has the type lifecycles.${type.lifecycle}, and there is no such lifecycle`);
    }
    // Not given out, so nothing is said of a `definitions` that isn't a mapping.
    const definitions = this.#spec.get('definitions');
    return {
      name,
      description: this.#text(this.#spec, 'description', 'the entity'),
      properties,
      lifecycles,
      definitions: new Set(isMapping(definitions) ? [...definitions.keys()].map(String) : []),
      shared: this.#shared(),
    };
  }

  /** Who writes the entity's records, when every tenant shares them. Read strictly: a slip here would change who may write what every tenant reads. */
  #shared(): WrittenBy | null {
    const belongsTo = this.#spec.has('belongs-to') ? this.#spec.get('belongs-to') : 'tenant';
    const known = typeof belongsTo === 'string' && (['tenant', 'every-tenant', 'global'].includes(belongsTo) || ENTITY_REFERENCE.test(belongsTo));
    if (!known) this.#invalid('the entity has a `belongs-to` that is none of tenant, every-tenant, global and entities.<entity>');
    if (belongsTo !== 'every-tenant') {
      if (known && this.#spec.has('written-by')) this.#invalid('the entity has `written-by`, which only one that belongs to every-tenant has');
      return null;
    }
    const writtenBy = this.#spec.get('written-by');
    if (!isMapping(writtenBy)) {
      this.#invalid('the entity belongs to every-tenant, so it needs a `written-by` with `add`, `change` and `remove`');
      return null;
    }
    const writers = (verb: keyof WrittenBy): readonly string[] => {
      const given = writtenBy.get(verb);
      if (given === 'nobody') return [];
      if (Array.isArray(given) && given.length > 0 && given.every((role) => typeof role === 'string' && ROLE.test(role))) return [...new Set(given as string[])];
      this.#invalid(`\`${verb}\` in \`written-by\` must be a list of roles, at least one, or nobody${verb === 'add' ? ', or everyone' : ''}`);
      return [];
    };
    for (const key of writtenBy.keys()) {
      if (!['add', 'change', 'remove'].includes(String(key))) this.#invalid(`\`written-by\` has the key ${String(key)}, which is none of add, change and remove`);
    }
    return { add: writtenBy.get('add') === 'everyone' ? 'everyone' : writers('add'), change: writers('change'), remove: writers('remove') };
  }

  /** The text `from` must have under `key`. */
  #text(from: Mapping, key: string, of: string): string {
    const text = textOf(from.get(key));
    if (text === undefined || text.trim() === '') this.#invalid(`${of} has no text for \`${key}\``);
    return text ?? '';
  }

  /** The text `from` may have under `key`, or null when it has no such key. */
  #optionalText(from: Mapping, key: string, of: string): string | null {
    if (!from.has(key)) return null;
    const text = textOf(from.get(key));
    if (text === undefined) this.#invalid(`${of} has a \`${key}\` that is not text`);
    return text ?? null;
  }

  /** The entries of the mapping under `key`, each with its name, which must be in kebab-case. */
  #entries(from: Mapping, key: string, of: string, required: boolean): [string, unknown][] {
    if (!from.has(key) && !required) return [];
    const mapping = from.get(key);
    if (!isMapping(mapping)) {
      this.#invalid(from.has(key) ? `${of} has \`${key}\` that is not a mapping` : `${of} has no \`${key}\``);
      return [];
    }
    const entries = new Map<string, unknown>();
    for (const [given, value] of mapping) {
      const name = String(given);
      if (!KEBAB.test(name)) this.#invalid(`${of} has the key ${JSON.stringify(name)} in \`${key}\`, which is not in kebab-case`);
      else if (entries.has(name)) this.#invalid(`${of} has the key ${name} twice in \`${key}\``);
      else entries.set(name, value);
    }
    return [...entries];
  }

  #property(name: string, value: unknown): PropertyDescription | undefined {
    const of = `the property ${name}`;
    if (!isMapping(value)) {
      this.#invalid(`${of} is not a mapping`);
      return undefined;
    }
    const level = value.has('sensitivity') ? value.get('sensitivity') : 'none';
    if (!SENSITIVITIES.has(level)) this.#invalid(`${of} has a sensitivity the format doesn't have`);
    else if (TOO_SENSITIVE.has(level)) this.#tooSensitive(name, String(level));
    const untrusted = value.has('untrusted') ? value.get('untrusted') : false;
    if (typeof untrusted !== 'boolean') this.#invalid(`${of} has an \`untrusted\` that is not true or false`);
    const type = this.#type(value, of);
    return {
      name,
      meaning: this.#optionalText(value, 'meaning', of),
      type: type ?? { kind: 'built-in', type: 'short-text' },
      // A service with any other level is refused.
      sensitivity: level as PropertyDescription['sensitivity'],
      untrusted: untrusted === true,
    };
  }

  #type(property: Mapping, of: string): PropertyType | undefined {
    const type = this.#text(property, 'type', of);
    if (type.trim() === '') return undefined;
    if (BUILT_INS.has(type)) return { kind: 'built-in', type: type as BuiltIn };
    if (type === 'one-of') {
      const given = property.get('values');
      const values = Array.isArray(given) ? given.map(textOf) : [];
      if (values.length === 0 || !values.every((v) => v !== undefined && KEBAB.test(v))) this.#invalid(`${of} is one-of, so its \`values\` must be a list of kebab-case names, at least one`);
      return { kind: 'one-of', values: values as string[] };
    }
    const [, from, folder, key] = /^(?:([^:\s]+):)?(lifecycles|entities|scalars|value-types)\.([^.]+)$/.exec(type) ?? [];
    if (key !== undefined && KEBAB.test(key)) {
      if (folder === 'scalars') return { kind: 'scalar', type };
      if (folder === 'value-types') return { kind: 'value-type', type };
      if (from === undefined && folder === 'lifecycles') return { kind: 'lifecycle', lifecycle: key };
      if (from === undefined && folder === 'entities') {
        this.#links(key);
        return { kind: 'link', entity: key };
      }
    }
    this.#invalid(`${of} has the type ${type}, which is none the format has`);
    return undefined;
  }

  #lifecycle(name: string, value: unknown): LifecycleDescription {
    const of = `the lifecycle ${name}`;
    if (!isMapping(value)) {
      this.#invalid(`${of} is not a mapping`);
      return { name, starts: '', states: [], transitions: [] };
    }
    const states = this.#entries(value, 'states', of, true);
    /** The state each reference in `given` names, written `states.<key>`. */
    const statesIn = (given: unknown, where: string): string[] =>
      (Array.isArray(given) ? given : [given]).flatMap((reference) => {
        const state = states.find(([key]) => reference === `states.${key}`)?.[0];
        if (state === undefined) this.#invalid(`${where} is not \`states.<key>\` for one of its states`);
        return state ?? [];
      });
    const stateIn = (given: unknown, where: string) => statesIn(Array.isArray(given) ? undefined : given, where)[0] ?? '';

    const final = value.has('final') ? value.get('final') : [];
    if (!Array.isArray(final)) this.#invalid(`${of} has a \`final\` that is not a list`);
    const finals = Array.isArray(final) ? statesIn(final, `an item of \`final\` in ${of}`) : [];
    return {
      name,
      starts: stateIn(value.get('starts'), `\`starts\` in ${of}`),
      states: states.map(([key, meaning]) => {
        const text = textOf(meaning) ?? '';
        if (text.trim() === '') this.#invalid(`the state ${key} of ${of} has no meaning`);
        return { name: key, meaning: text, final: finals.includes(key) };
      }),
      transitions: this.#entries(value, 'transitions', of, true).map(([key, transition]) => {
        const at = `the transition ${key} of ${of}`;
        if (!isMapping(transition)) {
          this.#invalid(`${at} is not a mapping`);
          return { name: key, from: [], to: '', after: null };
        }
        const from = statesIn(transition.get('from'), `\`from\` in ${at}`);
        if (Array.isArray(transition.get('from')) && (transition.get('from') as unknown[]).length === 0) this.#invalid(`\`from\` in ${at} names no state`);
        return { name: key, from, to: stateIn(transition.get('to'), `\`to\` in ${at}`), after: this.#optionalText(transition, 'after', at) };
      }),
    };
  }
}

/** Reads the entity specs, and reports what is wrong with them without the schema. */
export function readEntitySpecs(texts: unknown, problems: Problems): EntitySpecs {
  const specs = new Map<string, EntitySpec | null>();
  const labels = new Map<string, unknown>();
  /** Each entity linked to, with the first entity whose spec links to it. */
  const links = new Map<string, string>();
  for (const [index, text] of (Array.isArray(texts) ? (texts as unknown[]) : []).entries()) {
    const read = readYaml(text);
    const spec = 'value' in read && isMapping(read.value) ? read.value : undefined;
    const name = spec?.get('entity');
    if (!spec || typeof name !== 'string' || !KEBAB.test(name)) {
      report(problems, 'entity_spec_invalid', `entitySpecs[${index}]`, 'problem' in read ? read.problem : 'it names no entity: `entity` must be a kebab-case name');
      continue;
    }
    const object = `entities.${name}`;
    let valid = true;
    const invalid = (what: string) => {
      report(problems, 'entity_spec_invalid', object, what);
      valid = false;
    };
    if (specs.has(name)) {
      invalid('more than one entity spec is for this entity');
      specs.set(name, null);
      continue;
    }
    const reader = new EntityReader(
      spec,
      invalid,
      (entity) => links.has(entity) || links.set(entity, name),
      (property, level) => report(problems, 'property_too_sensitive', `${object}.properties.${property}`, `it is marked ${level}, and the runner can't keep such a value out of results`),
    );
    const entity = { ...reader.read(name), label: null };
    specs.set(name, valid ? entity : null);
    labels.set(name, spec.get('label'));
  }
  for (const [entity, from] of links) {
    if (!specs.has(entity)) report(problems, 'entity_spec_missing', `entities.${entity}`, `the spec of entities.${from} links to it, and no entity spec for it was given`);
  }
  for (const spec of specs.values()) {
    if (!spec?.shared) continue;
    for (const { name: property, type } of spec.properties.values()) {
      const linked = type.kind === 'link' ? specs.get(type.entity) : undefined;
      if (linked && !linked.shared) {
        report(problems, 'shared_entity_links_to_tenant', `entities.${spec.name}.properties.${property}`, `every tenant shares entities.${spec.name}, and this links to entities.${linked.name}, which is not shared`);
      }
    }
  }
  // Only now is it known which specs are valid.
  const parts = readLabels(specs, labels, problems);
  return new Map([...specs].map(([name, spec]) => [name, spec && { ...spec, label: parts.get(name) ?? null }]));
}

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
        const named = problems.some((p) => p.check === 'entity_spec_missing' && p.object === `entities.${entity}`);
        if (entity !== undefined && !specs.has(entity) && !named) {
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
      if (field.name === 'id' || isRecordVersion(field)) continue;
      const path = specPathOf(schema, field);
      const known =
        path === undefined
          ? [...spec.properties.keys()].some((p) => camelCase(p) === field.name)
          : [...spec.properties.keys()].some((p) => path === `entities.${entity}.properties.${p}`) || [...spec.definitions].some((d) => path === `entities.${entity}.definitions.${d}`);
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
