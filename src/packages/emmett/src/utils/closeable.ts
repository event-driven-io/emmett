import { onShutdown, type ShutdownOptions } from './lifecycle';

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
