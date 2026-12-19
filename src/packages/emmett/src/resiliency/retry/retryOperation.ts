import { systemClock, type Clock } from '../../utils/clock';
import { Scheduler, type ScheduledTask } from '../../utils/scheduler';

export type RetryOperationOptions = {
  forever?: boolean | undefined;
  unref?: boolean | undefined;
  maxRetryTime?: number | undefined;
};

/**
 * Where a retry operation reads the time and schedules its waits.
 *
 * @property clock Clock for the start time and `maxRetryTime`. Defaults to the system clock.
 * @property scheduler Scheduler for the waits between attempts and the attempt timeout. Defaults to `Scheduler.system`.
 */
export type RetryOperationContext = {
  clock?: Clock | undefined;
  scheduler?: Scheduler | undefined;
};

export interface AttemptTimeoutOptions {
  /**
   * A timeout in milliseconds.
   */
  timeout?: number | undefined;
  /**
   * Callback to execute when the operation takes longer than the timeout.
   */
  callback?(): void;
  cb?: ((currentAttempt?: number) => void) | undefined;
}

export interface RetryOperation {
  _originalTimeouts: number[];
  _timeouts: number[];
  _options: RetryOperationOptions;
  _maxRetryTime: number;
  _fn: ((currentAttempt: number) => void) | null;
  _errors: Error[];
  _attempts: number;
  _operationTimeout: number | null;
  _operationTimeoutCb: ((currentAttempt?: number) => void) | null;
  _timeout: ScheduledTask | null;
  _operationStart: number | null;
  _timer: ScheduledTask | null;
  _cachedTimeouts?: number[] | null;

  /**
   * Resets the internal state of the operation object, so that you can call `attempt()` again as if
   * this was a new operation object. It forgets the errors so far, and `maxRetryTime` counts again from
   * the next failure, so it can also be called after an attempt succeeded to start counting failures again.
   */
  reset(): void;

  /**
   * Stops the operation being retried. Useful for aborting the operation on a fatal error etc.
   */
  stop(): void;

  /**
   * Returns `false` when no `error` value is given, or the maximum amount of retries has been reached.
   * Otherwise it returns `true`, and retries the operation after the timeout for the current attempt number.
   */
  retry(err?: Error): boolean;

  /**
   * Schedules the next attempt without recording an error, returning `false` when the retries or `maxRetryTime` have been reached.
   */
  scheduleNext(): boolean;

  /**
   * Defines the function that is to be retried and executes it for the first time right away.
   *
   * @param fn The function that is to be retried. `currentAttempt` represents the number of attempts
   * callback has been executed so far.
   * @param [timeoutOps.timeout] A timeout in milliseconds.
   * @param [timeoutOps.cb] Callback to execute when the operation takes longer than the timeout.
   */
  attempt(
    fn: (currentAttempt: number) => void,
    timeoutOps?: AttemptTimeoutOptions,
  ): void;

  /**
   * @deprecated Use `attempt()`.
   */
  try(fn: (currentAttempt: number) => void): void;

  /**
   * @deprecated Use `attempt()`.
   */
  start(fn: (currentAttempt: number) => void): void;

  /**
   * Returns an array of all errors that have been passed to `retryOperation.retry()` so far.
   * The returning array has the errors ordered chronologically based on when they were passed to
   * `retryOperation.retry()`, which means the first passed error is at index zero and the last is at the last index.
   */
  errors(): Error[];

  /**
   * Returns an int representing the number of attempts it took to call `fn` before it was successful.
   */
  attempts(): number;

  /**
   * A reference to the error object that occured most frequently.
   * Errors are compared using the `error.message` property.
   * If multiple error messages occured the same amount of time, the last error object with that message is returned.
   *
   * @return If no errors occured so far the value will be `null`.
   */
  mainError(): Error | null;
}

export const retryOperation = (
  timeouts: number[],
  options?: RetryOperationOptions | boolean,
  context?: RetryOperationContext,
): RetryOperation => {
  // Compatibility for the old (timeouts, retryForever) signature
  if (typeof options === 'boolean') {
    options = { forever: options };
  }

  const clock = context?.clock ?? systemClock;
  const scheduler = context?.scheduler ?? Scheduler.system;
  const schedule = (
    task: () => void,
    delayInMs: number,
    unref: boolean | undefined,
  ): ScheduledTask => scheduler.schedule(task, delayInMs, { unref });

  const scheduleNext = (): boolean => {
    if (operation._timeout) {
      operation._timeout.cancel();
    }

    const currentTime = clock.now();
    operation._operationStart ??= currentTime;
    if (currentTime - operation._operationStart >= operation._maxRetryTime) {
      return false;
    }

    let timeout = operation._timeouts.shift();
    if (timeout === undefined) {
      if (operation._cachedTimeouts) {
        timeout = operation._cachedTimeouts.slice(-1)[0];
      } else {
        return false;
      }
    }

    operation._timer = schedule(
      () => {
        operation._attempts++;

        if (operation._operationTimeoutCb) {
          operation._timeout = schedule(
            () => {
              operation._operationTimeoutCb!(operation._attempts);
            },
            operation._operationTimeout!,
            operation._options.unref,
          );
        }

        operation._fn!(operation._attempts);
      },
      timeout!,
      operation._options.unref,
    );

    return true;
  };

  const operation: RetryOperation = {
    _originalTimeouts: JSON.parse(JSON.stringify(timeouts)) as number[],
    _timeouts: timeouts,
    _options: options || {},
    _maxRetryTime: (options && options.maxRetryTime) || Infinity,
    _fn: null,
    _errors: [],
    _attempts: 1,
    _operationTimeout: null,
    _operationTimeoutCb: null,
    _timeout: null,
    _operationStart: null,
    _timer: null,

    reset: () => {
      operation._attempts = 1;
      operation._timeouts = operation._originalTimeouts.slice(0);
      operation._errors = [];
      operation._operationStart = null;
    },

    stop: () => {
      if (operation._timeout) {
        operation._timeout.cancel();
      }
      if (operation._timer) {
        operation._timer.cancel();
      }

      operation._timeouts = [];
      operation._cachedTimeouts = null;
    },

    scheduleNext,

    retry: (err) => {
      if (operation._timeout) {
        operation._timeout.cancel();
      }

      if (!err) {
        return false;
      }
      const currentTime = clock.now();
      operation._operationStart ??= currentTime;
      if (currentTime - operation._operationStart >= operation._maxRetryTime) {
        operation._errors.push(err);
        operation._errors.unshift(new Error('RetryOperation timeout occurred'));
        return false;
      }

      operation._errors.push(err);

      if (operation._timeouts.length === 0 && operation._cachedTimeouts) {
        operation._errors.splice(0, operation._errors.length - 1);
      }

      return scheduleNext();
    },

    attempt: (fn, timeoutOps) => {
      operation._fn = fn;

      if (timeoutOps) {
        if (timeoutOps.timeout) {
          operation._operationTimeout = timeoutOps.timeout;
        }
        if (timeoutOps.cb) {
          operation._operationTimeoutCb = timeoutOps.cb;
        }
      }

      if (operation._operationTimeoutCb) {
        operation._timeout = schedule(
          () => {
            operation._operationTimeoutCb!();
          },
          operation._operationTimeout!,
          false,
        );
      }

      operation._operationStart = clock.now();

      operation._fn(operation._attempts);
    },

    try: (fn) => {
      console.log('Using RetryOperation.try() is deprecated');
      operation.attempt(fn);
    },

    start: (fn) => operation.try(fn),

    errors: () => operation._errors,

    attempts: () => operation._attempts,

    mainError: () => {
      if (operation._errors.length === 0) {
        return null;
      }

      const counts: Record<string, number> = {};
      let mainError: Error | null = null;
      let mainErrorCount = 0;

      for (let i = 0; i < operation._errors.length; i++) {
        const error = operation._errors[i]!;
        const message = error.message;
        const count = (counts[message] || 0) + 1;

        counts[message] = count;

        if (count >= mainErrorCount) {
          mainError = error;
          mainErrorCount = count;
        }
      }

      return mainError;
    },
  };

  if (operation._options.forever) {
    operation._cachedTimeouts = operation._timeouts.slice(0);
  }

  return operation;
};
