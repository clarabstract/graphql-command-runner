// describeService: a service's operations, roles, scopes and response shapes as
// plain data, from its definition alone.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Kind, parse, print, printSchema, validate, type DocumentNode, type SelectionSetNode } from 'graphql';
import {
  createCommandRunner,
  describeService,
  ServiceDefinitionError,
  type Handler,
  type ResponseShape,
  type ServiceDefinition,
  type ServiceDescription,
} from '../../src/index.ts';
import { definitionOf, fixtureDefinition } from '../support/definitions.ts';
import { fakeSql } from '../support/fake-sql.ts';
import { newWireId } from '../support/ids.ts';

const R = '@allow(roles: [MEMBER])';
const W = '@effect(kind: WRITE) @allow(roles: [MEMBER])';

const FIXTURES = ['notes', 'room-booking', 'media-wishlist'] as const;

/** A document in a form that does not depend on its white space. */
const normal = (text: string) => print(parse(text));
const operation = (description: ServiceDescription, name: string) => {
  const found = description.operations.find((op) => op.name === name);
  assert.ok(found, `no operation ${name}`);
  return found;
};

describe('what describeService gives', () => {
  const notes = describeService(fixtureDefinition('notes'));

  it('is the service’s name, the schema’s description, roles, scopes and operations', () => {
    assert.equal(notes.name, 'notes');
    assert.match(notes.description ?? '', /^A test service that keeps notes in a household\./);
    assert.deepEqual(notes.roles, [
      { name: 'MEMBER', description: null, chat: true },
      { name: 'ADMIN', description: null, chat: false },
    ]);
    assert.deepEqual(notes.scopes, { read: 'notes:read', write: 'notes:write', admin: 'notes:admin' });
  });

  it('has no description when the schema definition has none, and none when there is no schema definition', () => {
    assert.equal(describeService(definitionOf(`type Query { a: Int ${R} }`)).description, null);
    assert.equal(describeService(definitionOf(`"""Says what it does.""" schema { query: Query } type Query { a: Int ${R} }`)).description, 'Says what it does.');
  });

  it('gives the values of the Role enum in order, with their descriptions', () => {
    const rooms = describeService(fixtureDefinition('room-booking'));
    assert.deepEqual(rooms.roles, [
      { name: 'STAFF', description: 'Any member of staff.', chat: false },
      { name: 'FACILITIES', description: 'Facilities staff, who manage the rooms.', chat: false },
    ]);
    assert.equal(rooms.name, 'room-booking');
    assert.match(rooms.description ?? '', /^Keeps bookings of the office's meeting rooms\./);
  });

  it('is plain data, frozen, but for the schema', () => {
    const { schema, ...data } = notes;
    assert.deepEqual(JSON.parse(JSON.stringify(data)), data);
    const frozen = (value: unknown, path: string): void => {
      if (value === null || typeof value !== 'object') return;
      assert.ok(Object.isFrozen(value), `${path} is frozen`);
      for (const [key, inner] of Object.entries(value)) frozen(inner, `${path}.${key}`);
    };
    assert.ok(Object.isFrozen(notes));
    frozen(data.roles, 'roles');
    frozen(data.scopes, 'scopes');
    frozen(data.operations, 'operations');
    frozen(data.entities, 'entities');
    frozen(data.sharedEntities, 'sharedEntities');
    frozen(data.types, 'types');
    assert.equal(typeof schema.getQueryType, 'function');
    assert.throws(() => {
      (notes.operations as unknown as unknown[]).push(1);
    }, TypeError);
  });

  it('lists queries, then mutations, each in schema order', () => {
    const description = describeService(
      definitionOf(`type Mutation { m1: Int ${W} m2: Int ${W} } type Query { q1: Int ${R} q2: Int ${R} } extend type Query { q3: Int ${R} } extend type Mutation { m3: Int ${W} }`),
    );
    assert.deepEqual(
      description.operations.map((op) => [op.kind, op.name]),
      [['query', 'q1'], ['query', 'q2'], ['query', 'q3'], ['mutation', 'm1'], ['mutation', 'm2'], ['mutation', 'm3']],
    );
    assert.deepEqual(
      notes.operations.filter((op) => op.kind === 'query').map((op) => op.name),
      ['notes', 'note', 'transactionSettings', 'writeFromQuery', 'adminReport', 'echoIds', 'scalarValues'],
    );
    assert.deepEqual(
      notes.operations.filter((op) => op.kind === 'mutation').map((op) => op.name),
      ['addNote', 'addNoteThenRefuse', 'addNoteThenThrow', 'addNoteBadResult', 'addNoteTwice', 'removeNote', 'markNoteRead'],
    );
  });

  it('gives each operation its description, roles, scope, effect and idempotence', () => {
    const { responseDocument, responseShape, ...addNote } = operation(notes, 'addNote');
    assert.equal(typeof responseDocument, 'string');
    assert.equal(responseShape.kind, 'object');
    assert.deepEqual(addNote, {
      name: 'addNote',
      kind: 'mutation',
      description: 'Adds a note. Refused if the tenant already has a note with that body.',
      roles: ['MEMBER'],
      scope: 'notes:write',
      effect: 'WRITE',
      idempotent: false,
      creates: [],
      performs: [],
      changes: [],
      removes: [],
      actsOn: null,
      actsOnSeveral: null,
      versionArgument: null,
      arguments: ['body', 'colour', 'idempotencyKey'].map((name) => ({ name, refersTo: null, takesIdOf: null })),
    });
    const pick = ({ roles, scope, effect, idempotent, kind }: ReturnType<typeof operation>) => ({ kind, roles, scope, effect, idempotent });
    assert.deepEqual(pick(operation(notes, 'removeNote')), { kind: 'mutation', roles: ['MEMBER', 'ADMIN'], scope: 'notes:write', effect: 'DESTRUCTIVE', idempotent: false });
    assert.deepEqual(pick(operation(notes, 'markNoteRead')), { kind: 'mutation', roles: ['MEMBER'], scope: 'notes:write', effect: 'WRITE', idempotent: true });
    assert.deepEqual(pick(operation(notes, 'adminReport')), { kind: 'query', roles: ['ADMIN'], scope: 'notes:read', effect: null, idempotent: false });
    assert.equal(operation(notes, 'notes').description, 'Every note in the caller\'s tenant.');
    assert.equal(describeService(definitionOf(`type Query { bare: Int ${R} }`)).operations[0]!.description, null);
  });

  it('lists a role once however often @allow names it', () => {
    const description = describeService(definitionOf(`type Query { a: Int @allow(roles: [ADMIN, MEMBER, ADMIN]) }`));
    assert.deepEqual(description.operations[0]!.roles, ['ADMIN', 'MEMBER']);
  });

  it('builds the scopes from the name, one for reading, one for writing and one for admin roles', () => {
    const description = describeService({ ...definitionOf(`type Query { q: Int ${R} } type Mutation { m: Int ${W} }`), name: 'media-wishlist' });
    assert.deepEqual(description.scopes, { read: 'media-wishlist:read', write: 'media-wishlist:write', admin: 'media-wishlist:admin' });
    assert.deepEqual(description.operations.map((op) => op.scope), ['media-wishlist:read', 'media-wishlist:write']);
  });

  it('describes each fixture, with a response document that is valid for its schema', () => {
    for (const name of FIXTURES) {
      const description = describeService(fixtureDefinition(name));
      assert.ok(description.operations.length > 0);
      for (const op of description.operations) {
        assert.deepEqual(validate(description.schema, parse(op.responseDocument)), [], `${name} ${op.name}`);
        const [definition, ...more] = parse(op.responseDocument).definitions;
        assert.equal(more.length, 0, 'one definition');
        assert.ok(definition?.kind === Kind.OPERATION_DEFINITION && definition.name?.value === op.name && definition.operation === op.kind, `named as ${op.name}`);
      }
    }
  });

  it('has no resolvers, so it can not run an operation', () => {
    for (const name of FIXTURES) {
      const { schema } = describeService(fixtureDefinition(name));
      for (const type of Object.values(schema.getTypeMap())) {
        if (!('getFields' in type) || type.name.startsWith('__')) continue;
        for (const field of Object.values(type.getFields() as unknown as Record<string, { resolve?: unknown; subscribe?: unknown }>)) {
          assert.equal(field.resolve, undefined, `${type.name} has a resolver`);
          assert.equal(field.subscribe, undefined);
        }
      }
    }
  });

  it('asks nothing about handlers or schemas', () => {
    const definition = { ...fixtureDefinition('notes'), handlers: { nothing: 'to see here', addNote: 5 }, schemas: [] } as ServiceDefinition;
    assert.ok(describeService(definition));
  });

  it('throws a ServiceDefinitionError with the problems of the definition', () => {
    assert.throws(
      () => describeService({ ...definitionOf(`type Query { a(tenant: ID): Int ${R} b: Int }`), name: 'Bad Name' }),
      (error: unknown) =>
        error instanceof ServiceDefinitionError &&
        JSON.stringify(error.problems.map((p) => [p.check, p.object]).sort()) ===
          JSON.stringify([['argument_name_reserved', 'a.tenant'], ['no_roles_allowed', 'b'], ['service_name_invalid', 'Bad Name']].sort()),
    );
  });

  it('is what createCommandRunner serves, for the same definition', async () => {
    for (const name of FIXTURES) {
      const definition = fixtureDefinition(name);
      const described = describeService(definition);
      const handlers: Record<string, Handler> = Object.fromEntries(described.operations.map((op) => [op.name, () => null]));
      const runner = await createCommandRunner({ ...definition, handlers, sql: fakeSql().sql });
      const { schema: served, ...rest } = runner.service;
      const { schema, ...expected } = described;
      assert.deepEqual(rest, expected);
      assert.equal(printSchema(served), printSchema(schema));
    }
  });
});

describe('idempotencyKey', () => {
  const definition = definitionOf(`
    type Query { count(after: Int): Int ${R} }
    type Mutation {
      add(n: Int!): Int ${W}
      remove(n: Int!): Int @effect(kind: DESTRUCTIVE) @allow(roles: [MEMBER])
      set(n: Int!): Int @effect(kind: WRITE, idempotent: true) @allow(roles: [MEMBER])
    }
    extend type Mutation { more(n: Int!): Int ${W} }`);
  const description = describeService(definition);
  const args = (root: 'Query' | 'Mutation', name: string) =>
    Object.values((description.schema.getType(root) as unknown as { getFields(): Record<string, { args: { name: string; type: unknown }[] }> }).getFields()[name]!.args).map(
      (a) => `${a.name}: ${String(a.type)}`,
    );

  it('is an optional String argument of each mutation not declared idempotent, in the served schema, and of nothing else', () => {
    assert.deepEqual(args('Mutation', 'add'), ['n: Int!', 'idempotencyKey: String']);
    assert.deepEqual(args('Mutation', 'remove'), ['n: Int!', 'idempotencyKey: String']);
    assert.deepEqual(args('Mutation', 'more'), ['n: Int!', 'idempotencyKey: String']);
    assert.deepEqual(args('Mutation', 'set'), ['n: Int!']);
    assert.deepEqual(args('Query', 'count'), ['after: Int']);
  });

  it('is a variable of the response document of those mutations, last', () => {
    assert.equal(normal(operation(description, 'add').responseDocument), normal('mutation add($n: Int!, $idempotencyKey: String) { add(n: $n, idempotencyKey: $idempotencyKey) }'));
    assert.equal(normal(operation(description, 'more').responseDocument), normal('mutation more($n: Int!, $idempotencyKey: String) { more(n: $n, idempotencyKey: $idempotencyKey) }'));
    assert.equal(normal(operation(description, 'set').responseDocument), normal('mutation set($n: Int!) { set(n: $n) }'));
    assert.equal(normal(operation(description, 'count').responseDocument), normal('query count($after: Int) { count(after: $after) }'));
  });
});

describe('responseDocument and responseShape', () => {
  const definition = definitionOf(
    `enum Kind { A B }
     type Money @spec(path: "value-types.money") { amount: Decimal! currency: String }
     type Room @spec(path: "entities.room") { id: ID! name: String! kind: Kind! tags: [String!]! price: Money }
     type Booking @spec(path: "entities.booking") { id: ID! room: Room! others: [Room!]! start: DateTime }
     type BookingPage { items: [Booking!]! next: Cursor }
     type HoldPayload { booking: Booking errors: [HoldError!]! }
     union HoldError = NotFound | SlotTaken
     type SlotTaken implements Error { message: String! booking: Booking! }
     type Query {
       bookings(day: Date!, first: Int = 10, after: Cursor, ids: [ID!] = []): BookingPage! ${R}
       booking(id: ID!): Booking ${R}
       room(id: ID!): Room! ${R}
       count: Int! ${R}
       maybe: Int ${R}
       price: Money ${R}
       kinds: [Kind!]! ${R}
     }
     type Mutation {
       hold(room: ID!, n: Int! = 3): HoldPayload! ${W}
       mark(id: ID!): HoldPayload @effect(kind: WRITE, idempotent: true) @allow(roles: [MEMBER])
     }`,
    { room: ['name', 'kind', 'tags', 'price'], booking: ['room', 'others', 'start'] },
  );
  const description = describeService(definition);
  const shapeOf = (name: string) => operation(description, name).responseShape;
  const docOf = (name: string) => normal(operation(description, name).responseDocument);

  const scalar = (type: string, nullable = false): ResponseShape => ({ nullable, kind: 'scalar', type });
  const money = (nullable: boolean): ResponseShape => ({
    nullable,
    kind: 'object',
    type: 'Money',
    fields: [
      { name: 'amount', shape: scalar('Decimal') },
      { name: 'currency', shape: scalar('String', true) },
    ],
  });
  const room = (nullable: boolean): ResponseShape => ({
    nullable,
    kind: 'object',
    type: 'Room',
    fields: [
      { name: 'id', shape: scalar('ID') },
      { name: 'name', shape: scalar('String') },
      { name: 'kind', shape: { nullable: false, kind: 'enum', type: 'Kind' } },
      { name: 'tags', shape: { nullable: false, kind: 'list', item: scalar('String') } },
      { name: 'price', shape: money(true) },
    ],
  });
  const link = (nullable = false): ResponseShape => ({ nullable, kind: 'link', type: 'Room' });
  const booking = (nullable: boolean): ResponseShape => ({
    nullable,
    kind: 'object',
    type: 'Booking',
    fields: [
      { name: 'id', shape: scalar('ID') },
      { name: 'room', shape: link() },
      { name: 'others', shape: { nullable: false, kind: 'list', item: link() } },
      { name: 'start', shape: scalar('DateTime', true) },
    ],
  });
  const bookingFields = 'id room { id } others { id } start';

  it('is a scalar or an enum, or a list of them', () => {
    assert.deepEqual(shapeOf('count'), scalar('Int'));
    assert.deepEqual(shapeOf('maybe'), scalar('Int', true));
    assert.deepEqual(shapeOf('kinds'), { nullable: false, kind: 'list', item: { nullable: false, kind: 'enum', type: 'Kind' } });
    assert.equal(docOf('count'), normal('query count { count }'));
    assert.equal(docOf('kinds'), normal('query kinds { kinds }'));
  });

  it('is a value type in full, nullable as the schema says', () => {
    assert.deepEqual(shapeOf('price'), money(true));
    assert.equal(docOf('price'), normal('query price { price { amount currency } }'));
  });

  it('is an entity in full, with its links as IDs, and not nullable where null is notFound', () => {
    assert.deepEqual(shapeOf('booking'), booking(false), 'the operation’s own nullable entity can not hold null in an ok result');
    assert.deepEqual(shapeOf('room'), room(false));
    assert.equal(docOf('booking'), normal(`query booking($id: ID!) { booking(id: $id) { ${bookingFields} } }`));
    assert.equal(docOf('room'), normal('query room($id: ID!) { room(id: $id) { id name kind tags price { amount currency } } }'));
  });

  it('is a page with its items in full and its cursor', () => {
    assert.deepEqual(shapeOf('bookings'), {
      nullable: false,
      kind: 'object',
      type: 'BookingPage',
      fields: [
        { name: 'items', shape: { nullable: false, kind: 'list', item: booking(false) } },
        { name: 'next', shape: scalar('Cursor', true) },
      ],
    });
  });

  it('is a payload with its entity nullable, and its declared errors as errors with each member’s fields', () => {
    const notFound: ResponseShape = { nullable: false, kind: 'object', type: 'NotFound', fields: [{ name: 'message', shape: scalar('String') }] };
    const { nullable: _n, ...notFoundMember } = notFound;
    const expected = (): ResponseShape => ({
      nullable: false,
      kind: 'object',
      type: 'HoldPayload',
      fields: [
        { name: 'booking', shape: booking(true) },
        {
          name: 'errors',
          shape: {
            nullable: false,
            kind: 'errors',
            members: [
              notFoundMember as never,
              { kind: 'object', type: 'SlotTaken', fields: [{ name: 'message', shape: scalar('String') }, { name: 'booking', shape: booking(false) }] },
            ],
          },
        },
      ],
    });
    assert.deepEqual(shapeOf('hold'), expected());
  });

  it('keeps a nullable payload nullable, since only an entity’s null is notFound', () => {
    assert.equal(shapeOf('mark').nullable, true);
    assert.equal(shapeOf('mark').kind, 'object');
  });

  it('selects links as { id } and each declared error by its type name', () => {
    assert.equal(
      docOf('hold'),
      normal(`mutation hold($room: ID!, $n: Int, $idempotencyKey: String) {
        hold(room: $room, n: $n, idempotencyKey: $idempotencyKey) {
          booking { ${bookingFields} }
          errors {
            __typename
            ... on NotFound { message }
            ... on SlotTaken { message booking { ${bookingFields} } }
          }
        }
      }`),
    );
    assert.equal(
      docOf('bookings'),
      normal(`query bookings($day: Date!, $first: Int, $after: Cursor, $ids: [ID!]) {
        bookings(day: $day, first: $first, after: $after, ids: $ids) { items { ${bookingFields} } next }
      }`),
    );
  });

  it('has a variable for each argument, nullable where the argument has a default, and no idempotencyKey on an idempotent mutation', () => {
    const variables = (name: string) => {
      const doc = parse(operation(description, name).responseDocument);
      const definition = doc.definitions[0];
      assert.equal(definition?.kind, Kind.OPERATION_DEFINITION);
      return definition!.kind === Kind.OPERATION_DEFINITION ? (definition.variableDefinitions ?? []).map((v) => `${v.variable.name.value}: ${print(v.type)}`) : [];
    };
    assert.deepEqual(variables('bookings'), ['day: Date!', 'first: Int', 'after: Cursor', 'ids: [ID!]']);
    assert.deepEqual(variables('hold'), ['room: ID!', 'n: Int', 'idempotencyKey: String']);
    assert.deepEqual(variables('mark'), ['id: ID!']);
    assert.deepEqual(variables('count'), []);
  });

  it('is valid for the schema', () => {
    for (const op of description.operations) assert.deepEqual(validate(description.schema, parse(op.responseDocument)), [], op.name);
  });
});

describe('aliases in the response document', () => {
  const definition = definitionOf(`
    type X @spec(path: "value-types.x") { v: Int }
    type Y @spec(path: "value-types.y") { v: String }
    type MPayload { n: Int errors: [E!]! }
    union E = A | B | C | D
    type A implements Error { message: String! detail: String! inner: X! other: Int }
    type B implements Error { message: String! detail: Int! inner: Y! other: Int }
    type C implements Error { message: String! detail: String other: Int }
    type D implements Error { message: String! again: A! }
    type Query { ping: Int ${R} }
    type Mutation { m: MPayload! ${W} }`);
  const description = describeService(definition);
  const op = operation(description, 'm');

  /** Each inline fragment's response key for each field, in the generated document. */
  function selections(document: DocumentNode) {
    const byType = new Map<string, Map<string, string>>();
    const names = new Map<string, string>();
    const walk = (set: SelectionSetNode, type?: string) => {
      for (const selection of set.selections) {
        if (selection.kind === Kind.INLINE_FRAGMENT) {
          const on = selection.typeCondition!.name.value;
          if (!byType.has(on)) byType.set(on, new Map());
          walk(selection.selectionSet, on);
        } else if (selection.kind === Kind.FIELD) {
          const key = selection.alias?.value ?? selection.name.value;
          if (type) {
            const known = byType.get(type)!;
            assert.ok(!known.has(selection.name.value) || known.get(selection.name.value) === key, `${type}.${selection.name.value} has one key`);
            known.set(selection.name.value, key);
            names.set(`${type}.${key}`, selection.name.value);
          }
          if (selection.selectionSet) walk(selection.selectionSet, type);
        }
      }
    };
    const definition = document.definitions[0];
    assert.equal(definition?.kind, Kind.OPERATION_DEFINITION);
    if (definition?.kind === Kind.OPERATION_DEFINITION) walk(definition.selectionSet);
    return { byType, names };
  }

  it('gives two same-named error fields GraphQL can not merge, differing in type, nullability or in a nested field, different response keys', () => {
    assert.deepEqual(validate(description.schema, parse(op.responseDocument)), []);
    const { byType } = selections(parse(op.responseDocument));
    const keys = (type: string, field: string) => byType.get(type)!.get(field);
    const detail = ['A', 'B', 'C'].map((t) => keys(t, 'detail'));
    assert.equal(new Set(detail).size, 3, `detail: ${detail.join(', ')}`);
    assert.notEqual(keys('A', 'inner'), keys('B', 'inner'));
    for (const type of ['A', 'B', 'C']) assert.equal(keys(type, 'other'), 'other', 'fields that merge keep their name');
    for (const type of ['A', 'B', 'C', 'D']) assert.equal(keys(type, 'message'), 'message');
  });

  it('gives the alias the same wherever the document selects that type’s field', () => {
    const { byType } = selections(parse(op.responseDocument));
    // selections() already fails when one type's field has two keys; D holds an A.
    assert.ok(byType.has('D'));
    assert.equal(print(parse(op.responseDocument)).split('detail').length > 3, true);
  });

  it('keeps the field’s own name in responseShape', () => {
    const errors = (op.responseShape as unknown as { fields: { name: string; shape: ResponseShape }[] }).fields.find((f) => f.name === 'errors')!.shape;
    assert.equal(errors.kind, 'errors');
    if (errors.kind !== 'errors') return;
    const members = Object.fromEntries(errors.members.map((m) => [m.type, m.fields.map((f) => f.name)]));
    assert.deepEqual(members, {
      A: ['message', 'detail', 'inner', 'other'],
      B: ['message', 'detail', 'inner', 'other'],
      C: ['message', 'detail', 'other'],
      D: ['message', 'again'],
    });
  });

  it('shows in the response to the document, and nowhere else', async () => {
    const handlerResult = { n: 1, errors: [{ __typename: 'B', message: 'no', detail: 5, inner: { v: 'x' }, other: 7 }, { __typename: 'A', message: 'also', detail: 'd', inner: { v: 3 }, other: null }] };
    const { sql } = fakeSql();
    const runner = await createCommandRunner({ ...definition, name: 'svc', sql, handlers: { ping: () => 1, m: () => handlerResult } });
    const result = await runner.execute({
      document: op.responseDocument,
      caller: { userId: newWireId(), tenantId: newWireId(), roles: ['MEMBER'], scopes: ['svc:write'] },
    });
    assert.equal(result.outcome, 'declaredError', JSON.stringify(result));
    if (result.outcome !== 'declaredError') return;
    assert.deepEqual(result.errors, [
      { __typename: 'B', message: 'no', detail: 5, inner: { v: 'x' }, other: 7 },
      { __typename: 'A', message: 'also', detail: 'd', inner: { v: 3 }, other: null },
    ]);
    const { byType } = selections(parse(op.responseDocument));
    const data = result.response.data!['m'] as { errors: Record<string, unknown>[] };
    assert.equal(data.errors[0]![byType.get('B')!.get('detail')!], 5);
    assert.equal(data.errors[1]![byType.get('A')!.get('detail')!], 'd');
    assert.equal(data.errors[0]!['__typename'], 'B');
  });
});

describe('what happens to a service that is running', () => {
  const schema = `type Query { ping: Int ${R} } type Mutation { add(n: Int!): Int ${W} }`;

  it('does not change when the definition object is changed afterwards', async () => {
    const definition = { ...definitionOf(schema), name: 'svc' } as unknown as { name: string; schema: string; entitySpecs: string[] };
    const { sql } = fakeSql();
    const runner = await createCommandRunner({ ...definition, sql, handlers: { ping: () => 1, add: ({ args }) => args['n'] } });
    const before = JSON.stringify([runner.service.name, runner.service.scopes, runner.service.operations]);
    definition.name = 'other';
    definition.schema = 'type Query { other: Int }';
    definition.entitySpecs.push('entity: late');
    assert.equal(JSON.stringify([runner.service.name, runner.service.scopes, runner.service.operations]), before);
    const caller = { userId: newWireId(), tenantId: newWireId(), roles: ['MEMBER'], scopes: ['svc:read', 'svc:write'] };
    const ping = await runner.execute({ document: '{ ping }', caller });
    assert.deepEqual(ping.outcome === 'ok' && ping.result, 1);
    const add = await runner.execute({ document: 'mutation { add(n: 4) }', caller });
    assert.equal(add.outcome === 'ok' && add.result, 4);
  });

  it('does not change when the described schema is changed afterwards', async () => {
    const { sql } = fakeSql();
    const runner = await createCommandRunner({ ...definitionOf(schema), name: 'svc', sql, handlers: { ping: () => 1, add: ({ args }) => args['n'] } });
    const fields = runner.service.schema.getQueryType()!.getFields();
    fields['ping']!.resolve = () => 99;
    (fields['ping']!.args as unknown[]).push({ name: 'x' });
    delete (fields as Record<string, unknown>)['ping'];
    delete (runner.service.schema.getMutationType()!.getFields() as Record<string, unknown>)['add'];
    const caller = { userId: newWireId(), tenantId: newWireId(), roles: ['MEMBER'], scopes: ['svc:read', 'svc:write'] };
    const ping = await runner.execute({ document: '{ ping }', caller });
    assert.equal(ping.outcome === 'ok' && ping.result, 1);
    const add = await runner.execute({ document: 'mutation { add(n: 5) }', caller });
    assert.equal(add.outcome === 'ok' && add.result, 5);
  });

  it('does not change what describeService gives for the same definition', () => {
    const definition = definitionOf(schema);
    const first = describeService(definition);
    delete (first.schema.getQueryType()!.getFields() as Record<string, unknown>)['ping'];
    const second = describeService(definition);
    assert.ok(second.schema.getQueryType()!.getFields()['ping']);
  });
});
