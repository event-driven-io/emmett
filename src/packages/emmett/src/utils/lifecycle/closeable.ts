import { onShutdown, type ShutdownOptions } from './gracefulShutdown';

/**
 * A resource that releases what it holds when it is closed.
 */
export type Closeable = {
  /**
   * Gracefully cleans up managed resources
   *
   * @memberof Closeable
   */
  close: () => Promise<void>;
};

/**
 * Adds `[Symbol.asyncDispose]` that closes the resource, so it can be declared
 * with `await using`. Runtimes without `Symbol.asyncDispose` get the resource
 * unchanged, as they also lack `await using`.
 */
export const asyncDisposable = <Resource extends Closeable>(
  resource: Resource,
): Resource & AsyncDisposable =>
  typeof Symbol.asyncDispose === 'symbol'
    ? Object.assign(resource, {
        [Symbol.asyncDispose]: () => resource.close(),
      })
    : (resource as Resource & AsyncDisposable);

/**
 * Makes a resource that closes once, also when it is closed again or many
 * times at the same time. It closes on SIGTERM or SIGINT in the given
 * shutdown stage, and stops listening for them once it is closed.
 *
 * @param close Closes the resource.
 * @param options The shutdown stage to close in, `work` by default.
 */
export const closeable = (
  close: () => Promise<void>,
  options: ShutdownOptions = {},
): Closeable & AsyncDisposable => {
  let closing: Promise<void> | undefined;

  const closeOnce = (): Promise<void> => {
    stopClosingOnShutdown();
    return (closing ??= close());
  };
  const stopClosingOnShutdown = onShutdown(closeOnce, options);

  return asyncDisposable({ close: closeOnce });
};

/**
 * A synchronous or asynchronous step executed by {@link runSteps}.
 */
export type OrderedStep = () => void | PromiseLike<void>;

/**
 * Combines collected errors into one error value: returns `undefined` when no
 * errors occurred, the single error (wrapped in `Error` if non-Error) when one
 * occurred, or an `AggregateError` holding every error when several occurred.
 *
 * @param errors Collected errors in execution order.
 * @param message Summary message used when creating an `AggregateError`.
 * @returns The combined error, or `undefined` when `errors` is empty.
 */
export const combineErrors = (
  errors: readonly unknown[],
  message: string,
): Error | undefined => {
  const flat = errors.flatMap((error) =>
    error instanceof AggregateError ? (error.errors as unknown[]) : [error],
  );
  if (flat.length === 0) return undefined;
  if (flat.length === 1) {
    const [error] = flat;
    return error instanceof Error ? error : new Error(String(error));
  }
  return new AggregateError(flat, message);
};

/**
 * Runs steps sequentially even when earlier steps throw, then throws the single
 * error or an `AggregateError` holding every error in order when several failed.
 *
 * @param steps Ordered steps to execute.
 * @param message Summary message used when multiple steps fail.
 */
export const runSteps = async (
  steps: readonly OrderedStep[],
  message = 'Multiple steps failed',
): Promise<void> => {
  const errors: unknown[] = [];

  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }

  const combined = combineErrors(errors, message);
  if (combined) throw combined;
};
