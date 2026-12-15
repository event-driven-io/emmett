import { isTransientError } from '../errors';
import type { DefaultRecord } from '../typing';
import type { AsyncRetryOptions } from '../utils/retry';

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

export type LockAcquisitionPolicy =
  | { type: 'fail' }
  | { type: 'skip' }
  | {
      type: 'retry';
      retries: number;
      minTimeout?: number;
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
