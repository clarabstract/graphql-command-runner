// The transaction a handler gets: the call's own, except that once the
// handler's function has settled, the runner can wait for every query the
// handler started and then refuse any new one before it reaches the database.
//
// postgres.js sends a query only once something asks for its result (`then`,
// `catch`, `finally`, `execute`, `forEach`, a cursor): each of those goes
// through the query's `handle` method. So every query made through this
// transaction gets a `handle` of its own that counts it as started, or refuses
// it once the call is over. Savepoints, nested transactions and `rollback()`
// send their own statements, so they are counted and refused the same way.
import { Stream, finished } from 'node:stream';
import type { TransactionSql } from 'postgres';

/** What a query refused after the call is over fails with. */
export class CallOverError extends Error {
  override readonly name = 'CallOverError';
  readonly code = 'ERR_CALL_OVER';
  constructor() {
    super("The call is over: a query started after its handler's function settled is not sent.");
  }
}

export interface HandlerTransaction {
  /** The transaction to give the handler. */
  readonly tx: TransactionSql;
  /**
   * Refuses every query the handler starts from now on, and resolves once
   * every query it started before has settled, however it settled.
   */
  close(): Promise<void>;
}

type Started = PromiseLike<unknown>;

/** A postgres.js query: a promise that sends itself when `handle` is first called. */
interface LazyQuery extends Promise<unknown> {
  handle(): void;
  resolve(value: unknown): void;
  reject(error: unknown): void;
  executed: boolean;
}

const isLazyQuery = (value: unknown): value is LazyQuery =>
  value instanceof Promise && typeof (value as Partial<LazyQuery>).handle === 'function' && typeof (value as Partial<LazyQuery>).reject === 'function';

export function handlerTransaction(tx: TransactionSql): HandlerTransaction {
  let closed = false;
  const started = new Set<Started>();

  /** Counts something as started until it settles. Its own outcome is left to whoever awaits it. */
  const count = (work: Started): void => {
    started.add(work);
    const done = () => void started.delete(work);
    // Promise.prototype.then, so that counting a lazy query never sends it.
    Promise.prototype.then.call(work, done, done);
  };

  /**
   * A query made through this transaction, as it will be sent: counted when started, refused once the call is over.
   * It counts as settled when postgres.js calls its `resolve` or `reject`, or for a COPY, when the stream
   * it resolves with has finished. Its own promise isn't enough: a cursor read with `for await` replaces both and never settles it,
   * and a COPY query's promise settles when the stream is handed over, before the COPY ends.
   */
  const guardQuery = <T>(made: T): T => {
    if (!isLazyQuery(made)) return made;
    const query: LazyQuery = made;
    const handle = query.handle.bind(query);
    query.handle = () => {
      if (query.executed) return;
      if (closed) {
        query.executed = true;
        // Handled here as well, so that a query nobody waits for doesn't become an unhandled rejection.
        Promise.prototype.catch.call(query, () => {});
        query.reject(new CallOverError());
        return;
      }
      let settle!: () => void;
      count(new Promise<void>((resolve) => (settle = resolve)));
      for (const key of ['resolve', 'reject'] as const) {
        let current = query[key];
        const watched = function (this: unknown, value: unknown) {
          if (key === 'resolve' && value instanceof Stream) finished(value as unknown as NodeJS.ReadWriteStream, () => settle());
          else settle();
          return current.call(query, value);
        };
        Object.defineProperty(query, key, { configurable: true, get: () => watched, set: (next) => (current = next) });
      }
      handle();
    };
    return made;
  };

  /** A refusal nobody need wait for. */
  const refused = (): Promise<never> => {
    const refusal = Promise.reject(new CallOverError());
    refusal.catch(() => {});
    return refusal;
  };

  /** Runs `start` unless the call is over, counting what it gives back. */
  const ifOpen = <T>(start: () => T): T => {
    if (closed) return refused() as T;
    const result = start();
    if (result instanceof Promise) count(result);
    return result;
  };

  const wrap = (inner: TransactionSql): TransactionSql => {
    const scoped = (fn: (sql: TransactionSql) => unknown) => (sql: TransactionSql) => fn(wrap(sql));
    // `savepoint` and `begin` take an optional name or mode before the function, or are used as a tag.
    const nested = (method: 'savepoint' | 'begin') =>
      (...args: unknown[]) => {
        const first = args[0] as { raw?: unknown } | undefined;
        if (first && Array.isArray(first.raw)) return (wrapped[method] as (fn: (sql: TransactionSql) => unknown) => unknown)((sql) => (sql as unknown as (...a: unknown[]) => unknown)(...args));
        const fn = args.pop() as (sql: TransactionSql) => unknown;
        return ifOpen(() => (inner[method] as (...a: unknown[]) => unknown)(...args, scoped(fn)));
      };
    const overrides: Record<PropertyKey, unknown> = {
      unsafe: (...args: unknown[]) => guardQuery((inner.unsafe as (...a: unknown[]) => unknown)(...args)),
      file: (...args: unknown[]) => guardQuery((inner.file as (...a: unknown[]) => unknown)(...args)),
      batch: (...args: unknown[]) => guardQuery((inner as unknown as { batch: (...a: unknown[]) => unknown }).batch(...args)),
      // postgres.js's own `notify` would send its query past this wrapper. Like it, this sends at once.
      notify: (channel: string, payload: unknown) => wrapped`select pg_notify(${channel}, ${String(payload)})`.execute(),
      savepoint: nested('savepoint'),
      begin: nested('begin'),
      rollback: () => ifOpen(() => inner.rollback()),
    };
    const wrapped: TransactionSql = new Proxy(inner, {
      apply: (target, self, args) => guardQuery(Reflect.apply(target as unknown as (...a: unknown[]) => unknown, self, args)),
      get: (target, key, receiver) => (Object.hasOwn(overrides, key) && key in target ? overrides[key] : Reflect.get(target, key, receiver)),
    });
    return wrapped;
  };

  return {
    tx: wrap(tx),
    async close() {
      closed = true;
      // A query that settles may have been the last thing holding up another, so this looks again until none is left.
      while (started.size > 0) await Promise.allSettled([...started]);
    },
  };
}
