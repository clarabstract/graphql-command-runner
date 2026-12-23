import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parse, print, validate } from 'graphql';
import { createCommandRunner, describeService, type Caller, type OperationDescription, type ResponseShape } from '../../src/index.ts';
import { definitionOf, fixtureDefinition } from '../support/definitions.ts';
import { fakeSql } from '../support/fake-sql.ts';
import { newWireId } from '../support/ids.ts';

const notes = describeService(fixtureDefinition('notes'));
const operation = (service: { operations: readonly OperationDescription[] }, name: string) => service.operations.find((op) => op.name === name)!;
const variablesOf = (document: string) => {
  const definition = parse(document).definitions[0];
  return definition?.kind === 'OperationDefinition' ? (definition.variableDefinitions ?? []).map((v) => `${v.variable.name.value}: ${print(v.type)}`) : [];
};
const normal = (document: string) => print(parse(document));

const scalar = (type: string, nullable = false) => ({ nullable, kind: 'scalar', type });
const field = (name: string, shape: unknown) => ({ name, shape });
const NOTE_FIELDS = [field('id', scalar('ID')), field('body', scalar('String')), field('colour', { nullable: false, kind: 'enum', type: 'NoteColour' }), field('authorId', scalar('ID'))];
const NOTE = { nullable: false, kind: 'object', type: 'Note', fields: NOTE_FIELDS };

describe('the shape of an operation result', () => {
  it('is an object with its fields in schema order, for an entity', () => {
    assert.deepEqual(operation(notes, 'note').responseShape, { ...NOTE, nullable: false });
  });

  it('is not nullable for the one nullable entity an operation returns, where null is notFound', () => {
    assert.equal(operation(notes, 'note').responseShape.nullable, false);
    assert.equal(operation(notes, 'writeFromQuery').responseShape.nullable, false);
  });

  it('is a list of objects for a list of entities', () => {
    assert.deepEqual(operation(notes, 'notes').responseShape, { nullable: false, kind: 'list', item: NOTE });
  });

  it('is nullable for a nullable scalar, which is an ok result that can hold null', () => {
    assert.deepEqual(operation(notes, 'adminReport').responseShape, scalar('String', true));
  });

  it('holds a value type in full, and its scalars by the name of their type', () => {
    assert.deepEqual(operation(notes, 'scalarValues').responseShape, {
      nullable: true,
      kind: 'object',
      type: 'Amounts',
      fields: [field('day', scalar('Date', true)), field('at', scalar('DateTime', true)), field('amount', scalar('Decimal', true))],
    });
    assert.deepEqual(operation(notes, 'transactionSettings').responseShape.nullable, false);
  });

  it("holds a payload's declared errors as one shape of kind errors, with each member as an object", () => {
    assert.deepEqual(operation(notes, 'addNote').responseShape, {
      nullable: false,
      kind: 'object',
      type: 'AddNotePayload',
      fields: [
        field('note', { ...NOTE, nullable: true }),
        field('errors', {
          nullable: false,
          kind: 'errors',
          members: [{ kind: 'object', type: 'BodyTaken', fields: [field('message', scalar('String')), field('note', NOTE)] }],
        }),
      ],
    });
  });

  it('holds the framework NotFound as a declared error with a message', () => {
    const shape = operation(notes, 'removeNote').responseShape;
    assert.equal(shape.kind, 'object');
    const errors = shape.kind === 'object' ? shape.fields.find((f) => f.name === 'errors')!.shape : undefined;
    assert.equal(errors?.kind, 'errors');
    const [member] = errors?.kind === 'errors' ? errors.members : [];
    assert.equal(member?.type, 'NotFound');
    assert.ok(member?.fields.some((f) => f.name === 'message' && f.shape.kind === 'scalar'));
  });

  it('is plain data', () => {
    for (const op of notes.operations) assert.deepEqual(JSON.parse(JSON.stringify(op.responseShape)), op.responseShape, op.name);
  });
});

describe('links in a shape', () => {
  const rooms = describeService(
    definitionOf(
      `
      type Building @spec(path: "entities.building") { id: ID! name: String! }
      type Room @spec(path: "entities.room") { id: ID! code: String! building: Building! }
      type Booking @spec(path: "entities.booking") { id: ID! room: Room! backup: Room neighbours: [Room!]! }
      type Query {
        booking: Booking @allow(roles: [MEMBER])
        room: Room @allow(roles: [MEMBER])
        building: Building @allow(roles: [MEMBER])
      }
      `,
      { building: ['name'], room: ['code', 'building'], booking: ['room', 'backup', 'neighbours'] },
    ),
  );

  it('is a link for an entity held by a field inside another entity, nullable as the field is', () => {
    assert.deepEqual(operation(rooms, 'booking').responseShape, {
      nullable: false,
      kind: 'object',
      type: 'Booking',
      fields: [
        field('id', scalar('ID')),
        field('room', { nullable: false, kind: 'link', type: 'Room' }),
        field('backup', { nullable: true, kind: 'link', type: 'Room' }),
        field('neighbours', { nullable: false, kind: 'list', item: { nullable: false, kind: 'link', type: 'Room' } }),
      ],
    });
  });

  it('holds the entity an operation returns in full, and its own links as links', () => {
    assert.deepEqual(operation(rooms, 'room').responseShape, {
      nullable: false,
      kind: 'object',
      type: 'Room',
      fields: [field('id', scalar('ID')), field('code', scalar('String')), field('building', { nullable: false, kind: 'link', type: 'Building' })],
    });
  });

  it('selects each link as { id } in the generated document', () => {
    assert.equal(
      normal(operation(rooms, 'booking').responseDocument),
      normal('query booking { booking { id room { id } backup { id } neighbours { id } } }'),
    );
    assert.equal(normal(operation(rooms, 'room').responseDocument), normal('query room { room { id code building { id } } }'));
  });
});

describe('the generated response document', () => {
  it('holds one operation, named as the operation, that selects what the shape describes', () => {
    assert.equal(
      normal(operation(notes, 'note').responseDocument),
      normal('query note($id: ID!) { note(id: $id) { id body colour authorId } }'),
    );
    assert.equal(
      normal(operation(notes, 'addNote').responseDocument),
      normal(`mutation addNote($body: String!, $colour: NoteColour!, $idempotencyKey: String) {
        addNote(body: $body, colour: $colour, idempotencyKey: $idempotencyKey) {
          note { id body colour authorId }
          errors { __typename ... on BodyTaken { message note { id body colour authorId } } }
        }
      }`),
    );
    for (const op of notes.operations) {
      const document = parse(op.responseDocument);
      const definitions = document.definitions.filter((d) => d.kind === 'OperationDefinition');
      assert.equal(definitions.length, 1, op.name);
      assert.equal(definitions[0]!.kind === 'OperationDefinition' && definitions[0]!.name?.value, op.name);
      assert.equal(definitions[0]!.kind === 'OperationDefinition' && definitions[0]!.operation, op.kind);
    }
  });

  it('has a variable for each argument, idempotencyKey included, and none for a mutation declared idempotent', () => {
    assert.deepEqual(variablesOf(operation(notes, 'addNote').responseDocument), ['body: String!', 'colour: NoteColour!', 'idempotencyKey: String']);
    assert.deepEqual(variablesOf(operation(notes, 'markNoteRead').responseDocument), ['id: ID!']);
    assert.deepEqual(variablesOf(operation(notes, 'notes').responseDocument), []);
    assert.deepEqual(variablesOf(operation(notes, 'echoIds').responseDocument), ['ids: [ID!]!', 'pair: IdPair']);
  });

  it('has a variable that is nullable where the argument has a default', () => {
    const service = describeService(
      definitionOf('type Query { page(first: Int! = 10, after: Cursor, kind: String! = "x"): Int @allow(roles: [MEMBER]) }'),
    );
    const types = variablesOf(operation(service, 'page').responseDocument);
    assert.deepEqual(types, ['first: Int', 'after: Cursor', 'kind: String']);
  });

  it('is valid for the served schema, for every operation', () => {
    for (const op of notes.operations) assert.deepEqual(validate(notes.schema, parse(op.responseDocument)), [], op.name);
  });
});

describe('two declared errors with a field of one name that one document cannot select for both', () => {
  const caller: Caller = { userId: newWireId(), tenantId: newWireId(), roles: ['MEMBER'], scopes: ['test-service:read', 'test-service:write'] };
  const definition = definitionOf(
    `
    type Item @spec(path: "entities.item") { id: ID! name: String! }
    type Query { item: Item @allow(roles: [MEMBER]) }
    type Mutation { addItem(name: String!): AddItemPayload! @effect(kind: WRITE, idempotent: true) @allow(roles: [MEMBER]) }
    type AddItemPayload { item: Item errors: [AddItemError!]! }
    union AddItemError = TooMany | TooFew
    type TooMany implements Error { message: String! limit: Int! }
    type TooFew implements Error { message: String! limit: String! }
    `,
    { item: ['name'] },
  );
  const service = describeService(definition);
  const addItem = operation(service, 'addItem');

  async function runWith(errors: unknown[]) {
    const { sql } = fakeSql();
    const runner = await createCommandRunner({ ...definition, handlers: { item: () => null, addItem: () => ({ item: null, errors }) }, sql, logFailure: () => {} });
    return runner.execute({ document: addItem.responseDocument, variables: { name: 'n' }, caller });
  }

  it('gives the document an alias for such a field, so that it is valid', () => {
    assert.deepEqual(validate(service.schema, parse(addItem.responseDocument)), []);
  });

  it('keeps the own name of the field in the shape', () => {
    const errors = addItem.responseShape.kind === 'object' ? addItem.responseShape.fields.find((f) => f.name === 'errors')!.shape : undefined;
    const members = errors?.kind === 'errors' ? errors.members : [];
    assert.deepEqual(members.map((m) => [m.type, m.fields.map((f) => f.name)]), [['TooMany', ['message', 'limit']], ['TooFew', ['message', 'limit']]]);
  });

  it('keeps the own name of the field in result and errors, and shows the alias only in response', async () => {
    const many = await runWith([{ __typename: 'TooMany', message: 'm', limit: 3 }]);
    const few = await runWith([{ __typename: 'TooFew', message: 'f', limit: 'x' }]);
    assert.equal(many.outcome, 'declaredError');
    assert.equal(few.outcome, 'declaredError');
    assert.deepEqual('result' in many && many.result, { item: null, errors: [{ __typename: 'TooMany', message: 'm', limit: 3 }] });
    assert.deepEqual('errors' in few && few.errors, [{ __typename: 'TooFew', message: 'f', limit: 'x' }]);
    const responded = [many, few].map((r) => ((r.response.data!['addItem'] as { errors: Record<string, unknown>[] }).errors[0]!));
    const keysOf = (entry: Record<string, unknown>) => Object.keys(entry).filter((k) => k !== '__typename' && k !== 'message');
    assert.equal(keysOf(responded[0]!).length, 1);
    assert.equal(keysOf(responded[1]!).length, 1);
    assert.equal(responded[0]![keysOf(responded[0]!)[0]!], 3);
    assert.equal(responded[1]![keysOf(responded[1]!)[0]!], 'x');
    assert.ok(keysOf(responded[0]!)[0] !== 'limit' || keysOf(responded[1]!)[0] !== 'limit', 'one of them is under an alias');
  });
});
