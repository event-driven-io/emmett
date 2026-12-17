import { EmmettError } from '../errors';
import {
  asyncRetry as retry,
  type AsyncRetryOptions as RetryOptions,
} from '../resiliency/retry';
import { JSONSerializer } from '../serialization';

export type AsyncRetryOptions<T = unknown> = RetryOptions & {
  shouldRetryResult?: (result: T) => boolean;
  shouldRetryError?: (error?: unknown) => boolean;
};

export const NoRetries: AsyncRetryOptions = { retries: 0 };

/**
 * Runs an operation and retries it while it throws, or while `shouldRetryResult` returns true.
 *
 * @param fn Operation to run.
 * @param opts Retry options. An option set to `undefined` uses its default value. Without options, or with `retries: 0`, the operation runs once.
 * @returns Result of the first attempt that is not retried.
 */
export const asyncRetry = async <T>(
  fn: () => Promise<T>,
  opts?: AsyncRetryOptions<T>,
): Promise<T> => {
  if (opts === undefined || opts.retries === 0) return fn();

  return retry(
    async (bail) => {
      try {
        const result = await fn();

        if (opts?.shouldRetryResult && opts.shouldRetryResult(result)) {
          throw new EmmettError(
            `Retrying because of result: ${JSONSerializer.serialize(result)}`,
          );
        }
        return result;
      } catch (error) {
        if (opts?.shouldRetryError && !opts.shouldRetryError(error)) {
          bail(error);
          return undefined as unknown as T;
        }
        throw error;
      }
    },
    Object.fromEntries(
      Object.entries(opts).filter(([, value]) => value !== undefined),
    ) as AsyncRetryOptions<T>,
  );
};
