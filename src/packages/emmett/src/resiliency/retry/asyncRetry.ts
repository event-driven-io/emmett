import { operation, type WrapOptions } from './retry';
import type { RetryOperationContext } from './retryOperation';
import { Scheduler } from '../../utils/scheduler';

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
 * Decides after each failed attempt whether to retry, and waits before the next one.
 */
export type RetryPolicy = {
  /**
   * Starts counting retries and `maxRetryTime` again. Call it when an attempt succeeded.
   */
  succeeded: () => void;
  /**
   * Waits before the next attempt, or throws when it must not be retried.
   *
   * @param err Error of the failed attempt.
   * @returns Promise that resolves when the next attempt can start. It rejects with the most frequent error when the retries ran out or `maxRetryTime` passed, and with `err` when the signal was aborted.
   */
  waitOrThrow: (err: unknown) => Promise<void>;
};

/**
 * Creates a retry policy for loops that `asyncRetry` does not fit, for example one that keeps reading messages and starts counting failures again after each message.
 *
 * @param opts Retry options, read as `asyncRetry` reads them. An option set to `undefined` uses its default value.
 * @param context Clock and scheduler for the waits, and a signal that ends a wait at once.
 * @returns Policy to call after each failed attempt.
 */
export const retryPolicy = <TErr = unknown>(
  opts?: AsyncRetryOptions<TErr> | number[],
  context?: AsyncRetryContext,
): RetryPolicy => {
  const signal = context?.signal;
  const options = (
    Array.isArray(opts)
      ? opts
      : Object.fromEntries(
          Object.entries(opts ?? {}).filter(([, value]) => value !== undefined),
        )
  ) as AsyncRetryOptions<TErr>;

  // Default `randomize` to true
  if (!('randomize' in options)) {
    options.randomize = true;
  }

  const op = operation(options, context);
  let failing = false;
  let nextAttempt: (() => void) | undefined;

  op.attempt(() => nextAttempt?.());

  return {
    succeeded: () => {
      if (!failing) return;
      failing = false;
      op.reset();
    },
    waitOrThrow: async (err) => {
      if (signal?.aborted) throw err;

      if (!op.retry(err as Error)) throw op.mainError() ?? err;

      failing = true;
      if (options.onRetry) {
        options.onRetry(err as TErr, op.attempts());
      }

      const aborted = await new Promise<boolean>((resolve) => {
        const onAbort = () => {
          op.stop();
          resolve(true);
        };
        nextAttempt = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve(false);
        };

        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      });

      if (aborted) throw err;
    },
  };
};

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
    resolve: (value: TRet) => void,
    reject: (reason?: unknown) => void,
  ) => {
    const retry = retryPolicy(opts, context);

    // We allow the user to abort retrying
    // this makes sense in the cases where
    // knowledge is obtained that retrying
    // would be futile (e.g.: auth errors)

    const bail = (err: TErr) => {
      reject(err || new Error('Aborted'));
    };

    const scheduler = context?.scheduler ?? Scheduler.system;

    const runAttempts = async () => {
      for (let num = 1; ; num++) {
        try {
          resolve(await scheduler.whileBusy(() => fn(bail, num)));
          return;
        } catch (err) {
          if ((err as { bail?: unknown }).bail) {
            bail(err as TErr);
            return;
          }

          await retry.waitOrThrow(err);
        }
      }
    };

    runAttempts().catch(reject);
  };

  return new Promise(run);
};
