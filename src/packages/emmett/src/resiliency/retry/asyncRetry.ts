import { operation, type WrapOptions } from './retry';
import type { RetryOperationContext } from './retryOperation';

/**
 * Why `asyncRetry` stopped retrying a failed operation.
 */
export type AsyncRetryStopReason =
  'aborted' | 'not_retryable' | 'attempts_exhausted';

/**
 * Details passed to `onStop` when `asyncRetry` stops retrying.
 *
 * @property attempt Number of the last attempt (starting at `1`).
 * @property reason Why retrying stopped.
 * @property error Error from the last attempt, or `undefined` when retrying stopped on a rejected result.
 */
export type AsyncRetryStopInfo = {
  readonly attempt: number;
  readonly reason: AsyncRetryStopReason;
  readonly error: unknown;
};

/**
 * Outcome returned by `asyncRetryResult` once retrying finishes without throwing.
 */
export type AsyncRetryOutcome<T, TErr = unknown> =
  | {
      readonly ok: true;
      readonly result: T;
      readonly attempts: number;
      readonly stopReason?: 'aborted' | 'attempts_exhausted';
    }
  | {
      readonly ok: false;
      readonly error: TErr;
      readonly attempts: number;
      readonly stopReason: AsyncRetryStopReason;
    };

/**
 * Backoff and retry-notification options shared by `retryPolicy` and `asyncRetry`.
 */
export interface RetryPolicyOptions<TErr = unknown> extends Omit<
  WrapOptions,
  'randomize'
> {
  /**
   * Called before waiting for the next attempt. Receives the error that triggered the retry (or `undefined` when retrying on a rejected result) and the attempt number that failed.
   */
  onRetry?: ((e: TErr, attempt: number) => unknown) | undefined;
  /**
   * Randomizes the timeouts by multiplying a factor between 1-2.
   * @default true
   */
  randomize?: boolean | undefined;
}

/**
 * Options for `asyncRetry` and `asyncRetryResult`.
 */
export interface AsyncRetryOptions<T = unknown, TErr = unknown> extends Omit<
  RetryPolicyOptions<TErr>,
  'onRetry'
> {
  /**
   * Called before waiting for the next attempt. Receives the error that triggered the retry (or `undefined` when retrying on a rejected result), the failed attempt number, and the rejected result when retrying on a result.
   */
  onRetry?: ((e: TErr, attempt: number, result?: T) => unknown) | undefined;
  /**
   * Decides whether a resolved result should trigger another attempt.
   */
  shouldRetryResult?: (result: T) => boolean;
  /**
   * Decides whether a thrown error should be retried. Defaults to retrying every error.
   */
  shouldRetryError?: (error?: unknown) => boolean;
  /**
   * Called once when `asyncRetry` stops retrying a failure or a rejected result.
   */
  onStop?: (info: AsyncRetryStopInfo) => unknown;
}

/**
 * Retry options that run the operation once without retrying.
 */
export const NoRetries: AsyncRetryOptions = { retries: 0 };

/**
 * Where `asyncRetry` and `retryPolicy` read the time and wait between attempts, and what stops them.
 *
 * @property clock Clock for `maxRetryTime`. Defaults to the system clock.
 * @property scheduler Scheduler for the waits between attempts. Defaults to `Scheduler.system`. Pass `Scheduler.fixed` in tests to move time explicitly.
 * @property signal Ends the wait between attempts at once when aborted, and stops retrying.
 */
export type AsyncRetryContext = RetryOperationContext & {
  signal?: AbortSignal | undefined;
};

/**
 * Operation passed to `asyncRetry`.
 *
 * @param attempt The 1-based attempt number.
 * @param bail Call with an error to stop retrying after this attempt.
 */
export type RetryFunction<TRet, TErr = unknown> = (
  attempt: number,
  bail: (e: TErr) => void,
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
   * Waits before the next attempt without recording an error.
   *
   * @param onRetry Optional callback invoked before waiting instead of the policy's configured `onRetry`.
   * @returns `true` when the next attempt can start, or `false` when retries ran out, `maxRetryTime` passed, or the signal was aborted.
   */
  wait: (onRetry?: (attempt: number) => unknown) => Promise<boolean>;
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
  opts?: RetryPolicyOptions<TErr> | number[],
  context?: AsyncRetryContext,
): RetryPolicy => {
  const signal = context?.signal;
  const options = (
    Array.isArray(opts)
      ? opts
      : Object.fromEntries(
          Object.entries(opts ?? {}).filter(([, value]) => value !== undefined),
        )
  ) as RetryPolicyOptions<TErr>;

  if (!Array.isArray(options) && !('randomize' in options)) {
    options.randomize = true;
  }

  const op = operation(options, context);
  let failing = false;
  let nextAttempt: (() => void) | undefined;

  op.attempt(() => nextAttempt?.());

  const waitForNextAttempt = (): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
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

  return {
    succeeded: () => {
      if (!failing) return;
      failing = false;
      op.reset();
    },
    wait: async (onRetry?: (attempt: number) => unknown): Promise<boolean> => {
      if (signal?.aborted) return false;
      if (!op.scheduleNext()) return false;

      failing = true;
      if (onRetry) {
        onRetry(op.attempts());
      } else if (!Array.isArray(options) && options.onRetry) {
        options.onRetry(undefined as TErr, op.attempts());
      }

      return !(await waitForNextAttempt());
    },
    waitOrThrow: async (err) => {
      if (signal?.aborted) throw err;

      if (!op.retry(err as Error)) throw op.mainError() ?? err;

      failing = true;
      if (!Array.isArray(options) && options.onRetry) {
        options.onRetry(err as TErr, op.attempts());
      }

      if (await waitForNextAttempt()) throw err;
    },
  };
};

/**
 * Runs an operation and retries it while it throws, or while `shouldRetryResult` returns true, returning the final outcome without throwing.
 *
 * @param fn Operation to run. Receives the 1-based attempt number and an optional `bail` function to stop retrying.
 * @param opts Retry options. An option set to `undefined` uses its default value. Without options, or with `retries: 0`, the operation runs once.
 * @param context Clock and scheduler for the waits between attempts, and a signal that stops retrying.
 * @returns Structured outcome containing the final result or error, total attempts made, and why retrying stopped when applicable.
 */
export const asyncRetryResult = async <TRet, TErr = unknown>(
  fn: RetryFunction<TRet, TErr>,
  opts?: AsyncRetryOptions<TRet, TErr>,
  context?: AsyncRetryContext,
): Promise<AsyncRetryOutcome<TRet, TErr>> => {
  const signal = context?.signal;
  const policy =
    opts === undefined || opts.retries === 0
      ? undefined
      : retryPolicy(opts, context);

  for (let attempt = 1; ; attempt++) {
    let bailed = false;
    let bailError: unknown;
    const bail = (error: TErr) => {
      bailed = true;
      bailError = error;
    };

    let result: TRet;
    try {
      result = await fn(attempt, bail);
    } catch (error) {
      const stopError = bailed ? bailError : error;

      if (signal?.aborted) {
        opts?.onStop?.({ attempt, reason: 'aborted', error: stopError });
        return {
          ok: false,
          error: stopError as TErr,
          attempts: attempt,
          stopReason: 'aborted',
        };
      }

      if (
        bailed ||
        (opts?.shouldRetryError && !opts.shouldRetryError(stopError))
      ) {
        opts?.onStop?.({ attempt, reason: 'not_retryable', error: stopError });
        return {
          ok: false,
          error: stopError as TErr,
          attempts: attempt,
          stopReason: 'not_retryable',
        };
      }

      if (!policy) {
        opts?.onStop?.({
          attempt,
          reason: 'attempts_exhausted',
          error: stopError,
        });
        return {
          ok: false,
          error: stopError as TErr,
          attempts: attempt,
          stopReason: 'attempts_exhausted',
        };
      }

      try {
        await policy.waitOrThrow(stopError);
      } catch (finalError) {
        const stopReason = signal?.aborted ? 'aborted' : 'attempts_exhausted';
        opts?.onStop?.({ attempt, reason: stopReason, error: finalError });
        return {
          ok: false,
          error: finalError as TErr,
          attempts: attempt,
          stopReason,
        };
      }

      continue;
    }

    if (bailed) {
      opts?.onStop?.({ attempt, reason: 'not_retryable', error: bailError });
      return {
        ok: false,
        error: bailError as TErr,
        attempts: attempt,
        stopReason: 'not_retryable',
      };
    }

    if (!opts?.shouldRetryResult?.(result)) {
      return { ok: true, result, attempts: attempt };
    }

    if (
      !policy ||
      !(await policy.wait((retryAttempt) =>
        opts.onRetry?.(undefined as TErr, retryAttempt, result),
      ))
    ) {
      const stopReason = signal?.aborted ? 'aborted' : 'attempts_exhausted';
      opts.onStop?.({ attempt, reason: stopReason, error: undefined });
      return { ok: true, result, attempts: attempt, stopReason };
    }
  }
};

/**
 * Runs an operation and retries it while it throws, or while `shouldRetryResult` returns true.
 *
 * @param fn Operation to run. Receives the 1-based attempt number and an optional `bail` function to stop retrying.
 * @param opts Retry options. An option set to `undefined` uses its default value. Without options, or with `retries: 0`, the operation runs once.
 * @param context Clock and scheduler for the waits between attempts, and a signal that stops retrying.
 * @returns Result of the first attempt that is not retried, or the last result if `shouldRetryResult` still rejects it when retrying stops.
 */
export const asyncRetry = async <TRet, TErr = unknown>(
  fn: RetryFunction<TRet, TErr>,
  opts?: AsyncRetryOptions<TRet, TErr>,
  context?: AsyncRetryContext,
): Promise<TRet> => {
  const outcome = await asyncRetryResult(fn, opts, context);

  if (!outcome.ok) throw outcome.error as Error;

  return outcome.result;
};
