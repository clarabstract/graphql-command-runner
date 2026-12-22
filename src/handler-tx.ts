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

  /** A query made through this transaction, as it will be sent: counted when started, refused once the call is over. */
  const guardQuery = <T>(made: T): T => {
    if (!isLazyQuery(made)) return made;
    const query = made;
    const handle = query.handle.bind(query);
    query.handle = () => {
      if (query.executed) return;
      if (closed) {
        query.executed = true;
        query.reject(new CallOverError());
        return;
      }
      count(query);
      handle();
    };
    return query;
  };

  /** Runs `start` unless the call is over, counting what it gives back. */
  const ifOpen = <T>(start: () => T): T => {
    if (closed) return Promise.reject(new CallOverError()) as T;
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
      // postgres.js's own `notify` would send its query past this wrapper.
      notify: (channel: string, payload: unknown) => wrapped`select pg_notify(${channel}, ${String(payload)})`,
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
