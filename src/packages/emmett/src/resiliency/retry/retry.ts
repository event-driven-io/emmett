import { EmmettError } from '../../errors';
import { JSONSerializer } from '../../serialization';
import {
  asyncRetry as retry,
  type AsyncRetryContext as RetryContext,
  type AsyncRetryOptions as RetryOptions,
} from './asyncRetry';
import {
  retryOperation,
  type RetryOperation,
  type RetryOperationContext,
} from './retryOperation';

export interface CreateTimeoutOptions {
  /**
   * The exponential factor to use.
   * @default 2
   */
  factor?: number | undefined;
  /**
   * The number of milliseconds before starting the first retry.
   * @default 1000
   */
  minTimeout?: number | undefined;
  /**
   * The maximum number of milliseconds between two retries.
   * @default Infinity
   */
  maxTimeout?: number | undefined;
  /**
   * Randomizes the timeouts by multiplying a factor between 1-2.
   * @default false
   */
  randomize?: boolean | undefined;
}

export interface TimeoutsOptions extends CreateTimeoutOptions {
  /**
   * The maximum amount of times to retry the operation.
   * @default 10
   */
  retries?: number | undefined;
}

export interface WrapOptions extends TimeoutsOptions {
  /**
   * Whether to retry forever.
   * @default false
   */
  forever?: boolean | undefined;
  /**
   * Whether to [unref](https://nodejs.org/api/timers.html#timers_unref) the setTimeout's.
   * @default false
   */
  unref?: boolean | undefined;
  /**
   * The maximum time (in milliseconds) that the retried operation is allowed to run.
   * @default Infinity
   */
  maxRetryTime?: number | undefined;
}

export type OperationOptions = WrapOptions | number[];

/**
 * Create a new RetryOperation object.
 *
 * @param [options.retries=10] The maximum amount of times to retry the operation.
 * @param [options.factor=2] The exponential factor to use.
 * @param [options.minTimeout=1000] The number of milliseconds before starting the first retry.
 * @param [options.maxTimeout=Infinity] The maximum number of milliseconds between two retries.
 * @param [options.randomize=false] Randomizes the timeouts by multiplying a factor between 1-2.
 * @param [options.forever=false] Wether to retry forever.
 * @param [options.unref=false] Wether to unref the setTimeout's.
 * @param context Clock and scheduler the operation uses for its waits.
 */
export const operation = (
  options?: OperationOptions,
  context?: RetryOperationContext,
): RetryOperation => {
  const timeoutValues = timeouts(options);
  const wrapOptions = options as WrapOptions | undefined;
  return retryOperation(
    timeoutValues,
    {
      forever:
        wrapOptions &&
        (wrapOptions.forever || wrapOptions.retries === Infinity),
      unref: wrapOptions && wrapOptions.unref,
      maxRetryTime: wrapOptions && wrapOptions.maxRetryTime,
    },
    context,
  );
};

/** Get an array with timeouts and their return values in milliseconds. */
export const timeouts = (options?: TimeoutsOptions | number[]): number[] => {
  if (options instanceof Array) {
    return [...options];
  }

  const opts: Required<TimeoutsOptions> = {
    retries: 10,
    factor: 2,
    minTimeout: 1 * 1000,
    maxTimeout: Infinity,
    randomize: false,
    ...options,
  };

  if (opts.minTimeout > opts.maxTimeout) {
    throw new Error('minTimeout is greater than maxTimeout');
  }

  const timeoutValues: number[] = [];
  let i = 0;
  for (; i < opts.retries; i++) {
    timeoutValues.push(createTimeout(i, opts));
  }

  if (options && (options as WrapOptions).forever && !timeoutValues.length) {
    timeoutValues.push(createTimeout(i, opts));
  }

  // sort the array numerically ascending
  timeoutValues.sort((a, b) => a - b);

  return timeoutValues;
};

/**
 * Create a new timeout (in milliseconds) based on the given parameters.
 *
 * @param attempt  Representing for which retry the timeout should be calculated.
 * @return timeout
 */
export const createTimeout = (
  attempt: number,
  options?: CreateTimeoutOptions,
): number => {
  const opts = options as CreateTimeoutOptions;
  const random = opts.randomize ? Math.random() + 1 : 1;

  let timeout = Math.round(
    random * Math.max(opts.minTimeout!, 1) * Math.pow(opts.factor!, attempt),
  );
  timeout = Math.min(timeout, opts.maxTimeout!);

  return timeout;
};

type WrappedMethod = ((...args: unknown[]) => void) & {
  options?: WrapOptions | null;
};

/**
 * Wrap all functions of the object with retry.
 *
 * @param object The object to be wrapped
 * @param methods Methods which need to be wrapped
 */
export function wrap(object: object, methods?: string[]): void;
export function wrap(
  object: object,
  options?: WrapOptions | null,
  methods?: string[],
): void;
export function wrap(
  object: object,
  options?: WrapOptions | string[] | null,
  methods?: string[],
): void {
  const obj = object as Record<string, unknown>;

  if (options instanceof Array) {
    methods = options;
    options = null;
  }

  if (!methods) {
    methods = [];
    for (const key in obj) {
      if (typeof obj[key] === 'function') {
        methods.push(key);
      }
    }
  }

  for (let i = 0; i < methods.length; i++) {
    const method = methods[i]!;
    const original = obj[method] as (...args: unknown[]) => void;

    const wrapped: WrappedMethod = function retryWrapper(
      original: (...args: unknown[]) => void,
      ...rest: unknown[]
    ) {
      const op = operation(options ?? undefined);
      const args = rest;
      const callback = args.pop() as (...args: unknown[]) => void;

      args.push(function (this: unknown, ...callbackArgs: unknown[]) {
        const err = callbackArgs[0] as Error | undefined;
        if (op.retry(err)) {
          return;
        }
        if (err) {
          callbackArgs[0] = op.mainError();
        }
        callback.apply(this, callbackArgs);
      });

      op.attempt(function () {
        original.apply(obj, args);
      });
    }.bind(obj, original);
    wrapped.options = options;
    obj[method] = wrapped;
  }
}

export type AsyncRetryOptions<T = unknown> = RetryOptions & {
  shouldRetryResult?: (result: T) => boolean;
  shouldRetryError?: (error?: unknown) => boolean;
};

export const NoRetries: AsyncRetryOptions = { retries: 0 };

/**
 * Where `asyncRetry` reads the time and waits between attempts, and what stops it.
 *
 * @property clock Clock for `maxRetryTime`. Defaults to the system clock.
 * @property scheduler Scheduler for the waits between attempts. Defaults to `Scheduler.system`. Pass `Scheduler.fixed` in tests to move time explicitly.
 * @property signal Ends the wait between attempts at once when aborted, and stops retrying. `asyncRetry` then rejects with the error of the last attempt.
 */
export type AsyncRetryContext = RetryContext;

/**
 * Runs an operation and retries it while it throws, or while `shouldRetryResult` returns true.
 *
 * @param fn Operation to run.
 * @param opts Retry options. An option set to `undefined` uses its default value. Without options, or with `retries: 0`, the operation runs once.
 * @param context Clock and scheduler for the waits between attempts, and a signal that stops retrying.
 * @returns Result of the first attempt that is not retried.
 */
export const asyncRetry = async <T>(
  fn: () => Promise<T>,
  opts?: AsyncRetryOptions<T>,
  context?: AsyncRetryContext,
): Promise<T> => {
  if (opts === undefined || opts.retries === 0) return fn();

  return retry(
    async (bail) => {
      let result: T;
      try {
        result = await fn();
      } catch (error) {
        if (opts?.shouldRetryError && !opts.shouldRetryError(error)) {
          bail(error);
          return undefined as unknown as T;
        }
        throw error;
      }

      if (opts?.shouldRetryResult && opts.shouldRetryResult(result)) {
        throw new EmmettError(
          `Retrying because of result: ${JSONSerializer.serialize(result)}`,
        );
      }
      return result;
    },
    Object.fromEntries(
      Object.entries(opts).filter(([, value]) => value !== undefined),
    ) as AsyncRetryOptions<T>,
    context,
  );
};
