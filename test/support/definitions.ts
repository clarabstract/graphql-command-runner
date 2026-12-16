// The fixtures' service definitions, read from their schema and entity specs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ServiceDefinition } from '../../src/index.ts';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');

/** The definition of the fixture service in `test/fixtures/<name>`. */
export function fixtureDefinition(name: 'notes' | 'room-booking' | 'media-wishlist'): ServiceDefinition {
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
 * the `Role` enum (`MEMBER`, `ADMIN`). `entities` gives each entity's
 * property names; every one of them has the sensitivity `none`.
 */
export function definitionOf(schema: string, entities: { readonly [entity: string]: readonly string[] } = {}): ServiceDefinition {
  return {
    name: 'test-service',
    schema: `enum Role { MEMBER ADMIN }\n${schema}`,
    entitySpecs: Object.entries(entities).map(([entity, properties]) => entitySpec(entity, Object.fromEntries(properties.map((p) => [p, undefined])))),
  };
}

/** The text of an entity spec, from each property's sensitivity. `undefined` leaves the sensitivity out. */
export function entitySpec(entity: string, properties: { readonly [property: string]: string | undefined }, rest = ''): string {
  const lines = Object.entries(properties).flatMap(([name, level]) => [`  ${name}:`, '    type: short-text', ...(level === undefined ? [] : [`    sensitivity: ${level}`])]);
  return [`entity: ${entity}`, lines.length > 0 ? 'properties:' : 'properties: {}', ...lines, rest, ''].join('\n');
}
