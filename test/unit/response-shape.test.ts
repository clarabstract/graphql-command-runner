import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describeService, responseShape, withLinksAsIds } from '../../src/index.ts';
import { SCHEMA_FILES } from '../fixtures/notes/service.ts';

const framework = await readFile(SCHEMA_FILES[0]!, 'utf8');
const { schema, operations } = describeService([
  framework,
  `
  enum Role { STAFF }
  type Money @spec(path: "value-types.money") { amount: Decimal! currency: String! }
  type Room @spec(path: "entities.room") { id: ID! code: String! }
  type Booking @spec(path: "entities.booking") { id: ID! room: Room! neighbours: [Room!]! price: Money }
  type Query {
    booking(id: ID!): Booking @allow(roles: [STAFF])
    count: Int @allow(roles: [STAFF])
  }
  type Mutation {
    holdRoom(room: ID!): HoldRoomPayload! @effect(kind: WRITE) @allow(roles: [STAFF])
  }
  type HoldRoomPayload { booking: Booking errors: [HoldRoomError!]! }
  union HoldRoomError = RoomTaken
  type RoomTaken implements Error { message: String! booking: Booking! }
  `,
]);
const shapeOf = (name: string) => responseShape(schema, operations.find((op) => op.name === name)!.responseDocument);

describe('withLinksAsIds', () => {
  it('sends an entity reached from inside another as its bare ID, a list of them as IDs, and the rest as it is', () => {
    const value = { id: 'b1', room: { id: 'r1' }, neighbours: [{ id: 'r2' }, { id: 'r3' }], price: { amount: '1.50', currency: 'EUR' } };
    assert.deepEqual(withLinksAsIds(shapeOf('booking'), value), { id: 'b1', room: 'r1', neighbours: ['r2', 'r3'], price: { amount: '1.50', currency: 'EUR' } });
  });

  it('does the same inside a declared error, and keeps its type name', () => {
    const value = { booking: null, errors: [{ __typename: 'RoomTaken', message: 'taken', booking: { id: 'b1', room: { id: 'r1' }, neighbours: [], price: null } }] };
    assert.deepEqual(withLinksAsIds(shapeOf('holdRoom'), value), {
      booking: null,
      errors: [{ __typename: 'RoomTaken', message: 'taken', booking: { id: 'b1', room: 'r1', neighbours: [], price: null } }],
    });
  });

  it('gives null for null, whatever the shape', () => {
    assert.equal(withLinksAsIds(shapeOf('booking'), null), null);
    assert.equal(withLinksAsIds(shapeOf('count'), null), null);
    assert.equal(withLinksAsIds(shapeOf('count'), 3), 3);
  });
});
