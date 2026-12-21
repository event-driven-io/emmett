import { isTransientError } from '../errors';
import type { DefaultRecord } from '../typing';
import type { AsyncRetryOptions } from '../resiliency';

/**
 * Exclusive lock guarding a single processor instance.
 *
 * Identity (processor id, instance id, partition, version) is provided at
 * construction time, the same way the store-specific locks already do it.
 * The handler context is passed per call, so locks living in the message store
 * can run inside the processor's transaction, while external locks ignore it.
 */
export type ProcessorLock<
  HandlerContext extends DefaultRecord = DefaultRecord,
> = {
  processorInstanceId?: string;
  tryAcquire: (context: HandlerContext) => Promise<boolean>;
  release: (context: HandlerContext) => Promise<void>;
  renew?: (context: HandlerContext) => Promise<boolean>;
  renewIntervalInMs?: number;
  /**
   * Lock lease duration in milliseconds. When set and no explicit
   * `acquisitionPolicy` is provided, processor start waits up to
   * `timeoutInMs + renewIntervalInMs` for a held lock to be released.
   */
  timeoutInMs?: number;
};

export type ProcessorLockOwner = {
  processorId: string;
  processorInstanceId: string;
};

export const DefaultProcessorLockRenewIntervalInMs = 100_000;

export const DefaultProcessorLockRenewRetryOptions: AsyncRetryOptions = {
  retries: 3,
  minTimeout: 100,
  factor: 1.5,
  maxTimeout: 2_000,
  shouldRetryError: isTransientError,
};

/**
 * Policy controlling how a processor handles an already-held lock during
 * `start()`. The `retry` policy accepts `AsyncRetryOptions` under `retry`
 * (where `retry.retries` counts retries after the first try), and keeps the
 * deprecated flat `retries`, `minTimeout`, and `maxTimeout` fields for backward
 * compatibility (`retry` wins when both are set).
 */
export type LockAcquisitionPolicy =
  | { type: 'fail' }
  | { type: 'skip' }
  | {
      type: 'retry';
      retry: AsyncRetryOptions;
      /**
       * @deprecated Use `retry: { retries }` instead. Counts all tries
       * including the first.
       */
      retries?: number;
      /** @deprecated Use `retry: { minTimeout }` instead. */
      minTimeout?: number;
      /** @deprecated Use `retry: { maxTimeout }` instead. */
      maxTimeout?: number;
    }
  | {
      type: 'retry';
      retry?: undefined;
      /**
       * @deprecated Use `retry: { retries }` instead. Counts all tries
       * including the first.
       */
      retries: number;
      /** @deprecated Use `retry: { minTimeout }` instead. */
      minTimeout?: number;
      /** @deprecated Use `retry: { maxTimeout }` instead. */
      maxTimeout?: number;
    };

export type ProcessorLockOptions<
  HandlerContext extends DefaultRecord = DefaultRecord,
> = {
  lock?: ProcessorLock<HandlerContext>;
  acquisitionPolicy?: LockAcquisitionPolicy;
  renewRetry?: AsyncRetryOptions;
};

export const DefaultProcessorLockPolicy: LockAcquisitionPolicy = {
  type: 'fail',
};
