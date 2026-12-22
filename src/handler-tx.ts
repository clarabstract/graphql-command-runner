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
import { Readable, Writable, finished } from 'node:stream';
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
   * every query it started before has settled, however it settled: `true`
   * then, or `false` if some were still unsettled after `limitMs`.
   */
  close(limitMs: number): Promise<boolean>;
  /**
   * Asks Postgres to cancel every query the handler sent that is still unsettled, by cancel requests, which
   * need no connection slot. Resolves when they are sent, or after `limitMs`.
   */
  cancelRunning(limitMs: number): Promise<void>;
}

type Started = PromiseLike<unknown>;

/** A postgres.js query: a promise that sends itself when `handle` is first called. */
interface LazyQuery extends Promise<unknown> {
  handle(): void;
  cancel(): Promise<unknown>;
  resolve(value: unknown): void;
  reject(error: unknown): void;
  executed: boolean;
}

const isLazyQuery = (value: unknown): value is LazyQuery =>
  value instanceof Promise && typeof (value as Partial<LazyQuery>).handle === 'function' && typeof (value as Partial<LazyQuery>).reject === 'function';

export function handlerTransaction(tx: TransactionSql): HandlerTransaction {
  let closed = false;
  const started = new Set<Started>();
  /** The queries among them, while unsettled. */
  const running = new Set<LazyQuery>();
  /** COPY TO STDOUT streams handed to the handler. */
  const readables = new Set<Readable>();

  /** Counts something as started until it settles. Its own outcome is left to whoever awaits it. */
  const count = (work: Started): void => {
    started.add(work);
    const done = () => void started.delete(work);
    // Promise.prototype.then, so that counting a lazy query never sends it.
    Promise.prototype.then.call(work, done, done);
  };

  /**
   * A query made through this transaction, as it will be sent: counted when started, refused once the call is over.
   * It counts as settled when postgres.js calls its `resolve` or `reject`, or for a COPY FROM STDIN, when the
   * stream it resolves with has finished. Its own promise isn't enough: a cursor read with `for await` replaces both and never settles it,
   * and a COPY query's promise settles when the stream is handed over, before the COPY ends.
   */
  const guardQuery = <T>(made: T, isOpen: () => boolean): T => {
    if (!isLazyQuery(made)) return made;
    const query: LazyQuery = made;
    const handle = query.handle.bind(query);
    query.handle = () => {
      if (query.executed) return;
      if (!isOpen()) {
        query.executed = true;
        // Handled here as well, so that a query nobody waits for doesn't become an unhandled rejection.
        Promise.prototype.catch.call(query, () => {});
        query.reject(new CallOverError());
        return;
      }
      let settle!: () => void;
      const settled = new Promise<void>((resolve) => (settle = resolve));
      count(settled);
      running.add(query);
      void settled.then(() => running.delete(query));
      for (const key of ['resolve', 'reject'] as const) {
        let current = query[key];
        const watched = function (this: unknown, value: unknown) {
          // A COPY FROM STDIN is over when the handler ends its stream. A COPY TO STDOUT counts as settled
          // when its stream is handed over; what happens to the stream is up to `close`.
          if (key === 'resolve' && value instanceof Writable) finished(value, () => settle());
          else if (key === 'resolve' && value instanceof Readable) {
            // An error postgres.js destroys it with before anyone listens isn't an uncaught exception.
            value.on('error', () => {});
            // Handed over after the handler settled, nobody can be reading it.
            if (closed) dropStream(value);
            else readables.add(value);
            settle();
          } else settle();
          return current.call(query, value);
        };
        Object.defineProperty(query, key, { configurable: true, get: () => watched, set: (next) => (current = next) });
      }
      handle();
    };
    return made;
  };

  /**
   * Destroys a COPY TO STDOUT stream nobody is reading, so that postgres.js discards the rest. A stream
   * destroyed with an error tells only the listeners it has at that moment, so this also tells an 'error'
   * listener added later, ends a later `pipe` with the error, and gives `read` nothing.
   */
  const dropStream = (stream: Readable): void => {
    const error = new CallOverError();
    stream.destroy(error);
    for (const name of ['on', 'addListener', 'once', 'prependListener', 'prependOnceListener'] as const) {
      const add = stream[name].bind(stream) as (event: string | symbol, listener: (...args: unknown[]) => void) => Readable;
      (stream as unknown as Record<string, unknown>)[name] = (event: string | symbol, listener: (...args: unknown[]) => void) => {
        add(event, listener);
        if (event === 'error') queueMicrotask(() => listener.call(stream, error));
        return stream;
      };
    }
    stream.read = () => null;
    stream.pipe = (<T extends NodeJS.WritableStream>(destination: T): T => {
      (destination as unknown as { destroy?: (error: Error) => void }).destroy?.(error);
      return destination;
    }) as Readable['pipe'];
  };

  /** A refusal nobody need wait for. */
  const refused = (): Promise<never> => {
    const refusal = Promise.reject(new CallOverError());
    refusal.catch(() => {});
    return refusal;
  };

  /** Runs `start` unless the call is over, counting what it gives back. */
  const ifOpen = <T>(start: () => T, isOpen: () => boolean): T => {
    if (!isOpen()) return refused() as T;
    const result = start();
    if (result instanceof Promise) count(result);
    return result;
  };

  /**
   * `inner`, refusing queries once `isOpen` says no. That is once the call is over, for the handler's own `tx`.
   * A savepoint started before then is part of the handler's work, even though postgres.js calls its function
   * only once the SAVEPOINT is done: the `sql` that function gets stays open until the savepoint settles.
   */
  const wrap = (inner: TransactionSql, isOpen: () => boolean): TransactionSql => {
    // `savepoint` and `begin` take an optional name or mode before the function, or are used as a tag.
    const nested = (method: 'savepoint' | 'begin') =>
      (...args: unknown[]) => {
        const first = args[0] as { raw?: unknown } | undefined;
        if (first && Array.isArray(first.raw)) return (wrapped[method] as (fn: (sql: TransactionSql) => unknown) => unknown)((sql) => (sql as unknown as (...a: unknown[]) => unknown)(...args));
        const fn = args.pop() as (sql: TransactionSql) => unknown;
        return ifOpen(() => {
          let running = true;
          const started = (inner[method] as (...a: unknown[]) => Promise<unknown>)(...args, (sql: TransactionSql) => fn(wrap(sql, () => running)));
          const over = () => void (running = false);
          Promise.prototype.then.call(started, over, over);
          return started;
        }, isOpen);
      };
    const overrides: Record<PropertyKey, unknown> = {
      unsafe: (...args: unknown[]) => guardQuery((inner.unsafe as (...a: unknown[]) => unknown)(...args), isOpen),
      file: (...args: unknown[]) => guardQuery((inner.file as (...a: unknown[]) => unknown)(...args), isOpen),
      batch: (...args: unknown[]) => guardQuery((inner as unknown as { batch: (...a: unknown[]) => unknown }).batch(...args), isOpen),
      // postgres.js's own `notify` would send its query past this wrapper. Like it, this sends at once.
      notify: (channel: string, payload: unknown) => wrapped`select pg_notify(${channel}, ${String(payload)})`.execute(),
      savepoint: nested('savepoint'),
      begin: nested('begin'),
      rollback: () => ifOpen(() => inner.rollback(), isOpen),
    };
    const wrapped: TransactionSql = new Proxy(inner, {
      apply: (target, self, args) => guardQuery(Reflect.apply(target as unknown as (...a: unknown[]) => unknown, self, args), isOpen),
      get: (target, key, receiver) => (Object.hasOwn(overrides, key) && key in target ? overrides[key] : Reflect.get(target, key, receiver)),
    });
    return wrapped;
  };

  return {
    tx: wrap(tx, () => !closed),
    async cancelRunning(limitMs) {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, limitMs)));
      const sent = Promise.allSettled([...running].map((query) => Promise.resolve().then(() => query.cancel())));
      await Promise.race([sent, late]);
      clearTimeout(timer);
    },
    async close(limitMs) {
      closed = true;
      // A COPY TO STDOUT the handler never started reading would block what follows it once its buffers fill.
      // Destroying it makes postgres.js discard the rest, and a reader that comes later fails instead of
      // getting part of it. One the handler is reading is waited for, like a query.
      // The server may still be producing a dropped COPY; what follows it on the connection waits for that.
      for (const stream of readables) {
        if (stream.readableEnded || stream.destroyed) continue;
        if (stream.readableFlowing === null) dropStream(stream);
        else count(new Promise<void>((resolve) => finished(stream, () => resolve())));
      }
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<false>((resolve) => (timer = setTimeout(resolve, limitMs, false)));
      try {
        // A query that settles may have been the last thing holding up another, so this looks again until none is left.
        while (started.size > 0) {
          if ((await Promise.race([Promise.allSettled([...started]), late])) === false) return false;
        }
        return true;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
