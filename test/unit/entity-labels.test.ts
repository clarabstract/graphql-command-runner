// The checks of labels and of what the schema's @spec refers to, and the entities,
// types and references describeService gives out.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { describeService, ServiceDefinitionError, type ServiceDefinition } from '../../src/index.ts';
import { definitionOf, entitySpec, fixtureDefinition, returningLabels } from '../support/definitions.ts';

const R = '@allow(roles: [MEMBER])';
const W = '@effect(kind: WRITE) @allow(roles: [MEMBER])';
const PING = `type Query { ping: Int ${R} }`;

function problemsOf(definition: ServiceDefinition): string[] {
  try {
    describeService(definition);
    return [];
  } catch (error) {
    assert.ok(error instanceof ServiceDefinitionError, String(error));
    return error.problems.map((p) => `${p.check} ${p.object}`).sort();
  }
}
const refused = (definition: ServiceDefinition, ...expected: string[]) => assert.deepEqual(problemsOf(definition), expected.sort());
const accepted = (definition: ServiceDefinition) => {
  refused(definition);
  return describeService(definition);
};

const service = (schema: string, ...entitySpecs: string[]): ServiceDefinition => ({ ...definitionOf(schema), entitySpecs });
/** The spec of an entity with this label line, `code`, `name`, and more properties. */
const labelled = (entity: string, label: string, properties = '') => `entity: ${entity}\ndescription: One ${entity}.\n${label}\nproperties:\n  code:\n    type: short-text\n  name:\n    type: short-text\n${properties}`;
const ROOM = `type Room @spec(path: "entities.room") { id: ID! code: String name: String }`;
const ROOMS = `${ROOM} type Query { room: Room ${R} }`;

describe('entity_label_missing', () => {
  it('refuses a spec with no label, a null one or one of only white space', () => {
    for (const label of ['', 'label:', 'label: ~', 'label: ""', 'label: "  \\n\\t"']) refused(service(ROOMS, labelled('room', label)), 'entity_label_missing entities.room');
  });

  it('is found even when the schema is invalid', () => {
    refused(service('type Query {', labelled('room', '')), 'entity_label_missing entities.room', 'schema_invalid schema');
  });
});

describe('entity_label_invalid', () => {
  it('refuses a label that is not text, has no property, or has a brace of its own', () => {
    for (const label of [
      '5',
      'true',
      '[a]',
      '{properties.code}',
      'Room',
      '"{properties.code"',
      '"properties.code}"',
      '"{{properties.code}}"',
      '"{properties.code} {"',
      '"{}"',
      '"{code}"',
      '"{properties.ghost}"',
      '"{ properties.code }"',
      '"{properties.code.more}"',
      '"{entities.room.properties.code}"',
      '"{properties.code} \\x7b"',
    ]) {
      refused(service(ROOMS, labelled('room', `label: ${label}`)), 'entity_label_invalid entities.room.label');
    }
  });

  const link = (to: string) => `  to:\n    type: entities.${to}\n`;
  const TO = 'label: "{properties.to}"';
  it('refuses each label that leads back to itself, and not one that only leads to such a label', () => {
    refused(service(PING, labelled('a', TO, link('a'))), 'entity_label_invalid entities.a.label');
    refused(
      returningLabels(service(PING, labelled('a', TO, link('b')), labelled('b', TO, link('c')), labelled('c', TO, link('b')))),
      'entity_label_invalid entities.b.label',
      'entity_label_invalid entities.c.label',
    );
  });

  it('does not follow a link to an entity whose spec or label is missing or invalid', () => {
    refused(returningLabels(service(PING, labelled('a', TO, link('b')), labelled('b', 'label: "{properties.to} {"', link('a')))), 'entity_label_invalid entities.b.label');
    refused(returningLabels(service(PING, labelled('a', TO, link('b')), labelled('b', '', link('a')))), 'entity_label_missing entities.b');
    refused(returningLabels(service(PING, labelled('a', TO, link('gone')))), 'entity_spec_missing entities.gone');
  });

  it('follows a long chain of links', () => {
    const chain = Array.from({ length: 3000 }, (_, i) => labelled(`e${i}`, TO, link(`e${i + 1}`)));
    refused(service('type Query {', ...chain, labelled('e3000', TO, link('e2999'))), 'entity_label_invalid entities.e2999.label', 'entity_label_invalid entities.e3000.label', 'schema_invalid schema');
  });

  it('takes links that meet again without going round', () => {
    const two = '  left:\n    type: entities.b\n  right:\n    type: entities.c\n';
    accepted(
      service(
        `type A @spec(path: "entities.a") { id: ID! left: B right: C } type B @spec(path: "entities.b") { id: ID! to: D } type C @spec(path: "entities.c") { id: ID! to: D }
         type D @spec(path: "entities.d") { id: ID! code: String } type Query { a: A ${R} b: B ${R} c: C ${R} d: D ${R} }`,
        labelled('a', 'label: "{properties.left}{properties.right}"', two),
        labelled('b', TO, link('d')),
        labelled('c', TO, link('d')),
        labelled('d', 'label: "{properties.code}"'),
      ),
    );
  });
});

describe('the format of a value in a label', () => {
  const VISIT = `type Visit @spec(path: "entities.visit") { id: ID! code: String joinedAt: DateTime day: String size: Int price: Float seen: Boolean room: ID }`;
  const properties = [
    '  joined-at:\n    type: date-time\n',
    '  day:\n    type: date\n',
    '  size:\n    type: whole-number\n',
    '  price:\n    type: decimal\n',
    '  seen:\n    type: yes-no\n',
    '  kind:\n    type: scalars.kind\n',
    '  room:\n    type: entities.room\n',
  ].join('');
  const visit = (label: string) =>
    service(`${VISIT} ${ROOM} type Query { visit: Visit ${R} room: Room ${R} }`, labelled('visit', `label: ${JSON.stringify(label)}`, properties), labelled('room', 'label: "{properties.code}"'));
  const partsOf = (label: string) => accepted(visit(label)).entities.find((e) => e.name === 'visit')!.label.parts;

  it('is given out with the property, and is not there without one', () => {
    assert.deepEqual(partsOf('{properties.code} (joined {properties.joined-at, date, ::yMMM}) {properties.joined-at}'), [
      { kind: 'property', property: 'code', link: null },
      { kind: 'text', text: ' (joined ' },
      { kind: 'property', property: 'joined-at', link: null, format: { type: 'date', style: '::yMMM' } },
      { kind: 'text', text: ') ' },
      { kind: 'property', property: 'joined-at', link: null },
    ]);
  });

  it('is taken in every style that goes with the type, however it is spaced', () => {
    const given = {
      'joined-at, date, short': ['date', 'short'],
      'joined-at,date,full': ['date', 'full'],
      'joined-at,\n  time ,  medium ': ['time', 'medium'],
      'joined-at, time, ::jmm': ['time', '::jmm'],
      'joined-at, date, ::yMMMdjmmz': ['date', '::yMMMdjmmz'],
      'day, date, :: EEEEdMMMM': ['date', '::EEEEdMMMM'],
      'size, number, integer': ['number', 'integer'],
      'price, number, percent': ['number', 'percent'],
      'price, number, ::.00': ['number', '::.00'],
      'price, number, ::currency/CAD  .00': ['number', '::currency/CAD .00'],
      'price, number, ::compact-short': ['number', '::compact-short'],
      'size, number, ::group-off': ['number', '::group-off'],
    };
    for (const [written, [type, style]] of Object.entries(given)) {
      const [part] = partsOf(`{properties.${written}}`);
      assert.deepEqual(part?.kind === 'property' && part.format, { type, style }, written);
    }
  });

  it('is refused when it cannot be read or does not go with the type', () => {
    for (const written of [
      'joined-at,', 'joined-at, date', 'joined-at, date,', 'joined-at, date, ::', 'joined-at, date, tiny', 'joined-at, date, constructor', 'joined-at, day, short', 'joined-at, constructor, short',
      'joined-at, date, ::foo', 'joined-at, date, ::yMMMx', 'joined-at, date, ::MMMMMMM', 'joined-at, date, ::ddd', 'joined-at, date, ::yMy', 'joined-at, time, ::jhmm', 'joined-at, time, ::z', 'joined-at, date, ::yw', 'joined-at, date, ::y-M', "joined-at, date, ::y'x'", 'joined-at, date, ::G', 'joined-at, date, short, long',
      'joined-at, date, yMMM', 'joined-at, number, ::.00', 'joined-at , date, short',
      'day, time, short', 'day, date, ::yMMMdjmm', 'day, date, ::yz',
      'size, date, short', 'price, number', 'price, number, short', 'price, number, ::foo', 'price, number, ::.00 foo', 'price, number, ::currency/X', 'price, number, ::unit/zzz', 'price, number, ::scale/abc', 'price, number, ::scale/100 .00', 'price, number, ::integer-width/+000',
      'code, date, short', 'code, number, integer', 'seen, number, integer', 'kind, date, short', 'room, date, short',
    ]) {
      assert.deepEqual(problemsOf(visit(`{properties.${written}}`)), ['entity_label_invalid entities.visit.label'], written);
    }
  });

  it('changes nothing about how strict the label is', () => {
    const spec = labelled('visit', 'label: "{properties.joined-at, date, ::yMMM}"', '  joined-at:\n    type: date-time\n    sensitivity: personal\n    untrusted: true\n');
    const { label } = accepted(service(`type Visit @spec(path: "entities.visit") { id: ID! joinedAt: DateTime } type Query { visit: Visit ${R} }`, spec)).entities[0]!;
    assert.equal(label.sensitivity, 'personal');
    assert.equal(label.untrusted, true);
  });
});

describe('entity_label_not_returned', () => {
  const BOTH = labelled('room', 'label: "{properties.code} {properties.name}"');
  const not = 'entity_label_not_returned entities.room.label';

  it('refuses a label no one returned type has every property of', () => {
    refused(service(PING, BOTH), not);
    refused(service(`${PING} ${ROOM}`, BOTH), not);
    refused(service(`type Code @spec(path: "entities.room") { id: ID! code: String } type Name @spec(path: "entities.room") { id: ID! name: String } type Query { a: Code ${R} b: Name ${R} }`, BOTH), not);
  });

  it('needs id: ID! on it', () => {
    for (const id of ['', 'id: ID', 'id: String!']) refused(service(`type Room @spec(path: "entities.room") { ${id} code: String name: String } type Query { room: Room ${R} }`, BOTH), not);
  });

  it('does not count a type that is only linked to, but does when another result holds it in full', () => {
    const booking = `type Booking @spec(path: "entities.booking") { id: ID! code: String room: Room }`;
    const spec = labelled('booking', 'label: "{properties.code}"', '  room:\n    type: entities.room\n');
    refused(service(`${ROOM} ${booking} type Query { booking: Booking ${R} }`, BOTH, spec), not);
    accepted(service(`${ROOM} ${booking} type Query { booking: Booking ${R} room: Room ${R} }`, BOTH, spec));
  });

  it('counts a type in a list, a page, a payload, a value type and a declared error', () => {
    for (const rest of [
      `type Query { rooms: [Room!]! ${R} }`,
      `type RoomPage { items: [Room!]! } type Query { rooms: RoomPage! ${R} }`,
      `${PING} type AddPayload { room: Room } type Mutation { add: AddPayload! ${W} }`,
      `type Pair @spec(path: "value-types.pair") { first: Room } type Query { pair: Pair ${R} }`,
      `${PING} type AddPayload { n: Int errors: [E!]! } union E = Taken type Taken implements Error { message: String! room: Room! } type Mutation { add: AddPayload! ${W} }`,
    ]) {
      accepted(service(`${ROOM} ${rest}`, BOTH));
    }
  });

  it('counts a field by its path, not by its name when it has one', () => {
    const type = (fields: string) => service(`type Room @spec(path: "entities.room") { id: ID! ${fields} } type Query { room: Room ${R} }`, `${BOTH}definitions:\n  shown:\n    kind: condition\n`);
    accepted(type('label: String @spec(path: "entities.room.properties.code") name: String'));
    refused(type('code: String @spec(path: "entities.room.definitions.shown") name: String'), not);
  });

  it('is not reported while some result can not be looked at, but is beside other problems', () => {
    refused(service(`${PING} type Plain { x: Int }`, BOTH), 'object_type_without_spec Plain');
    refused(service(`type Query { a: [Int] ${R} }`, BOTH), 'response_shape_unsupported a');
    refused(service(`type Box @spec(path: "value-types.box") { f(x: Int): Int g: Int } type Query { a: Box ${R} }`, BOTH), 'field_takes_arguments a.f');
    refused(service(`${PING} type Box @spec(path: "value-types.box") { q: Query }`, BOTH), 'root_type_returned Box.q');
    refused(service(`type Query { ping: Int }`, BOTH), 'no_roles_allowed ping', not);
  });

  it('is right for a result too large for a document', () => {
    const wide = Array.from({ length: 10_001 }, (_, i) => `f${i}: Int`).join(' ');
    const schema = (room: string) => `${ROOM} type Wide @spec(path: "value-types.wide") { ${wide} ${room} } type Query { wide: Wide ${R} }`;
    refused(service(schema('room: Room'), BOTH), 'response_document_too_large wide');
    refused(service(schema(''), BOTH), 'response_document_too_large wide', not);
  });
});

describe('entity_spec_invalid, for what is given out', () => {
  const lifecycle = (over: { readonly [part: string]: string | undefined } = {}) => {
    const { starts, states, from, to, more, final } = {
      starts: 'starts: states.open',
      states: 'states:\n      open: it is open\n      shut: it is shut',
      from: 'from: states.open',
      to: 'to: states.shut',
      more: '',
      final: 'final: [states.shut]',
      ...over,
    };
    return `lifecycles:\n  status:\n    ${starts}\n    ${states}\n    transitions:\n      close:\n        ${from}\n        ${to}\n        ${more}\n    ${final}\n`;
  };
  const STATUS = '  status:\n    type: lifecycles.status\n';
  const thing = (properties: string, rest = '') => returningLabels(service(PING, labelled('thing', 'label: "{properties.code}"', properties) + rest));
  /** Refused for this alone, for however many reasons. */
  const invalid = (definition: ServiceDefinition) => assert.deepEqual([...new Set(problemsOf(definition))], ['entity_spec_invalid entities.thing']);

  it('refuses a missing description or properties, and leaves the label checks out of it', () => {
    for (const text of ['entity: thing\nproperties:\n  p:\n    type: date\n', 'entity: thing\ndescription: " "\nproperties: {}\n', 'entity: thing\ndescription: A thing.\n', 'entity: thing\ndescription: A thing.\nproperties:\n']) {
      invalid(service(PING, text));
    }
  });

  it('refuses a type the format does not have', () => {
    for (const type of ['', 'type:', 'type: text', 'type: [date]', 'type: lifecycles.ghost', 'type: entities', 'type: entities.', 'type: entities.a.b', 'type: pkg:entities.a', 'type: pkg:lifecycles.a', 'type: scalars.Bad', 'type: room', 'type: one-of', 'type: one-of\n    values: []', 'type: one-of\n    values: a', 'type: one-of\n    values: [Bad]', 'type: one-of\n    values: [[a]]']) {
      invalid(thing(`  x:\n    meaning: an x\n    ${type}\n`));
    }
  });

  it('refuses a key, meaning or untrusted the format does not have', () => {
    invalid(thing('  Bad_Key:\n    type: date\n'));
    invalid(thing('  x:\n    type: date\n    meaning:\n'));
    invalid(thing('  x:\n    type: date\n    untrusted: "yes"\n'));
    invalid(thing('  x:\n'));
  });

  it('refuses a lifecycle that is not whole', () => {
    accepted(thing(STATUS, lifecycle()));
    for (const over of [
      { starts: '' },
      { starts: 'starts: open' },
      { starts: 'starts: states.ghost' },
      { starts: 'starts: [states.open]' },
      { states: 'states: [open, shut]' },
      { states: 'states:\n      open:\n      shut: it is shut' },
      { states: 'states:\n      open: it is open\n      shut: it is shut\n      Bad: no' },
      { from: '' },
      { from: 'from: []' },
      { from: 'from: [states.open, states.ghost]' },
      { to: '' },
      { to: 'to: states.ghost' },
      { to: 'to: [states.shut]' },
      { more: 'after:' },
      { final: 'final: states.shut' },
      { final: 'final: [shut]' },
    ]) {
      invalid(thing(STATUS, lifecycle(over)));
    }
    invalid(thing('', 'lifecycles: [a]\n'));
    invalid(thing(STATUS, 'lifecycles:\n  status:\n    starts: states.a\n    states:\n      a: it is a\n'));
  });

  it('refuses a lifecycle held by no property or by two', () => {
    invalid(thing('', lifecycle()));
    invalid(thing(`${STATUS}  other:\n    type: lifecycles.status\n`, lifecycle()));
  });

  it('does not check rules between two items, or what is not given out', () => {
    accepted(thing('  x:\n    type: date\n    values: [a]\n    required: maybe\n', 'rules: nonsense\ndefinitions: 5\nidentity: 7\n'));
    accepted(thing(STATUS, lifecycle({ final: 'final: [states.open, states.shut]' })));
  });
});

describe('entity_spec_missing, for a link', () => {
  it('names an entity linked to with no spec, once', () => {
    const to = '  a:\n    type: entities.gone\n';
    const definition = returningLabels(service(`${PING} scalar X @spec(path: "entities.gone.properties.p")`, labelled('one', 'label: "{properties.code}"', to), labelled('two', 'label: "{properties.code}"', to)));
    refused(definition, 'entity_spec_missing entities.gone');
  });
});

describe('entity_reference_unknown', () => {
  const item = `${labelled('item', 'label: "{properties.code}"', '  kind:\n    type: one-of\n    values: [big-one, small]\n  status:\n    type: lifecycles.status\n')}lifecycles:
  status:
    starts: states.new
    states:
      new: it is new
      in-use: it is used
    transitions:
      use:
        from: states.new
        to: states.in-use
rules:
  r:
    rule: Something.
`;
  const ITEM = `type Item @spec(path: "entities.item") { id: ID! code: String }`;
  const op = (spec: string, args = '') => service(`${ITEM} type Query { item: Item ${R} } type Mutation { act${args}: Int ${W} ${spec} }`, item);
  const unknown = (...objects: string[]) => objects.map((object) => `entity_reference_unknown ${object}`);

  it('refuses a reference of an operation to what is not there, or is of another kind', () => {
    for (const spec of [
      'creates: ["entities.item.properties.code"]',
      'creates: ["item"]',
      'creates: ["other:entities.item"]',
      'removes: ["entities.item.rules.r"]',
      'performs: ["entities.item.lifecycles.status.transitions.ghost"]',
      'performs: ["entities.item.lifecycles.status.states.new"]',
      'performs: ["entities.item"]',
      'changes: ["entities.item.properties.ghost"]',
      'changes: ["entities.item.lifecycles.status"]',
      'changes: ["entities.item.properties.code.more"]',
      'changes: "entities.item.properties.ghost"',
    ]) {
      refused(op(`@spec(${spec})`), ...unknown('act'));
    }
  });

  it('refuses an unknown path on an argument, a type, a field, a scalar and an input', () => {
    refused(op('', '(x: Int @spec(path: "entities.item.properties.ghost"))'), ...unknown('act.x'));
    refused(
      service(
        `${ITEM} type Query { item: Item ${R} }
         scalar S @spec(path: "entities.item.lifecycles.ghost")
         input In @spec(path: "entities.item.properties.ghost") { a: Int @spec(path: "entities.item.lifecycles.status.states.ghost") }
         type Bad implements Error @spec(path: "entities.item.lifecycles.status.transitions.ghost") { message: String! }
         type V @spec(path: "value-types.v") { a: Int @spec(path: "entities.item.properties.ghost") }`,
        item,
      ),
      ...unknown('S', 'In', 'In.a', 'Bad', 'V.a'),
    );
  });

  it('refuses each value of an enum its property or lifecycle does not have, but not one the enum lacks', () => {
    const kind = (path: string, values: string) => service(`${ITEM} type Query { item: Item ${R} } enum Kind @spec(path: "${path}") { ${values} }`, item);
    accepted(kind('entities.item.properties.kind', 'BIG_ONE'));
    accepted(kind('entities.item.lifecycles.status', 'NEW IN_USE'));
    refused(kind('entities.item.properties.kind', 'BIG_ONE BIGONE small'), ...unknown('Kind.BIGONE', 'Kind.small'));
    refused(kind('entities.item.lifecycles.status', 'NEW BIG_ONE'), ...unknown('Kind.BIG_ONE'));
    refused(kind('entities.item.properties.code', 'A'), ...unknown('Kind.A'));
    refused(kind('entities.item.properties.ghost', 'A'), ...unknown('Kind'));
  });

  it('leaves alone a rule, an identity, a definition, a scalar and what another package has', () => {
    accepted(op('@spec(enforces: ["entities.item.rules.ghost", "entities.item.identity"], applies: ["entities.item.definitions.ghost"])', '(x: Int @spec(path: "scalars.ghost") y: Int @spec(path: "pkg:entities.item.properties.ghost") z: Int @spec(path: "entities.item.rules.ghost"))'));
  });

  it('checks a path that goes on past an item only as far as that item', () => {
    accepted(op('', '(x: Int @spec(path: "entities.item.properties.code.limits") y: Int @spec(path: "entities.item.lifecycles.status.final") z: Int @spec(path: "entities.item.lifecycles.status.transitions.use.from"))'));
    refused(op('', '(x: Int @spec(path: "entities.item.properties.ghost.limits") y: Int @spec(path: "entities.item.lifecycles.status.states.ghost.more"))'), ...unknown('act.x', 'act.y'));
  });

  it('is not reported for an entity with no valid spec, nor for a field entity_field_without_property names', () => {
    refused(op('@spec(creates: ["entities.gone"], changes: ["entities.gone.properties.x"])'), 'entity_spec_missing entities.gone');
    const twice = service(`${ITEM} type Query { item: Item ${R} } type Mutation { act: Int ${W} @spec(changes: ["entities.item.properties.ghost"]) }`, item, item);
    refused(twice, 'entity_spec_invalid entities.item');
    refused(service(`type Item @spec(path: "entities.item") { id: ID! code: String x: Int @spec(path: "entities.item.properties.ghost") } type Query { item: Item ${R} }`, item), 'entity_field_without_property Item.x');
  });
});

describe('what describeService gives of the entities', () => {
  const rooms = describeService(fixtureDefinition('room-booking'));
  const entity = (name: string) => rooms.entities.find((e) => e.name === name)!;

  it('is each entity in the order given, with its label in parts', () => {
    assert.deepEqual(rooms.entities.map((e) => e.name), ['booking', 'room']);
    assert.deepEqual(entity('booking').label, {
      parts: [
        { kind: 'text', text: 'Room ' },
        { kind: 'property', property: 'room', link: 'room' },
        { kind: 'text', text: ' at ' },
        { kind: 'property', property: 'start', link: null },
      ],
      sensitivity: 'none',
      untrusted: false,
    });
    assert.deepEqual(entity('room').label.parts, [
      { kind: 'property', property: 'code', link: null },
      { kind: 'text', text: ' ' },
      { kind: 'property', property: 'name', link: null },
    ]);
  });

  it('is each property’s type, meaning, sensitivity and trust', () => {
    assert.deepEqual(entity('room').properties.map((p) => p.type), [
      { kind: 'scalar', type: 'scalars.room-code' },
      { kind: 'built-in', type: 'short-text' },
      { kind: 'one-of', values: ['meeting', 'focus', 'boardroom'] },
      { kind: 'built-in', type: 'whole-number' },
      { kind: 'scalar', type: 'contact-formats:scalars.email' },
    ]);
    assert.deepEqual(entity('booking').properties.at(0), { name: 'room', meaning: null, type: { kind: 'link', entity: 'room' }, sensitivity: 'none', untrusted: false });
    assert.deepEqual(entity('booking').properties.at(3), { name: 'holder', meaning: 'the caller who made the booking', type: { kind: 'built-in', type: 'short-text' }, sensitivity: 'none', untrusted: false });
    assert.deepEqual(entity('booking').properties.at(4)!.type, { kind: 'lifecycle', lifecycle: 'status' });
  });

  it('is each lifecycle with its states and transitions', () => {
    assert.deepEqual(entity('room').lifecycles, []);
    assert.deepEqual(entity('booking').lifecycles, [
      {
        name: 'status',
        starts: 'held',
        states: [
          { name: 'held', meaning: 'made, not yet confirmed; the slot is taken', final: false },
          { name: 'confirmed', meaning: 'the holder has confirmed they will use the room', final: false },
          { name: 'cancelled', meaning: 'given up before it started; the slot is free', final: true },
        ],
        transitions: [
          { name: 'confirm', from: ['held'], to: 'confirmed', after: null },
          { name: 'cancel', from: ['held', 'confirmed'], to: 'cancelled', after: null },
        ],
      },
    ]);
  });

  it('keeps the spec’s order and spelling where a key looks like a number or true', () => {
    const text = (keys: string[]) => `entity: x\ndescription: An x.\nlabel: "{properties.007}"\nproperties:\n${keys.map((key) => `  ${key}:\n    type: date\n`).join('')}`;
    assert.deepEqual(accepted(returningLabels(service(PING, text(['b', '2', '1', '007', 'true'])))).entities[0]!.properties.map((p) => p.name), ['b', '2', '1', '007', 'true']);
    refused(service(PING, text(['007', '"007"'])), 'entity_spec_invalid entitySpecs[0]');
  });

  it('is a transition’s after, a property’s distrust, and personal over confidential in one label', () => {
    const text = `entity: x
description: An x.
label: "{properties.a} {properties.b}"
properties:
  a:
    type: date
    sensitivity: personal
  b:
    type: date
    sensitivity: confidential
    untrusted: true
  state:
    type: lifecycles.state
lifecycles:
  state:
    starts: states.on
    states:
      on: it is on
      off: it is off
    transitions:
      lapse:
        from: states.on
        to: states.off
        after: 15 minutes
`;
    const type = 'type X @spec(path: "entities.x") { id: ID! a: Date b: Date }';
    const [x] = accepted(service(`${type} type Query { x: X ${R} }`, text)).entities;
    assert.deepEqual([x!.label.sensitivity, x!.label.untrusted], ['personal', true]);
    assert.equal(x!.properties[1]!.untrusted, true);
    assert.equal(x!.lifecycles[0]!.transitions[0]!.after, '15 minutes');
  });

  it('counts what extensions add, and gives an idempotent mutation no idempotencyKey', () => {
    const described = accepted(
      service(
        `type Room { id: ID! code: String } extend type Room @spec(path: "entities.room") { name: String } type Query { room: Room ${R} }
         input In @spec(path: "entities.room") { a: Int }
         type Mutation { touch(id: ID!): Int @effect(kind: WRITE, idempotent: true) @allow(roles: [MEMBER]) }`,
        labelled('room', 'label: "{properties.name}"'),
      ),
    );
    const type = (name: string) => described.types.find((t) => t.name === name)!;
    assert.deepEqual(type('Room').members[2], { name: 'name', refersTo: { kind: 'property', entity: 'room', property: 'name' }, takesIdOf: null });
    assert.deepEqual(type('In').refersTo, { kind: 'entity', entity: 'room' });
    assert.deepEqual(described.operations.find((op) => op.name === 'touch')!.arguments, [{ name: 'id', refersTo: null, takesIdOf: null }]);
  });

  it('gives a label the strictest level and any distrust of its links’ labels, followed through', () => {
    const to = (entity: string) => `  to:\n    type: entities.${entity}\n`;
    const link = 'label: "{properties.to}"';
    const described = accepted(
      returningLabels(
        service(
          PING,
          labelled('a', link, to('b')),
          labelled('b', link, `${to('c')}  unused:\n    type: date\n    sensitivity: personal\n`),
          'entity: c\ndescription: A c.\nlabel: "{properties.p}"\nproperties:\n  p:\n    type: short-text\n    sensitivity: confidential\n    untrusted: true\n',
          entitySpec('d', { p: 'personal' }),
        ),
      ),
    );
    assert.deepEqual(described.entities.map(({ name, label }) => [name, label.sensitivity, label.untrusted]), [
      ['a', 'confidential', true],
      ['b', 'confidential', true],
      ['c', 'confidential', true],
      ['d', 'personal', false],
    ]);
  });

  it('keeps a label’s white space, and puts no empty text between two properties', () => {
    const { parts } = accepted(service(ROOMS, labelled('room', 'label: "  {properties.code}{properties.name}\\n"'))).entities[0]!.label;
    assert.deepEqual(parts, [
      { kind: 'text', text: '  ' },
      { kind: 'property', property: 'code', link: null },
      { kind: 'property', property: 'name', link: null },
      { kind: 'text', text: '\n' },
    ]);
  });

  it('says what each type refers to, in schema order', () => {
    assert.deepEqual(rooms.types.slice(0, 5).map((t) => t.name), ['Role', 'RoomKind', 'BookingStatus', 'Room', 'Booking']);
    assert.ok(!rooms.types.some((t) => ['Query', 'Mutation', 'NotFound', 'Effect', 'RoomCode', 'AddRoomError'].includes(t.name)));
    const type = (name: string) => rooms.types.find((t) => t.name === name)!;
    assert.deepEqual(type('Role'), { name: 'Role', refersTo: null, members: ['STAFF', 'FACILITIES'].map((name) => ({ name, refersTo: null, takesIdOf: null })) });
    assert.deepEqual(type('RoomKind').refersTo, { kind: 'property', entity: 'room', property: 'kind' });
    assert.deepEqual(type('RoomKind').members[1], { name: 'FOCUS', refersTo: { kind: 'value', entity: 'room', property: 'kind', value: 'focus' }, takesIdOf: null });
    assert.deepEqual(type('BookingStatus'), {
      name: 'BookingStatus',
      refersTo: { kind: 'lifecycle', entity: 'booking', lifecycle: 'status' },
      members: ['held', 'confirmed', 'cancelled'].map((state) => ({ name: state.toUpperCase(), refersTo: { kind: 'state', entity: 'booking', lifecycle: 'status', state }, takesIdOf: null })),
    });
    assert.deepEqual(type('Booking'), {
      name: 'Booking',
      refersTo: { kind: 'entity', entity: 'booking' },
      members: [{ name: 'id', refersTo: null, takesIdOf: null }, ...['room', 'start', 'end', 'holder', 'status'].map((name) => ({ name, refersTo: { kind: 'property', entity: 'booking', property: name }, takesIdOf: null }))],
    });
    assert.deepEqual(type('NotHeld').refersTo, { kind: 'transition', entity: 'booking', lifecycle: 'status', transition: 'confirm' });
    assert.equal(type('SlotTaken').refersTo, null);
    assert.ok(type('AddRoomInput').members.every((m) => m.refersTo === null));
  });

  it('says what each operation does, and what an argument refers to only by its own path', () => {
    const operation = (name: string) => rooms.operations.find((op) => op.name === name)!;
    assert.deepEqual(operation('addRoom').creates, ['room']);
    assert.deepEqual(operation('removeRoom').removes, ['room']);
    assert.deepEqual(operation('cancelBooking').performs, [{ kind: 'transition', entity: 'booking', lifecycle: 'status', transition: 'cancel' }]);
    assert.deepEqual(operation('cancelBooking').arguments, [
      { name: 'id', refersTo: null, takesIdOf: 'booking' },
      { name: 'idempotencyKey', refersTo: null, takesIdOf: null },
    ]);
    const described = accepted(
      service(
        `${ROOM} input In { code: String @spec(path: "entities.room.properties.code") name: String }
         type Query { room(id: ID! @spec(path: "entities.room")): Room ${R} }
         type Mutation { rename(name: String @spec(path: "entities.room.properties.name"), rule: Int @spec(path: "entities.room.rules.r"), in: In): Int ${W} @spec(changes: ["entities.room.properties.name", "entities.room.properties.name"]) }`,
        labelled('room', 'label: "{properties.code}"'),
      ),
    );
    const name = { kind: 'property', entity: 'room', property: 'name' };
    assert.deepEqual(described.operations[0]!.arguments, [{ name: 'id', refersTo: { kind: 'entity', entity: 'room' }, takesIdOf: 'room' }]);
    assert.deepEqual(described.operations[1]!.changes, [name]);
    assert.deepEqual(described.operations[1]!.arguments, [{ name: 'name', refersTo: name, takesIdOf: null }, ...['rule', 'in', 'idempotencyKey'].map((n) => ({ name: n, refersTo: null, takesIdOf: null }))]);
    assert.deepEqual(described.types.find((t) => t.name === 'In')!.members, [{ name: 'code', refersTo: { kind: 'property', entity: 'room', property: 'code' }, takesIdOf: null }, { name: 'name', refersTo: null, takesIdOf: null }]);
  });
});
