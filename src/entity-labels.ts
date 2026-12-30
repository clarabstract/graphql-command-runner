// The labels of the service's entities: reading them from the entity specs, and
// whether the service returns what each one needs.
import { isObjectType } from 'graphql';
import type { EntitySpec, EntitySpecs } from './entity-specs.ts';
import { readLabelFormat } from './label-format.ts';
import { entityOf } from './link-positions.ts';
import { report, type Problems } from './problems.ts';
import { objectTypesInFull } from './response-shape.ts';
import type { ServiceSchema } from './service-schema.ts';
import { fieldRefersTo } from './spec-references.ts';
import type { EntityDescription, EntityLabel, LabelPart, ServiceCheck } from './types.ts';

/** `label` in parts, or why it isn't a label of `spec`. */
function partsOf(label: unknown, spec: EntitySpec): readonly LabelPart[] | { problem: string } {
  if (typeof label !== 'string') return { problem: 'it is not text. Is a label that starts with a brace in quotes?' };
  const parts: LabelPart[] = [];
  // Split on a capture: every second piece is what one pair of braces holds.
  for (const [index, piece] of label.split(/\{([^{}]*)\}/).entries()) {
    if (index % 2 === 0) {
      if (/[{}]/.test(piece)) return { problem: 'it has a brace that is not part of a {properties.<key>} or {properties.<key>, <type>, <style>}' };
      if (piece !== '') parts.push({ kind: 'text', text: piece });
      continue;
    }
    const comma = piece.indexOf(',');
    const reference = comma === -1 ? piece : piece.slice(0, comma);
    const property = reference.startsWith('properties.') ? spec.properties.get(reference.slice('properties.'.length)) : undefined;
    if (!property) return { problem: `it holds {${piece}}, which is not {properties.<key>} for a property of the entity` };
    const part = { kind: 'property', property: property.name, link: property.type.kind === 'link' ? property.type.entity : null } as const;
    if (comma === -1) {
      parts.push(part);
      continue;
    }
    const format = readLabelFormat(piece.slice(comma + 1), property);
    if ('problem' in format) return format;
    parts.push({ ...part, format });
  }
  return parts.some((part) => part.kind === 'property') ? parts : { problem: 'it holds no property of the entity' };
}

type Labels = ReadonlyMap<string, readonly LabelPart[]>;

/** The entities whose labels are part of the label of `entity`, through its links, followed through. Holds `entity` itself when its label leads back to it. */
function linkedFrom(entity: string, labels: Labels): ReadonlySet<string> {
  const seen = new Set<string>();
  const from = [entity];
  for (let next = from.pop(); next !== undefined; next = from.pop()) {
    for (const part of labels.get(next) ?? []) {
      if (part.kind !== 'property' || part.link === null || seen.has(part.link)) continue;
      seen.add(part.link);
      from.push(part.link);
    }
  }
  return seen;
}

/** Reads the label of each valid spec from what its YAML holds, and reports each that is missing or invalid. Gives the others. */
export function readLabels(specs: EntitySpecs, given: ReadonlyMap<string, unknown>, problems: Problems): Labels {
  const labels = new Map<string, readonly LabelPart[]>();
  for (const [name, spec] of specs) {
    if (!spec) continue;
    const label = given.get(name) ?? '';
    if (typeof label === 'string' && label.trim() === '') {
      report(problems, 'entity_label_missing', `entities.${name}`, 'it has no `label`, which says how a person recognises one record');
      continue;
    }
    const parts = partsOf(label, spec);
    if ('problem' in parts) report(problems, 'entity_label_invalid', `entities.${name}.label`, parts.problem);
    else labels.set(name, parts);
  }
  const circular = [...labels.keys()].filter((name) => linkedFrom(name, labels).has(name));
  for (const name of circular) {
    report(problems, 'entity_label_invalid', `entities.${name}.label`, 'it leads back to itself through the links in it');
    labels.delete(name);
  }
  return labels;
}

/** The checks that leave some result unknown, so that what the service returns can't be told. */
const RESULT_UNKNOWN: ReadonlySet<ServiceCheck> = new Set<ServiceCheck>(['object_type_without_spec', 'response_shape_unsupported', 'field_takes_arguments', 'root_type_returned']);

/** Reports each label that needs a property no one object the service returns has. Goes after the checks of the schema's types and results. */
export function checkLabelsReturned(service: ServiceSchema, specs: EntitySpecs, problems: Problems): void {
  if (problems.some((p) => RESULT_UNKNOWN.has(p.check))) return;
  const { schema } = service;
  const inFull = [...objectTypesInFull(service)];
  for (const [name, spec] of specs) {
    if (!spec?.label) continue;
    const needed = new Set(spec.label.flatMap((part) => (part.kind === 'property' ? [part.property] : [])));
    const candidates = inFull.filter((type) => entityOf(schema, type) === name && String(type.getFields()['id']?.type) === 'ID!');
    const lacking = candidates.map((type) => {
      const shown = Object.values(type.getFields()).map((field) => fieldRefersTo(schema, specs, type, field));
      return { type, properties: [...needed].filter((key) => !shown.some((item) => item?.kind === 'property' && item.entity === name && item.property === key)) };
    });
    if (lacking.some(({ properties }) => properties.length === 0)) continue;
    const [nearest] = lacking.sort((a, b) => a.properties.length - b.properties.length);
    report(
      problems,
      'entity_label_not_returned',
      `entities.${name}.label`,
      nearest
        ? `it needs ${nearest.properties.join(', ')}, and ${nearest.type.name} has no field for that`
        : `no operation returns a type with id: ID! that exposes entities.${name} in full. A link gives only an ID`,
    );
  }
}

const LEVELS = ['none', 'confidential', 'personal'] as const;

/** Each entity as `describeService` gives it out. Only for specs with no problem. */
export function describeEntities(specs: EntitySpecs): EntityDescription[] {
  const valid = [...specs.values()].filter((spec) => spec !== null);
  const labels: Labels = new Map(valid.map((spec) => [spec.name, spec.label ?? []]));
  const describeLabel = (name: string): EntityLabel => {
    const shown = [name, ...linkedFrom(name, labels)].flatMap((entity) =>
      labels.get(entity)!.flatMap((part) => (part.kind === 'property' ? [specs.get(entity)!.properties.get(part.property)!] : [])),
    );
    return {
      parts: labels.get(name)!,
      sensitivity: LEVELS[Math.max(...shown.map((property) => LEVELS.indexOf(property.sensitivity)))]!,
      untrusted: shown.some((property) => property.untrusted),
    };
  };
  return valid.map((spec) => ({
    name: spec.name,
    description: spec.description,
    label: describeLabel(spec.name),
    properties: [...spec.properties.values()],
    lifecycles: [...spec.lifecycles.values()],
  }));
}
