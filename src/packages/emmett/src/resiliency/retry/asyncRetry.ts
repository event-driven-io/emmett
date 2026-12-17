import { operation, type WrapOptions } from './retry';
import type { RetryOperationContext } from './retryOperation';

export interface AsyncRetryOptions<TErr = unknown> extends Omit<
  WrapOptions,
  'randomize'
> {
  /**
   * An optional function that is invoked after a new retry is performed. It's passed the
   * `Error` that triggered it as a parameter.
   */
  onRetry?: ((e: TErr, attempt: number) => unknown) | undefined;
  /**
   * Randomizes the timeouts by multiplying a factor between 1-2.
   * @default true
   */
  randomize?: boolean | undefined;
}

export type AsyncRetryContext = RetryOperationContext & {
  signal?: AbortSignal | undefined;
};

/**
 * @param bail A function you can invoke to abort the retrying (bail).
 * @param attempt The attempt number. The absolute first attempt (before any retries) is `1`.
 */
export type RetryFunction<TRet, TErr = unknown> = (
  bail: (e: TErr) => void,
  attempt: number,
) => TRet | Promise<TRet>;

/**
 * Retrying made simple, easy, and async.
 *
 * @example
 * await asyncRetry(
 *   async (bail) => {
 *     // if anything throws, we retry
 *     const res = await fetch('https://google.com');
 *
 *     if (403 === res.status) {
 *       // don't retry upon 403
 *       bail(new Error('Unauthorized'));
 *       return;
 *     }
 *
 *     const data = await res.text();
 *     return data.substr(0, 500);
 *   },
 *   {
 *     retries: 5,
 *   }
 * );
 */
export const asyncRetry = <TRet, TErr = unknown>(
  fn: RetryFunction<TRet, TErr>,
  opts?: AsyncRetryOptions<TErr> | number[],
  context?: AsyncRetryContext,
): Promise<TRet> => {
  const run = (
    resolveRun: (value: TRet) => void,
    rejectRun: (reason?: unknown) => void,
  ) => {
    const signal = context?.signal;
    let waiting = false;
    let lastError: unknown;

    const onAbort = () => {
      if (!waiting) return;
      op.stop();
      reject(lastError);
    };
    signal?.addEventListener('abort', onAbort);

    const resolve = (value: TRet) => {
      signal?.removeEventListener('abort', onAbort);
      resolveRun(value);
    };
    const reject = (reason?: unknown) => {
      signal?.removeEventListener('abort', onAbort);
      rejectRun(reason);
    };

    const options = (opts || {}) as AsyncRetryOptions<TErr>;

    // Default `randomize` to true
    if (!('randomize' in options)) {
      options.randomize = true;
    }

    const op = operation(options, context);

    // We allow the user to abort retrying
    // this makes sense in the cases where
    // knowledge is obtained that retrying
    // would be futile (e.g.: auth errors)

    const bail = (err: TErr) => {
      reject(err || new Error('Aborted'));
    };

    const onError = (err: unknown, num: number) => {
      if ((err as { bail?: unknown }).bail) {
        bail(err as TErr);
        return;
      }

      if (signal?.aborted) {
        reject(err);
        return;
      }

      if (!op.retry(err as Error)) {
        reject(op.mainError());
        return;
      }

      waiting = true;
      lastError = err;
      if (options.onRetry) {
        options.onRetry(err as TErr, num);
      }
    };

    const runAttempt = (num: number) => {
      waiting = false;
      let val: TRet | Promise<TRet>;

      try {
        val = fn(bail, num);
      } catch (err) {
        onError(err, num);
        return;
      }

      Promise.resolve(val)
        .then(resolve)
        .catch((err: unknown) => {
          onError(err, num);
        });
    };

    op.attempt(runAttempt);
  };

  return new Promise(run);
};
