// The fixtures' service definitions, read from their schema and entity specs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ServiceDefinition } from '../../src/index.ts';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');

/** The definition of the fixture service in `test/fixtures/<name>`. */
export function fixtureDefinition(name: 'notes' | 'room-booking' | 'media-wishlist' | 'workshop'): ServiceDefinition {
  const folder = path.join(FIXTURES, name);
  const entities = path.join(folder, 'entities');
  return {
    name,
    schema: fs.readFileSync(path.join(folder, 'schema.graphql'), 'utf8'),
    entitySpecs: fs.readdirSync(entities).map((file) => fs.readFileSync(path.join(entities, file), 'utf8')),
  };
}

/**
 * A definition around a few declarations, for a test about a schema: it adds
 * the `Role` enum (`MEMBER`, marked for chat, and `ADMIN`). `entities` gives each entity's
 * property names; every one of them has the sensitivity `none`, and the first
 * is the entity's label.
 */
export function definitionOf(schema: string, entities: { readonly [entity: string]: readonly string[] } = {}): ServiceDefinition {
  return {
    name: 'test-service',
    schema: `enum Role { MEMBER @chat ADMIN }\n${schema}`,
    entitySpecs: Object.entries(entities).map(([entity, properties]) => entitySpec(entity, Object.fromEntries(properties.map((p) => [p, undefined])))),
  };
}

/**
 * The text of an entity spec, from each property's sensitivity. `undefined`
 * leaves the sensitivity out. The first property is the label. With no
 * property given it has one, `called`.
 */
export function entitySpec(entity: string, properties: { readonly [property: string]: string | undefined }, rest = ''): string {
  const given = Object.keys(properties).length > 0 ? properties : { called: undefined };
  const lines = Object.entries(given).flatMap(([name, level]) => [`  ${name}:`, '    type: short-text', ...(level === undefined ? [] : [`    sensitivity: ${level}`])]);
  return [`entity: ${entity}`, `description: One ${entity}.`, `label: "{properties.${Object.keys(given)[0]}}"`, 'properties:', ...lines, rest, ''].join('\n');
}

/**
 * The definition with a query added for each entity whose label is one
 * property, returning a type that has it. For a test about something else,
 * so that `entity_label_not_returned` stays out of it.
 */
export function returningLabels(definition: ServiceDefinition): ServiceDefinition {
  const labels = new Map(
    definition.entitySpecs.flatMap((text) => {
      const [entity, property] = [/^entity: ([a-z0-9-]+)$/m.exec(text)?.[1], /^label: "\{properties\.([a-z0-9-]+)\}"$/m.exec(text)?.[1]];
      return entity && property ? [[entity, property] as const] : [];
    }),
  );
  const added = [...labels].map(([entity, property], n) => {
    return `type Returned${n} @spec(path: "entities.${entity}") { id: ID! shown: String @spec(path: "entities.${entity}.properties.${property}") }
      extend type Query { returned${n}: Returned${n} @allow(roles: [MEMBER]) }`;
  });
  return { ...definition, schema: [definition.schema, ...added].join('\n') };
}
