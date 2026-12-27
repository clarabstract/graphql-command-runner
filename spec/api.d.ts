// https://github.com/clarabstract/spec-component/blob/v0.3/references/library.md

import type { GraphQLSchema } from 'graphql';
import type { Sql, TransactionSql } from 'postgres';

/** A JSON value. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** The surfaces the outcome table covers. */
export type Surface =
  | 'graphql'
  | 'rest'
  | 'jsonrpc'
  | 'connect'
  | 'mcp';

/**
 * Every way a call can end:
 *
 * - `ok`: it ran and returned no declared error.
 * - `notFound`: the first of its declared errors is the
 *   framework's `NotFound`, or it returns one nullable entity and
 *   its handler gave null.
 * - `declaredError`: the first of its declared errors is any other.
 * - `badInput`: the document or an argument was refused, the
 *   response would be over `RESPONSE_LIMITS`, or the token check
 *   couldn't settle on a tenant, such as when the token lists
 *   several and marks no default, and the request names none.
 *   So is a request that names a tenant by a malformed ID, or a tool
 *   call whose argument and header name different tenants.
 * - `unauthenticated`: the request has no valid token. Only a
 *   surface's token check finds this; `execute` never gives it.
 * - `missingScope`: the token lacks the scope the operation needs.
 * - `notAllowed`: the caller holds none of the roles it allows, or
 *   the token check refused the tenant: the token lists none,
 *   doesn't list the one the request names by a well-formed ID, or
 *   marks a default it doesn't list.
 * - `internal`: anything else went wrong.
 *
 * `missingScope` and `notAllowed` are both "not allowed" to a
 * caller. They are two outcomes because MCP answers them
 * differently.
 */
export type Outcome =
  | 'ok'
  | 'notFound'
  | 'declaredError'
  | 'badInput'
  | 'unauthenticated'
  | 'missingScope'
  | 'notAllowed'
  | 'internal';

/**
 * The framework's one table of each outcome's code on each surface:
 * `OUTCOME_CODES[outcome][surface]`. Frozen. What a code is:
 *
 * - `graphql`: an error's `extensions.code`. `notFound` and
 *   `declaredError` have none: the response has `data` alone, with
 *   declared errors in the payload's `errors` by type name.
 * - `rest`: the HTTP status.
 * - `jsonrpc`: a negative number is the JSON-RPC error code. A
 *   positive one is the HTTP status of a request refused whole.
 * - `connect`: the Connect error code.
 * - `mcp`: `'isError'` is a tool result with `isError: true`,
 *   which answers a tool call. A number is the HTTP status of a
 *   request refused with a challenge. When the token check refuses
 *   any other request, or refuses one before its body is read,
 *   `badInput` and `notAllowed` get their `rest` status instead,
 *   with no challenge.
 *   One case isn't refused there: the request names no tenant, and
 *   the token lists at least one but marks no default, so the token
 *   check can't choose. That is so when the token lists several, and
 *   also when only one is left because a tenant listed twice was
 *   dropped. Only a tool call is refused for that. Any other such
 *   request has no `Caller` and can't run an operation, and no
 *   surface picks a tenant for it. A token that lists no tenant, or
 *   has none left after such a drop, or marks a default it doesn't
 *   list, is refused on every request.
 *
 * `null` means the outcome has no code on that surface.
 *
 * @spec(partly: "framework-runtime:requirements.errors.codes-per-surface")
 * Sending the code, with a declared error's type name and fields in
 * the body, is each surface's. So is refusing a request it can't
 * take by its method or media type.
 * @spec(partly: "framework-runtime:requirements.auth.scope-by-effect")
 * The MCP challenge itself is the MCP surface's.
 */
export declare const OUTCOME_CODES: {
  readonly [O in Outcome]: {
    readonly [S in Surface]: string | number | null;
  };
} & {
  readonly ok: {
    readonly graphql: null;
    readonly rest: 200;
    readonly jsonrpc: null;
    readonly connect: null;
    readonly mcp: null;
  };
  readonly notFound: {
    readonly graphql: null;
    readonly rest: 404;
    readonly jsonrpc: -32004;
    readonly connect: 'not_found';
    readonly mcp: 'isError';
  };
  readonly declaredError: {
    readonly graphql: null;
    readonly rest: 409;
    readonly jsonrpc: -32009;
    readonly connect: 'failed_precondition';
    readonly mcp: 'isError';
  };
  readonly badInput: {
    readonly graphql: 'BAD_USER_INPUT';
    readonly rest: 400;
    readonly jsonrpc: -32602;
    readonly connect: 'invalid_argument';
    readonly mcp: 'isError';
  };
  readonly unauthenticated: {
    readonly graphql: 'UNAUTHENTICATED';
    readonly rest: 401;
    readonly jsonrpc: 401;
    readonly connect: 'unauthenticated';
    readonly mcp: 401;
  };
  readonly missingScope: {
    readonly graphql: 'FORBIDDEN';
    readonly rest: 403;
    readonly jsonrpc: -32003;
    readonly connect: 'permission_denied';
    readonly mcp: 403;
  };
  readonly notAllowed: {
    readonly graphql: 'FORBIDDEN';
    readonly rest: 403;
    readonly jsonrpc: -32003;
    readonly connect: 'permission_denied';
    readonly mcp: 'isError';
  };
  readonly internal: {
    readonly graphql: 'INTERNAL_SERVER_ERROR';
    readonly rest: 500;
    readonly jsonrpc: -32603;
    readonly connect: 'internal';
    readonly mcp: 'isError';
  };
};

/**
 * The largest document the runner takes, whoever wrote it. The
 * numbers are fixed: no option, service or request changes them.
 * They are applied in this order, before anything else is checked
 * about the document, and the first one it is over refuses it:
 *
 * - `maxTokens`: GraphQL tokens in the text, comments not counted.
 *   Counted while the text is parsed, which stops at the limit.
 * - `maxDepth`: levels of nesting. The operation's own braces are
 *   level 1. Each pair of braces inside adds one, a field's and an
 *   inline fragment's alike. A named fragment's own braces add
 *   none: what is in them counts at the level where it is spread.
 *   Lists and objects nested in one argument value, and lists in
 *   one variable's type, are counted on their own against the same
 *   limit. Each fragment is measured once, however often it is
 *   spread, and measuring stops at the limit, so a short document
 *   whose fragments multiply costs no more to measure than any
 *   other.
 * - `maxFields`: fields the operation selects, its root field
 *   included, with each fragment's fields counted again everywhere
 *   it is spread. Every field counts as written: each alias, each
 *   repeat and each `__typename`, whatever `@skip` and `@include`
 *   say. Counting stops at the limit, so a short document whose
 *   fragments multiply costs no more to refuse than any other.
 *
 * A fragment that leads back to itself is refused. No count
 * follows it round: each ends on such a document as on any other.
 *
 * The full introspection query graphql-js generates fits, whichever
 * parts its options add, at its default type depth of 9.
 *
 * None of these bounds the size of a response. `RESPONSE_LIMITS`
 * does.
 *
 * @spec(partly: "framework-runtime:requirements.graphql.one-operation-per-document")
 * Bounding the size of a request body, before any of this, is the
 * host's.
 */
export declare const DOCUMENT_LIMITS: {
  readonly maxTokens: 10000;
  readonly maxDepth: 16;
  readonly maxFields: 500;
};

/**
 * The largest GraphQL response the runner builds. The number is
 * fixed: no option, service or request changes it.
 *
 * - `maxCharacters`: the lengths of every key and every value in
 *   `response.data`, added up, each counted every time it
 *   appears. A key and a text value count as JavaScript's
 *   `length` gives them, an empty text value as 1; a number,
 *   true, false and null count the length of their JSON text.
 *   Quotes, commas, colons, brackets and escapes count nothing,
 *   so the response as text is several times larger than the
 *   limit at most.
 *
 * `DOCUMENT_LIMITS` can't bound this: a document may select one
 * field under hundreds of aliases, so a response can be hundreds
 * of times the size of the records it is read from. Counting
 * stops at the limit, before the response is copied or written
 * out as text. `result` isn't counted by itself, but a call over
 * the limit gives none, so a page too large for GraphQL is
 * refused on every surface.
 *
 * @spec(partly: "framework-runtime:requirements.graphql.one-operation-per-document")
 * `DOCUMENT_LIMITS` refuses what it can before anything runs. This
 * refuses the rest once the size is known, and keeps nothing.
 */
export declare const RESPONSE_LIMITS: {
  readonly maxCharacters: 4000000;
};

/**
 * SQL that creates the runner's `idempotency_key` table. The
 * deployment setup runs it once, as the role that owns the tables;
 * the service's own migrations don't, and the runner never does. It
 * creates the table in the first schema of that session's
 * `search_path`, which must be one of the runner's `schemas`, and
 * fails if the table exists.
 *
 * It is a tenant table like any other: `tenant_id` is in its key
 * and row-level security is enabled and forced with the tenant
 * policy, so `assertTenantWall` passes on it. The SQL grants
 * nothing: the deployment setup grants the service's login
 * `SELECT`, `INSERT` and `UPDATE` on it.
 *
 * Rows are never removed. Each keeps a copy of the result it
 * remembers, personal properties included. Of the arguments it keeps
 * only a SHA-256 hash, taken over the tenant, the user, the key, the
 * operation and the arguments together, and never the arguments
 * themselves. The hash is not a copy, but someone who can read the
 * row can test a guess at the arguments against it. The columns are
 * the runner's own; don't read them.
 *
 * @spec(partly: "framework-runtime:requirements.idempotency.retry-returns-first-result")
 * Running it, and the grant, are the deployment setup's.
 */
export declare const IDEMPOTENCY_KEY_TABLE_SQL: string;

/**
 * Who a call runs for: one user, in one tenant, with that tenant's
 * roles. This contract owns the shape, and the surfaces' token check
 * fills it in. It holds nothing else: not the token, its other
 * claims or the user's other tenants. The runner trusts what it
 * says, but checks its form on every call, as `execute` describes.
 *
 * An empty list grants nothing. It never means "no restriction".
 *
 * A request whose tenant the token check can't settle has no
 * `Caller`: the token check refuses it as `badInput`, and it never
 * reaches `execute`.
 *
 * @spec(partly: "framework-runtime:requirements.auth.caller-from-token")
 * Filling it in from the token, and from nothing else in the request
 * but the tenant's name, is the token check's and the surfaces'.
 */
export interface Caller {
  /** The internal user ID, in its wire form. */
  readonly userId: string;
  /** The tenant the request is for, as an ID in its wire form. */
  readonly tenantId: string;
  /**
   * The role names the token lists for that tenant. The token check
   * leaves out any entry that isn't a string, and never converts one
   * to a string. It passes every string on unchanged, whatever it
   * looks like. When the token gives the roles as anything but a
   * list, it gives an empty list here. The runner drops a name the
   * schema's `Role` enum doesn't declare, by exact name, before the
   * roles are used for anything, and that never fails the call.
   */
  readonly roles: readonly string[];
  /**
   * The scopes the token grants, matched by exact name. When its
   * scope claim is missing or isn't a string, the token check gives
   * an empty list here.
   */
  readonly scopes: readonly string[];
}

/** What a handler is called with. */
export interface HandlerContext<Args = Record<string, unknown>> {
  /**
   * The operation's arguments, without `idempotencyKey`. One the
   * caller left out, with no default, is absent. Values are as the
   * schema's types give them, with these forms:
   *
   * - `ID`: a lower-case UUID in the 8-4-4-4-12 form.
   * - `Date`: `YYYY-MM-DD`.
   * - `DateTime`: RFC 3339 in UTC, ending in `Z`, with every
   *   digit of its fraction but trailing zeros.
   * - `Decimal`: a plain decimal string with its scale kept, and no
   *   leading `+`, extra leading zeros or negative zero.
   * - `Cursor`, and any scalar the service's schema declares: the
   *   string as sent.
   */
  readonly args: Args;
  /**
   * The operation's transaction, confined to the caller's tenant,
   * from pg-tenant-guard's `tenantTransaction`. Read-only for a
   * query. All SQL goes through it. To go on after a query failed,
   * run that query in `tx.savepoint()`; otherwise the call ends as
   * `internal`, unless the handler reports a declared error or bad
   * input. A null entity isn't such a report: after a failed query
   * it is `internal`, never `notFound`.
   * Never end it, with SQL or with `tx.rollback()`. Ended before the
   * handler settles, the call is `internal` whatever the handler
   * reports, and what it wrote may remain.
   * Wait for every query before the handler settles. One it sent and
   * didn't wait for still runs before the call ends, and if it fails,
   * so does the call. One it sends later may run too, until the
   * transaction ends, and is refused after that. `execute` says more.
   * The runner doesn't look for a forgotten `await`, so a service's
   * build must: typescript-eslint's type-aware
   * `no-floating-promises`, with its `ignoreVoid` option off, and
   * `no-misused-promises`, both set to error. A line that turns one
   * off says why.
   * Use `tx` only through its documented methods.
   * Don't use `COPY`. One left open or unread can hold its
   * connection, and the call, for good: no timeout below ends it.
   */
  readonly tx: TransactionSql;
  /**
   * Made for this call alone: whatever a handler does to it, no
   * other operation's caller changes.
   */
  readonly caller: {
    /** A lower-case UUID. */
    readonly userId: string;
    /**
     * The tenant the call runs in, as a lower-case UUID: the
     * `tenant_id` of every row the handler inserts in a tenant
     * table.
     */
    readonly tenantId: string;
    /** Only roles the schema declares, each once. */
    readonly roles: readonly string[];
  };
}

/**
 * One operation's code. It returns, or resolves to, the operation's
 * value as the schema's types describe it:
 *
 * - An `ID` is a UUID in any case. A `Date` is `YYYY-MM-DD` or a JS
 *   `Date` at exactly midnight UTC. A `DateTime` is an RFC 3339
 *   string with an offset or a JS `Date`. A `Decimal` is a plain
 *   decimal string or a `bigint`, never a `number`. A `Cursor`, or
 *   a scalar the service's schema declares, is a string, sent
 *   unchanged.
 * - A `String`, `Int`, `Float` or `Boolean` follows GraphQL's
 *   usual conversion of results, the same on every surface: a
 *   number or boolean for a `String` is sent as text, and a numeric
 *   string for an `Int` as a number. An object, or a value that
 *   doesn't convert, is `internal`.
 * - A link, which is an entity held by a field inside another
 *   entity, is the linked entity's ID or an object with its `id`.
 *   Anything else in that object is dropped.
 * - A declared error is an entry in the payload's `errors`: an
 *   object with `__typename`, `message` and the type's other
 *   fields. `errors` may be left out when there is none.
 * - A nullable field may be left out. Keys the schema doesn't
 *   declare are dropped.
 *
 * A handler that returns a page sets its size: it chooses one when
 * the caller leaves `first` out, and caps the one a caller asks
 * for. The runner does neither, and doesn't check that the handler
 * does. Without a cap, one caller can ask for every row at once and
 * use up the service's memory.
 *
 * To refuse its arguments it throws `BadInputError`. Anything else
 * it throws, or a value that doesn't fit the schema, is `internal`.
 */
export type Handler<Args = any> = (
  context: HandlerContext<Args>,
) => unknown;

/**
 * Thrown by a handler to refuse its arguments. Its writes are
 * rolled back and the call ends as `badInput` with `message`, which
 * the caller sees as written: never pass on a database error's.
 *
 * @spec(partly: "framework-runtime:requirements.errors.codes-per-surface")
 * The code is in `OUTCOME_CODES`, and sending it is the surface's.
 */
export declare class BadInputError extends Error {
  constructor(message: string);
  readonly name: 'BadInputError';
}

/**
 * A new UUIDv7, lower case, for a handler to give a record it
 * creates. Each one sorts after every one this process made before
 * it, as a UUID and in the wire form. Between processes, IDs sort
 * by their clocks, to the millisecond.
 *
 * @spec(partly: "framework-runtime:requirements.values.wire-forms")
 * Using it for every new record is the handler's.
 */
export declare function newId(): string;

/** A service, as its author writes it, without its handlers. */
export interface ServiceDefinition {
  /**
   * Words of the letters a to z and digits, joined by single
   * hyphens, starting with a letter, such as `media-wishlist`. The
   * scopes are made from it.
   */
  readonly name: string;
  /**
   * The text of the service's GraphQL schema, without the
   * framework's declarations: the runner adds those. It is written
   * in this format, which defines `Role`, `@allow`, `@effect`,
   * `@spec`, payloads, pages and links:
   * https://github.com/clarabstract/spec-component/blob/v0.5/references/operation-spec-format.md
   * The declarations, with `Error` and `NotFound`, are:
   * https://github.com/clarabstract/spec-component/blob/v0.5/references/framework-declarations.graphql
   *
   * Where that format says the framework adds a page-size default,
   * this runner doesn't: the handler sets it, as `Handler` says.
   *
   * An operation has declared errors when the object type it returns
   * directly has a field `errors: [U!]!`, where `U` is a union
   * whose members all implement `Error`.
   */
  readonly schema: string;
  /**
   * The text of each of the service's entity spec files, in this
   * format, which defines the sensitivity levels and the `label`
   * every entity has:
   * https://github.com/clarabstract/spec-component/blob/v0.5/references/entity-spec-format.md
   */
  readonly entitySpecs: readonly string[];
}

/**
 * The shape of one value in an operation's `result`, as plain data.
 * `nullable` says whether an `ok` result can hold null there, so it
 * is `false` for an operation's own value where null is `notFound`.
 *
 * - `scalar`, `enum`: `type` is its GraphQL name.
 * - `link`: the ID of the entity type `type`, as a string.
 * - `object`: an entity in full, a value type, a payload or a page.
 *   Its `fields` are in schema order.
 * - `errors`: the payload's declared errors, a list. Each item is
 *   one of `members` with `__typename` added.
 */
export type ResponseShape = { readonly nullable: boolean } & (
  | { readonly kind: 'scalar' | 'enum'; readonly type: string }
  | { readonly kind: 'link'; readonly type: string }
  | { readonly kind: 'list'; readonly item: ResponseShape }
  | ObjectShape
  | {
      readonly kind: 'errors';
      readonly members: readonly ObjectShape[];
    }
);

/** The shape of an object, as `ResponseShape` says. */
export interface ObjectShape {
  readonly kind: 'object';
  readonly type: string;
  readonly fields: readonly {
    readonly name: string;
    readonly shape: ResponseShape;
  }[];
}

/** One operation, with what its directives declare. */
export interface OperationDescription {
  /** Its field name on `Query` or `Mutation`. */
  readonly name: string;
  readonly kind: 'query' | 'mutation';
  readonly description: string | null;
  /** The roles `@allow` names, at least one. */
  readonly roles: readonly string[];
  /** The scope it needs: the service's read or write scope. */
  readonly scope: string;
  /** `@effect`'s `kind`, or `null` for a query. */
  readonly effect: 'WRITE' | 'DESTRUCTIVE' | null;
  /**
   * `@effect`'s `idempotent`, or `false` for a query. A mutation
   * where it is `false` takes `idempotencyKey`.
   */
  readonly idempotent: boolean;
  /**
   * The text of the generated document that every surface but
   * GraphQL runs. It holds one operation, named as this one, with a
   * variable for each argument, `idempotencyKey` included. The
   * variable has the argument's name and type, but is nullable
   * where the argument has a default. It selects what
   * `responseShape` describes, each link as `{ id }`.
   *
   * Two declared errors can have a field of the same name that
   * GraphQL won't let one document select for both. Then the
   * document gives such a field an alias, the same wherever it
   * selects that type's field. Only the document and its `response`
   * show it: `responseShape`, `result` and `errors` keep the
   * field's own name.
   */
  readonly responseDocument: string;
  /** The shape of `result` whenever this operation ran. */
  readonly responseShape: ResponseShape;
  /** The entities its `@spec` says it `creates`, by key. */
  readonly creates: readonly string[];
  /** The lifecycle transitions it `performs`. */
  readonly performs: readonly SpecItemOf<'transition'>[];
  /** The properties it `changes`. */
  readonly changes: readonly SpecItemOf<'property'>[];
  /** The entities it `removes`, by key. */
  readonly removes: readonly string[];
  /**
   * Its arguments in schema order, then `idempotencyKey` if it
   * takes one, each with what its own `@spec` `path` refers to, or
   * `null` when that is no `SpecItem`. Nothing is worked out from
   * an argument's name or type, so this doesn't say which argument
   * names the record the operation acts on.
   */
  readonly arguments: readonly {
    readonly name: string;
    readonly refersTo: SpecItem | null;
  }[];
}

/**
 * One thing an entity spec holds. Every name is the spec's own key,
 * in kebab-case, such as `author-id`, never the schema's name for
 * it. `value` is one of a `one-of` property's `values`.
 */
export type SpecItem =
  | { readonly kind: 'entity'; readonly entity: string }
  | {
      readonly kind: 'property';
      readonly entity: string;
      readonly property: string;
    }
  | {
      readonly kind: 'value';
      readonly entity: string;
      readonly property: string;
      readonly value: string;
    }
  | {
      readonly kind: 'lifecycle';
      readonly entity: string;
      readonly lifecycle: string;
    }
  | {
      readonly kind: 'state';
      readonly entity: string;
      readonly lifecycle: string;
      readonly state: string;
    }
  | {
      readonly kind: 'transition';
      readonly entity: string;
      readonly lifecycle: string;
      readonly transition: string;
    };

/** A `SpecItem` of one kind. */
export type SpecItemOf<K extends SpecItem['kind']> = Extract<
  SpecItem,
  { readonly kind: K }
>;

/**
 * One piece of a label. A `property` is a key of the entity's
 * properties. `link` is the key of the entity it links to, or `null`
 * when it isn't a link.
 */
export type LabelPart =
  | { readonly kind: 'text'; readonly text: string }
  | {
      readonly kind: 'property';
      readonly property: string;
      readonly link: string | null;
    };

/**
 * How a person recognises one of an entity's records, as its spec
 * says. The runner neither looks up the values nor fills them in.
 * Whoever does follows the format, which says how a link, an empty
 * property and white space read:
 * https://github.com/clarabstract/spec-component/blob/v0.5/references/entity-spec-format.md#label
 *
 * A filled label is data. Whatever shows one treats it as plain
 * text, escaped for where it goes, and never as markup, a link
 * target, a template or instructions to a model, whatever
 * `untrusted` says. When `sensitivity` isn't `none`, a filled label
 * stays out of logs, errors and diagnostics, which use the record's
 * ID instead. In a browser that includes the console, error
 * reports, addresses and storage. A filled label goes only to
 * someone who could read, under their own rights, every property in
 * it and in the labels of the records it links to. So it is filled
 * from reads made as that person, and a link to a record they can't
 * read shows its ID. The runner enforces none of this: these are
 * conditions on whoever fills or shows a label. `parts` hold no
 * record's data.
 */
export interface EntityLabel {
  /**
   * In order, at least one of them a `property`. Text is as the
   * spec has it, white space included. It is never empty, and no two
   * texts are next to each other.
   */
  readonly parts: readonly LabelPart[];
  /**
   * The strictest level of its properties and of the labels of the
   * entities its links point to, followed through, in the order
   * `none`, `confidential`, `personal`.
   */
  readonly sensitivity: PropertyDescription['sensitivity'];
  /**
   * Whether any property of the label, or of the label of an entity
   * its links point to, followed through, is `untrusted`. `false`
   * loosens none of the handling above.
   */
  readonly untrusted: boolean;
}

/** One property of an entity, as its spec has it. */
export interface PropertyDescription {
  readonly name: string;
  readonly meaning: string | null;
  /**
   * - `built-in`: `type` is the format's name for it.
   * - `one-of`: `values` are in the spec's order.
   * - `lifecycle`: the key of one of the entity's lifecycles.
   * - `link`: the key of the entity it links to.
   * - `scalar`, `value-type`: `type` is the reference as written,
   *   such as `scalars.room-code` or
   *   `contact-formats:scalars.email`. The runner isn't given that
   *   file, so it doesn't check that it exists.
   */
  readonly type:
    | {
        readonly kind: 'built-in';
        readonly type:
          | 'short-text'
          | 'long-text'
          | 'whole-number'
          | 'decimal'
          | 'yes-no'
          | 'date'
          | 'date-time';
      }
    | { readonly kind: 'one-of'; readonly values: readonly string[] }
    | { readonly kind: 'lifecycle'; readonly lifecycle: string }
    | { readonly kind: 'link'; readonly entity: string }
    | {
        readonly kind: 'scalar' | 'value-type';
        readonly type: string;
      };
  /**
   * `none` when the spec gives none. A service with a `sensitive` or
   * `secret` property is refused, so those never appear.
   */
  readonly sensitivity: 'none' | 'confidential' | 'personal';
  readonly untrusted: boolean;
}

/** One lifecycle of an entity, as its spec has it. */
export interface LifecycleDescription {
  readonly name: string;
  /** The state a new record is in. */
  readonly starts: string;
  readonly states: readonly {
    readonly name: string;
    readonly meaning: string;
    /** Whether a record never leaves it. */
    readonly final: boolean;
  }[];
  readonly transitions: readonly {
    readonly name: string;
    /** The states a record can leave by it, at least one. */
    readonly from: readonly string[];
    readonly to: string;
    /**
     * For a transition that happens on its own, when, as the spec
     * words it. Otherwise `null`.
     */
    readonly after: string | null;
  }[];
}

/**
 * One entity, from its spec. Every name is the spec's own key, and
 * every list is in the spec's order. The rest of the spec, such as
 * its rules and definitions, isn't given out.
 *
 * The texts here (`description`, each `meaning`, `after` and a
 * label's `text`) are the author's words, and whatever shows them
 * treats them as plain text. None of it is a record's data, but it
 * says where the service holds personal data and outsiders' text,
 * so it goes only to a signed-in caller, as introspection does.
 */
export interface EntityDescription {
  readonly name: string;
  readonly description: string;
  readonly label: EntityLabel;
  readonly properties: readonly PropertyDescription[];
  readonly lifecycles: readonly LifecycleDescription[];
}

/**
 * What one type of the schema refers to in the entity specs.
 * `refersTo` is `null` for anything that refers to no `SpecItem`,
 * such as a value type, a payload or an error that reports a rule.
 *
 * - An object or input type refers to what its `@spec` `path` names.
 *   So does each of its fields. A field of an entity type with no
 *   `path` refers to the property of its name in camelCase, and `id`
 *   refers to nothing.
 * - An enum refers to the `one-of` property or the lifecycle its
 *   `path` names, and each of its values to the value or state of
 *   its name in SCREAMING_SNAKE.
 */
export interface TypeDescription {
  /** Its GraphQL name. */
  readonly name: string;
  readonly refersTo: SpecItem | null;
  /** Its fields, or an enum's values, by their GraphQL names. */
  readonly members: readonly {
    readonly name: string;
    readonly refersTo: SpecItem | null;
  }[];
}

/** A service's operations, roles and scopes, as plain data. */
export interface ServiceDescription {
  readonly name: string;
  /** The description of the schema's `schema` definition. */
  readonly description: string | null;
  /**
   * The schema as served: the framework's declarations and each
   * `idempotencyKey` argument added. It has no resolvers, so it
   * can't run an operation.
   */
  readonly schema: GraphQLSchema;
  /** The values of the schema's `Role` enum, in order. */
  readonly roles: readonly {
    readonly name: string;
    readonly description: string | null;
  }[];
  /**
   * `<name>:read`, which every query needs, and `<name>:write`,
   * which every mutation needs. Neither implies the other, and no
   * other form of either counts. Only the runner builds these names:
   * a challenge, a discovery document or a setup takes them from
   * here.
   */
  readonly scopes: {
    readonly read: string;
    readonly write: string;
  };
  /** Queries, then mutations, each in schema order. */
  readonly operations: readonly OperationDescription[];
  /**
   * One for each entity spec, in the order given. Like `types`, it
   * holds only JSON values.
   */
  readonly entities: readonly EntityDescription[];
  /**
   * Every object, input and enum type the service's own schema
   * declares, in schema order, apart from the query and mutation
   * types. The framework's types aren't among them.
   */
  readonly types: readonly TypeDescription[];
}

/**
 * Describes the service `createCommandRunner` would run from the
 * same definition. It needs no database and no handlers, and gives
 * no way to run an operation.
 *
 * An operation's result, and its generated document, hold fields
 * chosen from the schema by one rule:
 *
 * - Scalars, enums and value types are included, in full.
 * - An entity the operation returns, directly or inside its
 *   payload, page or declared error, is included in full. An entity
 *   is an object type whose `@spec` has an entity as its `path`. An
 *   object type that doesn't say whether it is one is refused, as
 *   `object_type_without_spec` says.
 * - A link from that entity to another is that entity's ID, and a
 *   list of links is a list of IDs.
 * - A service where one of these fields takes arguments is refused,
 *   as `field_takes_arguments` says.
 *
 * It also gives out each entity's properties, lifecycles and label,
 * and what in the schema refers to them. Every property an entity's
 * label needs is on one object the service returns, as
 * `entity_label_not_returned` says. A link there is only an ID, so
 * showing the linked record's own label takes another read.
 *
 * @spec(framework-runtime:requirements.author.entity-label)
 * @spec(partly: "framework-runtime:requirements.admin.generated-from-contract")
 * @spec(partly: "framework-runtime:requirements.admin.actions-on-records")
 * The page, and working out which operations act on a record, are the
 * admin UI's.
 * @spec(partly: "framework-runtime:requirements.author.schema-and-handlers")
 * Serving the operations on the surfaces is the host's.
 * @spec(framework-runtime:requirements.author.reserved-argument-names)
 * @spec(framework-runtime:requirements.responses.unsupported-shapes-refused)
 * @spec(partly: "framework-runtime:requirements.responses.same-everywhere")
 * Sending the result, and the message Connect puts round each ID,
 * are the surfaces'.
 * @spec(partly: "framework-runtime:requirements.deploy.one-run-from-code")
 * Putting the service online is the deployment setup's.
 *
 * @throws {ServiceDefinitionError} The definition has a problem
 *   that `ServiceCheck` lists, other than one about handlers or
 *   `schemas`.
 */
export declare function describeService(
  definition: ServiceDefinition,
): ServiceDescription;

/**
 * Each reason to refuse a service before its database is looked at.
 * The object of each is the operation's name unless it says
 * otherwise.
 *
 * - `service_name_invalid`: object: the name.
 * - `schema_invalid`: it doesn't parse, or isn't valid with the
 *   framework's declarations added, such as when it repeats one.
 *   Object: `schema`. No other check of the schema is made.
 * - `subscription_declared`: object: the subscription.
 * - `operation_name_repeated`: a query and a mutation share a name.
 * - `handler_missing`: an operation has no handler.
 * - `handler_unknown`: a handler has no operation. Object: its key.
 * - `handler_not_function`: what was given isn't a function.
 * - `no_roles_allowed`: it has no `@allow`, or an empty one.
 * - `effect_missing`: a mutation has no `@effect`.
 * - `effect_on_query`: a query has one.
 * - `argument_name_reserved`: it has an argument named
 *   `idempotencyKey` or `tenant`. Object: `<operation>.<argument>`.
 * - `default_value_invalid`: an argument's or input field's default
 *   isn't a wire form of its type. Object: `<operation>.<argument>`
 *   or `<input>.<field>`.
 * - `response_shape_unsupported`: the result would hold a union or
 *   interface other than the payload's declared errors, a list of
 *   lists, a list whose items may be null, a type that isn't an
 *   entity inside itself, an object with no field to include, or a
 *   link to an entity without `id: ID!`. Object: the field's path
 *   from the operation, such as `addItem.item.tags`.
 * - `field_takes_arguments`: a field the result would hold takes
 *   arguments. The `id` of a linked entity counts as one, though
 *   the result holds only its value. A field no operation's result
 *   would hold may take them. Object: the field's path from the
 *   operation, as for `response_shape_unsupported`, such as
 *   `booking.room.id`.
 * - `root_type_returned`: a field returns the query or mutation
 *   type, or a union or interface holding one. Object:
 *   `<type>.<field>`.
 * - `response_document_too_large`: the generated document is over
 *   one of `DOCUMENT_LIMITS`, which are never raised to fit a
 *   service.
 * - `object_type_without_spec`: an object type has no `@spec` whose
 *   `path` is `entities.<entity>`, `value-types.<value-type>` or
 *   `<package>:value-types.<value-type>`, so whether it is an entity
 *   isn't known. Not checked: the query and mutation types, the
 *   framework's own types, a type that implements `Error`, and a type
 *   named `<...>Page` or `<...>Payload` that an operation returns
 *   directly. Every other object type in the schema is checked,
 *   whether or not an operation reaches it. Object: the type's name.
 * - `entity_spec_invalid`: an entity spec isn't YAML, names no
 *   entity or one already given, or something `EntityDescription`
 *   gives out, other than the label, isn't as the format has it: it
 *   is missing where the format requires it, has a value the format
 *   doesn't allow, names a lifecycle or state the spec doesn't
 *   have, or is a lifecycle not held by exactly one property.
 *   The format's other rules between two such items aren't checked,
 *   such as that no transition leaves a final state, or that `values`
 *   goes only with `one-of`. Nor is what isn't given out. Object:
 *   `entities.<entity>`, or `entitySpecs[<index>]` when it names
 *   none.
 * - `entity_spec_missing`: the schema's `@spec`, or a link in another
 *   entity's spec, refers to an entity with no entity spec given, so
 *   its sensitivity isn't known. Object: `entities.<entity>`.
 * - `entity_label_missing`: an entity spec has no `label`, or one
 *   that is null or only white space. Object: `entities.<entity>`.
 * - `entity_label_invalid`: a label isn't text, holds no property,
 *   has a brace that isn't part of a `{properties.<key>}` naming one
 *   of the entity's own properties, or leads back to itself through
 *   the links in it. A link to an entity whose spec is missing or
 *   invalid, or whose label is, isn't followed further. Object:
 *   `entities.<entity>.label`.
 * - `entity_label_not_returned`: no object type has everything the
 *   label needs. One does when it exposes the entity, has `id: ID!`
 *   and a field for every property in the label, and some operation's
 *   result holds it in full. A type that results hold only as a link
 *   gives just its ID, so it doesn't count. Not reported for any
 *   entity while `object_type_without_spec`,
 *   `response_shape_unsupported`, `field_takes_arguments` or
 *   `root_type_returned` is reported, since some result then can't
 *   be looked at. Object: `entities.<entity>.label`.
 *
 *   An entity gets at most one of these three label problems, the
 *   first that applies, and none when `entity_spec_missing` or
 *   `entity_spec_invalid` names it.
 * - `entity_reference_unknown`: the schema's `@spec` refers to
 *   something an entity spec doesn't have. Checked are `creates`,
 *   `performs`, `changes` and `removes`, each for the kind of item
 *   it holds, a `path` to a property, a lifecycle, a state or a
 *   transition, and each value of an enum with such a `path`. Not
 *   reported for an entity that `entity_spec_missing` or
 *   `entity_spec_invalid` already names, nor for a field that
 *   `entity_field_without_property` names. Object: where the
 *   reference is, as `<operation>`, `<operation>.<argument>`,
 *   `<type>`, `<type>.<field>` or `<enum>.<VALUE>`.
 * - `entity_field_without_property`: a field of an entity type, other
 *   than `id`, is nothing its entity spec lists, so its sensitivity
 *   isn't known. A field with a `@spec` `path` must name a property
 *   or definition of that same entity that exists in its spec. One
 *   without must have the name of one of its properties, in
 *   camelCase. Not reported for an entity that `entity_spec_missing`
 *   or `entity_spec_invalid` already names. Object: `<type>.<field>`.
 * - `property_too_sensitive`: an entity spec marks a property
 *   `sensitive` or `secret`. Object:
 *   `entities.<entity>.properties.<property>`.
 * - `schemas_invalid`: `schemas` isn't what pg-tenant-guard's
 *   `TenantScope` takes. Object: `schemas`.
 */
export type ServiceCheck =
  | 'service_name_invalid'
  | 'schema_invalid'
  | 'subscription_declared'
  | 'operation_name_repeated'
  | 'handler_missing'
  | 'handler_unknown'
  | 'handler_not_function'
  | 'no_roles_allowed'
  | 'effect_missing'
  | 'effect_on_query'
  | 'argument_name_reserved'
  | 'default_value_invalid'
  | 'response_shape_unsupported'
  | 'field_takes_arguments'
  | 'root_type_returned'
  | 'response_document_too_large'
  | 'object_type_without_spec'
  | 'entity_spec_invalid'
  | 'entity_spec_missing'
  | 'entity_label_missing'
  | 'entity_label_invalid'
  | 'entity_label_not_returned'
  | 'entity_reference_unknown'
  | 'entity_field_without_property'
  | 'property_too_sensitive'
  | 'schemas_invalid';

/** One problem with a service's definition. */
export interface ServiceProblem {
  readonly check: ServiceCheck;
  /** What it's about, as `ServiceCheck` says for each check. */
  readonly object: string;
  /**
   * Names the object and what is wrong. Written for people and may
   * change; match on `check`.
   */
  readonly message: string;
}

/**
 * Thrown when a service's definition can't be served. The message
 * holds every problem's `message`, each on a line of its own.
 *
 * @spec(partly: "framework-runtime:requirements.author.schema-and-handlers")
 * @spec(partly: "framework-runtime:requirements.author.entity-label")
 * @spec(partly: "framework-runtime:requirements.author.reserved-argument-names")
 * @spec(partly: "framework-runtime:requirements.auth.roles-allowed")
 * @spec(partly: "framework-runtime:requirements.responses.unsupported-shapes-refused")
 * Not starting, and showing the message, is the host's.
 */
export declare class ServiceDefinitionError extends Error {
  constructor(problems: readonly ServiceProblem[]);
  readonly name: 'ServiceDefinitionError';
  /** Every problem found, at least one. */
  readonly problems: readonly ServiceProblem[];
}

/**
 * Why the startup check couldn't vouch for the database, apart from
 * a gap in the tenant wall:
 *
 * - `pool_failed`: `sql` couldn't connect or broke, or a query of
 *   the check failed on it.
 * - `timed_out`: the check didn't finish within 30 seconds.
 * - `key_table_unusable`: some mutation takes `idempotencyKey`, and
 *   `schemas` hold no `idempotency_key` table as
 *   `IDEMPOTENCY_KEY_TABLE_SQL` makes it, or the login lacks
 *   `SELECT`, `INSERT` or `UPDATE` on it.
 */
export type StartupCheckFailure =
  | 'pool_failed'
  | 'timed_out'
  | 'key_table_unusable';

/**
 * Rejected by `createCommandRunner` when the startup check couldn't
 * vouch for the database. The message says what was found, with the
 * driver's error code if there is one. Neither it nor any property
 * holds the database's address or password.
 *
 * @spec(partly: "framework-runtime:requirements.tenancy.unguarded-table-refused")
 * @spec(partly: "framework-runtime:requirements.tenancy.privileged-login-refused")
 * Not starting, and showing the message, is the host's.
 */
export declare class StartupCheckError extends Error {
  constructor(reason: StartupCheckFailure, message: string);
  readonly name: 'StartupCheckError';
  readonly reason: StartupCheckFailure;
}

/**
 * What is logged about one `internal` outcome. Every field holds only
 * a name from the schema, the database or the code, or a fixed code.
 * Anything that doesn't fit its field's form is left out, never
 * shortened or escaped. If reading a property of the error throws,
 * that property counts as missing. It holds no error message, SQL,
 * argument, stored value, user or tenant, because an error's message
 * can quote any of them.
 */
export interface FailureRecord {
  /**
   * The operation's name as the schema has it, never a name taken
   * from the document. `null` when the failure came before one was
   * known.
   */
  readonly operation: string | null;
  /**
   * Where the handler's value didn't fit the schema, such as
   * `addItem.item.kind`, or `null` for any other failure. Made only
   * of field names the schema declares and list positions.
   */
  readonly resultPath: string | null;
  /**
   * The error, then each `cause` in turn, at most 10, stopping at one
   * already listed. At least one.
   */
  readonly errors: readonly {
    /**
     * For an `Error`, the name of its class, read from its
     * prototype's `constructor` and never from the error's own
     * `name`; `Error` if that isn't a plain JavaScript identifier of
     * at most 100 characters. For anything else thrown, its `typeof`.
     */
    readonly type: string;
    /**
     * One of these, or `null`: the SQLSTATE of a `PostgresError` from
     * the `postgres` package; a code postgres.js gives its own
     * errors, from a fixed list; a Node system or DNS error name,
     * such as `ECONNREFUSED`, from Node's own lists; a code of
     * capitals, digits and underscores that starts with `ERR_`; or a
     * `TenantTransactionError`'s `reason`. Any other `code` is
     * `null`.
     */
    readonly code: string | null;
    /**
     * The names Postgres gave with a `PostgresError`, each or `null`.
     * Always `null` for any other error, whatever properties it has.
     */
    readonly schema: string | null;
    readonly table: string | null;
    readonly column: string | null;
    readonly constraint: string | null;
    /**
     * Where in the code it happened, innermost first, at most 50
     * entries, each `<file>:<line>:<column>` and nothing else. An
     * entry is kept only from a line of the error's stack that has
     * the form of a V8 stack frame and whose file is a `file:` URL, a
     * `node:` module or an absolute path. A URL's query and fragment
     * are dropped, and so are function names and every other line.
     * Empty when there is none.
     */
    readonly stack: readonly string[];
  }[];
}

/** Everything `createCommandRunner` takes. */
export interface CommandRunnerOptions extends ServiceDefinition {
  /** One handler per query and mutation, by the operation's name. */
  readonly handlers: { readonly [operation: string]: Handler };
  /**
   * The pool every operation's transaction uses, logged in as the
   * service's login. The startup check runs on it too, so what is
   * checked is what handlers use. The runner never closes it.
   *
   * It must be made from the service's one database address,
   * and that address must go straight to the database, not
   * through a pooler. Then every connection of the pool has the
   * login and database the startup check saw. Through a pooler
   * that isn't sure: it can give the check one database or login
   * and a handler another, and the check would pass for a
   * database handlers don't use.
   * The runner is given a pool and not an address, so it can't
   * tell and doesn't check. Whoever makes the pool must.
   */
  readonly sql: Sql;
  /**
   * The schemas handlers' unqualified names resolve in, as
   * pg-tenant-guard's `TenantScope` takes them. The
   * `idempotency_key` table is found in them too. Default
   * `['public']`.
   */
  readonly schemas?: readonly string[];
  /**
   * Called once for each `internal` outcome. If it throws, or returns
   * a promise that rejects, that is ignored; a promise is never
   * waited for. Default: writes the record to `console.error`.
   */
  readonly logFailure?: (failure: FailureRecord) => void;
}

/** One document to run, for one caller. */
export interface ExecuteRequest {
  /** The document's text. */
  readonly document: string;
  /**
   * The variables' values, as JSON. One the document doesn't
   * declare is ignored. Default: none.
   */
  readonly variables?: { readonly [name: string]: unknown } | null;
  /**
   * If given, it must name the document's operation, or the call is
   * `badInput`. Null is the same as not given; an empty string
   * isn't.
   */
  readonly operationName?: string | null;
  readonly caller: Caller;
}

/**
 * A GraphQL response, ready to send over GraphQL. It has `data`
 * alone when the outcome is `ok`, `notFound` or `declaredError`,
 * and `errors` alone, never empty, for any other.
 */
export interface GraphQLResponse {
  readonly data?: { readonly [responseKey: string]: JsonValue };
  readonly errors?: readonly {
    readonly message: string;
    readonly locations?: readonly {
      readonly line: number;
      readonly column: number;
    }[];
    readonly path?: readonly (string | number)[];
    readonly extensions: {
      /** The outcome's `graphql` code. */
      readonly code: string;
    };
  }[];
}

/** A declared error, with every field its type has in a result. */
export interface DeclaredErrorValue {
  readonly __typename: string;
  readonly message: string;
  readonly [field: string]: JsonValue;
}

/**
 * How a call ended. `response` is for GraphQL and holds what the
 * document selected. Everything else is for the other surfaces, and
 * is the same whatever the document selected, unless its response
 * is over `RESPONSE_LIMITS`.
 *
 * - `result` is the operation's value as `responseShape` describes
 *   it: every field, in wire form, each link as a bare ID. It is
 *   `null` for an introspection document.
 * - `errors` are the payload's declared errors in order, the same
 *   as in `result`. When a null entity is `notFound`, `result` is
 *   `null` and `errors` is one `NotFound` with a message, while
 *   `response` just has the null.
 * - `message` says what was wrong, for people. For `internal` it is
 *   always `Unexpected error.`
 * - `scope` is the one scope the call needed.
 */
export type ExecuteResult =
  | {
      readonly outcome: 'ok';
      readonly result: JsonValue;
      readonly response: GraphQLResponse;
    }
  | {
      readonly outcome: 'notFound' | 'declaredError';
      readonly result: JsonValue;
      readonly errors: readonly [
        DeclaredErrorValue,
        ...DeclaredErrorValue[],
      ];
      readonly response: GraphQLResponse;
    }
  | {
      readonly outcome: 'badInput' | 'notAllowed' | 'internal';
      readonly message: string;
      readonly response: GraphQLResponse;
    }
  | {
      readonly outcome: 'missingScope';
      readonly scope: string;
      readonly message: string;
      readonly response: GraphQLResponse;
    };

/**
 * A service that passed its startup check, ready to run operations.
 *
 * @spec(partly: "framework-runtime:requirements.responses.same-everywhere")
 * Sending `result` unchanged is each surface's.
 */
export interface CommandRunner {
  /** What `describeService` gives for the same definition. */
  readonly service: ServiceDescription;

  /**
   * Runs one document for one caller. This is the only way to run
   * an operation. It never rejects, and is safe to call
   * concurrently. It checks in this order, and the first refusal is
   * the outcome:
   *
   * 1. The document is `badInput` when it is over
   *    `DOCUMENT_LIMITS`, which come first and in their own order;
   *    when it doesn't parse or isn't valid for the schema, a
   *    fragment that leads back to itself included; when it doesn't
   *    hold exactly one operation definition selecting exactly one
   *    root field; when it selects anything but `id` and
   *    `__typename` on a link; or when it nests introspection too
   *    deeply, as below.
   *    For the one-root-field rule, root fields are counted as
   *    written: each alias, each repeat, each field reached through a
   *    named or inline fragment, and `__typename`, `__schema` or
   *    `__type` beside another field, whatever `@skip` and
   *    `@include` say. So introspection never shares a document with
   *    an operation. Below the root, a field may have any number of
   *    aliases, and each counts toward `maxFields`.
   *    Introspection is nested too deeply when `fields`,
   *    `interfaces`, `possibleTypes` and `inputFields`, in any mix,
   *    stand three deep inside one another under `__schema` or
   *    `__type`, fragments followed. Two deep is allowed. This is
   *    graphql-js's `MaxIntrospectionDepthRule`.
   *    A value written in the document, a variable's default
   *    included, is checked here by step 4's rules, so a malformed
   *    one is `badInput` whatever the caller's scopes and roles.
   *    Last, `operationName` is `badInput` when it is given and isn't
   *    the operation's name, or the operation has none.
   * 2. Without the operation's scope it is `missingScope`.
   * 3. With none of its roles it is `notAllowed`.
   * 4. A variable's value is `badInput` when it doesn't fit its type
   *    or isn't in its wire form, when any text in it holds a NUL, or
   *    when a required one is missing. The wire forms, always
   *    strings, in variables and in the document alike:
   *    - `ID`: 26 Crockford base32 characters, the first 0 to 7, in
   *      either case, without `I`, `L`, `O` and `U`. Only `A` to
   *      `Z` are put in lower case, and no look-alike is read as
   *      another character. Sent in lower case.
   *    - `Date`: `YYYY-MM-DD`, a real date from year 0001.
   *    - `DateTime`: RFC 3339 with an offset, up to nine digits of
   *      fraction and no leap second. Sent in UTC, ending in `Z`.
   *    - `Decimal`: digits with an optional sign and fraction, no
   *      exponent.
   *    - `Cursor`, and any scalar the service's schema declares: any
   *      string. Such a scalar's own rules aren't checked. The
   *      handler checks them and throws `BadInputError`; a value only
   *      the database refuses is `internal`.
   *
   * Nothing has run until these pass: no handler is called and no
   * transaction opened. Then the handler runs in one transaction
   * from `tenantTransaction`, for the caller's tenant, user and
   * declared roles, read-only for a query. What the handler wrote
   * is kept only when the outcome is `ok`. Otherwise, `notFound`
   * from a null entity included, nothing the handler wrote remains,
   * whichever statement ends the transaction, with two
   * exceptions: a handler that ends the transaction itself, and a
   * connection lost during the commit, when all of it may remain.
   * Both are `internal`, except as described below for a handler
   * that ends it after it has settled.
   *
   * **A response over `RESPONSE_LIMITS`.** A call that would be
   * `ok`, `notFound` or `declaredError` is `badInput` instead,
   * with a message that says to select less or ask for a
   * smaller page. As for any outcome but `ok`, nothing the
   * handler wrote remains and no result is remembered for its
   * key. This holds for every document, the generated ones and
   * introspection included, and for a keyed repeat, which leaves
   * the result remembered for its key as it was.
   *
   * **A handler that ends the transaction.** pg-tenant-guard looks
   * for this only when the work it runs resolves, and to roll back a
   * refusal the runner makes that work reject. So whenever the
   * handler ran, for a query too, and the outcome would be
   * `notFound`, `declaredError` or `badInput`, the runner first makes
   * sure that the transaction is still the one it opened. Only a
   * clear yes lets that outcome stand. If it is another transaction
   * or none, the call is `internal`, logged as a
   * `TenantTransactionError` with the reason `transaction_ended`. If
   * the check gets no clear answer, such as when the connection is
   * lost, the call is `internal` too, logged with the error that
   * stopped the check. A transaction that a failed query has aborted
   * is still the one the runner opened, so this check never makes
   * such a call `internal`.
   *
   * **A query the handler didn't wait for.** One sent before the
   * handler settled runs in the call's transaction, before anything
   * the runner sends after it, so the call waits for it. If it
   * fails, an `ok` call, or a `notFound` from a null entity, is
   * `internal` instead. The runner sets no time limit of its own: the
   * login's `statement_timeout` ends each query that runs too long,
   * and its `idle_in_transaction_session_timeout` ends the connection
   * of a handler that stops sending queries and never settles, which
   * makes the call `internal`. There is no limit on a call's queries
   * together.
   * A query sent after the handler has settled, but before the
   * transaction has ended, runs in that transaction or is refused.
   * It may be too late for the checks: a `COMMIT` sent then can leave
   * writes behind, whatever the outcome, and a `ROLLBACK`, or a
   * savepoint's `rollback()`, can leave an `ok` call without some or
   * all of its writes. `tx.rollback()` can't: a call that would be
   * `ok` is then `internal`, or the rollback is refused.
   * Once the transaction has ended, whatever the outcome, every query
   * sent through its `tx`, or through a savepoint taken from it, is
   * refused and never reaches the database, usually with the code
   * `UNSAFE_TRANSACTION`. That holds for one made earlier and sent
   * then. So no query of one call ever runs in another call's
   * transaction.
   * Handler code is trusted: code that reaches into the driver's
   * internals is outside this promise, as is any connection a handler
   * opens itself.
   *
   * A document whose one root field is `__schema`, `__type` or
   * `__typename` is introspection. It skips steps 2 and 3, runs no
   * handler, opens no transaction and is `ok` for any caller,
   * unless step 1 or `RESPONSE_LIMITS` refuses it, on purpose: it
   * shows the service's operations, roles and descriptions, and no
   * tenant's data. A very large schema can then only be read in
   * parts. It still needs a `Caller`, so a request without a
   * valid token gets none of it. Step 1 applies to it in full,
   * which bounds its cost.
   *
   * **The caller** is checked before step 1. One that is missing,
   * whose IDs are missing or aren't in wire form, or whose roles or
   * scopes aren't lists of strings, is `internal`, whatever the
   * document, and nothing runs. `execute` takes its own copy of the
   * caller's values before it returns its promise, so a later change
   * to `caller` or its lists changes nothing. Its IDs are put in
   * lower case before any use. Roles the schema doesn't declare are
   * dropped before any use too, so the transaction's `app.roles`
   * never holds one. The log says which part was wrong by the
   * `code` of its `FailureRecord`, never by the value. It is the
   * first that applies of `ERR_CALLER_MISSING`,
   * `ERR_CALLER_USER_ID`, `ERR_CALLER_TENANT_ID`,
   * `ERR_CALLER_ROLES` and `ERR_CALLER_SCOPES`.
   *
   * **Idempotency keys.** A mutation not declared idempotent takes an
   * optional `idempotencyKey: String`, 1 to 255 characters as
   * JavaScript counts them; another length is refused where a
   * malformed value is, at step 1 or 4, and null is no key. A repeat
   * is a call with a key that the same user already used in the same
   * tenant. It passes steps 1 to 4 like any call. Then, for the same
   * operation and equal arguments, the handler isn't run and `result`
   * is the first call's. For another operation or other arguments it
   * is `badInput`. Arguments are equal when a handler would get equal
   * ones. They are compared by the hash the key table keeps. Only a
   * call that committed is remembered, with no expiry. Of two calls
   * with one key at once, one runs and the other waits for it, then
   * repeats it, or runs itself if the first wasn't remembered. A
   * remembered result that no longer fits a changed schema is
   * `internal`.
   *
   * @spec(partly: "framework-runtime:requirements.auth.caller-from-token")
   * Reading the token, choosing the tenant, turning roles that aren't
   * a list into an empty one and leaving out roles that aren't
   * strings are the token check's and the surfaces'. The runner drops
   * undeclared roles.
   * @spec(framework-runtime:requirements.auth.roles-allowed)
   * @spec(partly: "framework-runtime:requirements.auth.scope-by-effect")
   * @spec(partly: "framework-runtime:requirements.tenancy.one-tenant-per-operation")
   * @spec(partly: "framework-runtime:requirements.tenancy.caller-in-transaction")
   * The wall and the settings are pg-tenant-guard's.
   * @spec(framework-runtime:requirements.transactions.all-or-nothing)
   * @spec(framework-runtime:requirements.transactions.reads-cannot-write)
   * @spec(framework-runtime:requirements.idempotency.retry-returns-first-result)
   * @spec(framework-runtime:requirements.graphql.one-operation-per-document)
   * @spec(framework-runtime:requirements.graphql.links-are-ids)
   * @spec(partly: "framework-runtime:requirements.values.wire-forms")
   * @spec(partly: "framework-runtime:requirements.errors.codes-per-surface")
   * @spec(partly: "framework-runtime:requirements.errors.no-internals")
   * Failures outside `execute` are the surfaces' and the host's.
   */
  execute(request: ExecuteRequest): Promise<ExecuteResult>;
}

/**
 * Checks a service and its database, and only then resolves to the
 * runner, so nothing that can run an operation exists before the
 * check passes. The service's definition is checked first, with no
 * database. Then, within 30 seconds in all:
 *
 * - pg-tenant-guard's `assertTenantWall` runs on `sql`, the pool
 *   handlers use. There is no second connection to name.
 * - When a mutation takes `idempotencyKey`, the key table must be
 *   there and usable by the login.
 *
 * It writes nothing to the database.
 *
 * Requires PostgreSQL 15 or later, which the startup check enforces
 * through pg-tenant-guard.
 * The service's login must have both of these set. The runner
 * doesn't check them, and has no time limits of its own for a
 * handler's work:
 * - `idle_in_transaction_session_timeout`, for example `ALTER ROLE
 *   <login> SET idle_in_transaction_session_timeout = '60s'`. It ends
 *   the connection of a call whose handler never settles, with its
 *   locks and any claim of an idempotency key that it holds.
 * - `statement_timeout`, for example `ALTER ROLE <login> SET
 *   statement_timeout = '60s'`, at least the service's request
 *   timeout. It ends a query that runs too long.
 * Neither ends a handler that keeps sending short queries and never
 * settles, nor a `COPY`.
 *
 * @spec(partly: "framework-runtime:requirements.author.schema-and-handlers")
 * Serving the operations on the surfaces is the host's.
 * @spec(framework-runtime:requirements.author.entity-label)
 * @spec(framework-runtime:requirements.author.reserved-argument-names)
 * @spec(framework-runtime:requirements.auth.roles-allowed)
 * @spec(framework-runtime:requirements.responses.unsupported-shapes-refused)
 * @spec(partly: "framework-runtime:requirements.graphql.one-operation-per-document")
 * @spec(partly: "framework-runtime:requirements.graphql.links-are-ids")
 * Refusing a caller's document is `execute`'s.
 * @spec(partly: "framework-runtime:requirements.tenancy.unguarded-table-refused")
 * @spec(partly: "framework-runtime:requirements.tenancy.privileged-login-refused")
 * Finding the gaps is pg-tenant-guard's. Not serving when this
 * rejects is the host's.
 *
 * @throws {ServiceDefinitionError} The definition, the handlers or
 *   `schemas` have a problem that `ServiceCheck` lists.
 * @throws {StartupCheckError} The check couldn't vouch for the
 *   database, as `StartupCheckFailure` describes.
 * @throws {TenantWallError} pg-tenant-guard's own error, unchanged:
 *   the wall has a gap.
 */
export declare function createCommandRunner(
  options: CommandRunnerOptions,
): Promise<CommandRunner>;
