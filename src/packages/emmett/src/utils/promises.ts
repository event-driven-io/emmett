import { Scheduler, startTimer } from './scheduler';

export type MaybePromise<T> = T | PromiseLike<T>;

export const delay = (ms: number): Promise<void> => {
  return new Promise((resolve) => setTimeout(resolve, ms));
};

/**
 * Waits, but gives up the moment the signal aborts, so a source sitting on its
 * polling delay tears down as promptly as one mid-read.
 */
export const delayOrAbort = (
  ms: number,
  signal: AbortSignal,
  options?: { unref?: boolean; scheduler?: Scheduler },
): Promise<void> =>
  new Promise<void>((resolve) => {
    if (signal.aborted || ms <= 0) {
      resolve();
      return;
    }

    const delayed = () => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    };

    const wait = options?.scheduler
      ? options.scheduler.schedule(delayed, ms, { unref: options.unref })
      : startTimer(delayed, ms, { unref: options?.unref });

    const onAbort = () => {
      wait.cancel();
      resolve();
    };

    signal.addEventListener('abort', onAbort, { once: true });
  });

export const Aborted = Symbol('Aborted');

export const TimedOut = Symbol('TimedOut');

/**
 * Races one promise against a timeout scheduled on the given scheduler.
 * Cancels the timer as soon as the promise settles.
 *
 * @param promise Promise to wait for.
 * @param ms Timeout in milliseconds. When `undefined`, awaits `promise` with no timeout.
 * @param scheduler Scheduler for the timeout timer. Defaults to `Scheduler.system`.
 * @returns The resolved value of `promise`, or {@link TimedOut} when the timeout elapses first.
 */
export const orTimeout = <T>(
  promise: Promise<T>,
  ms: number | undefined,
  scheduler: Scheduler = Scheduler.system,
): Promise<T | typeof TimedOut> => {
  if (ms === undefined) return promise;

  return new Promise((resolve, reject) => {
    const timer = scheduler.schedule(() => resolve(TimedOut), ms);
    promise.finally(() => timer.cancel()).then(resolve, reject);
  });
};

/**
 * Races one promise against the signal. The abort listener is dropped once the
 * promise settles, so nothing outlives the race and holds on to its result.
 */
export const orAborted = <T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T | typeof Aborted> => {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.resolve(Aborted);

  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(Aborted);

    signal.addEventListener('abort', onAbort, { once: true });
    promise
      .finally(() => signal.removeEventListener('abort', onAbort))
      .then(resolve, reject);
  });
};

export type AsyncAwaiter<T = void> = {
  wait: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  reject: (reason?: any) => void;
  reset: () => void;
};

// TODO: Remove this after migrating to Node 22
export const asyncAwaiter = <T = void>(): AsyncAwaiter<T> => {
  const result: AsyncAwaiter<T> = {} as AsyncAwaiter<T>;

  (result.reset = () => {
    result.wait = new Promise<T>((res, rej) => {
      result.resolve = res;
      result.reject = rej;
    });
    void result.wait.catch(() => {
      // Prevent Node.js unhandled rejection warnings for deferred promises
      // that may be rejected before a consumer attaches a handler.
      // See: https://nodejs.org/api/process.html#event-unhandledrejection
    });
  })();

  return result;
};
