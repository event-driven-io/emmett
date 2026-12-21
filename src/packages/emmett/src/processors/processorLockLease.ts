import type { ObservabilityScope } from '@event-driven-io/almanac';
import { EmmettError, isTransientError } from '../errors';
import type { WithObservabilityScope } from '../observability';
import {
  asyncRetryResult,
  NoRetries,
  type AsyncRetryOptions,
} from '../resiliency';
import { Abort, type AbortScope } from '../taskProcessing/abort';
import type {
  AnyMessageHandlerContext,
  PartialHandlerContext,
} from '../typing';
import type { Clock } from '../utils/clock';
import type { ScheduledTask, Scheduler } from '../utils/scheduler';
import type { processorCollector } from './observability';
import {
  DefaultProcessorLockPolicy,
  DefaultProcessorLockRenewIntervalInMs,
  DefaultProcessorLockRenewRetryOptions,
  type LockAcquisitionPolicy,
  type ProcessorLock,
  type ProcessorLockOptions,
  type ProcessorLockOwner,
} from './processorLock';
import type { MessageProcessingScope, ProcessorHooks } from './types';

const defaultLockAcquisitionPolicy = <
  HandlerContext extends AnyMessageHandlerContext,
>(
  lock: ProcessorLock<HandlerContext>,
): LockAcquisitionPolicy => {
  if (lock.timeoutInMs === undefined) return DefaultProcessorLockPolicy;

  const renewIntervalInMs =
    lock.renewIntervalInMs ?? DefaultProcessorLockRenewIntervalInMs;

  return {
    type: 'retry',
    retry: {
      forever: true,
      minTimeout: 100,
      factor: 1.5,
      maxTimeout: 5_000,
      randomize: true,
      maxRetryTime: lock.timeoutInMs + renewIntervalInMs,
      shouldRetryError: isTransientError,
    },
  };
};

const retryOptionsFor = (policy: LockAcquisitionPolicy): AsyncRetryOptions => {
  if (policy.type !== 'retry') return NoRetries;

  return policy.retry !== undefined
    ? policy.retry
    : {
        retries: Math.max(0, policy.retries - 1),
        minTimeout: policy.minTimeout,
        maxTimeout: policy.maxTimeout,
      };
};

/**
 * Outcome of acquiring a processor lock during `start()`.
 */
export type ProcessorLockAcquireResult =
  | { type: 'ACQUIRED' }
  | { type: 'SKIPPED' }
  | { type: 'CANCELLED' }
  | { type: 'FAILED'; error: EmmettError };

const acquireProcessorLock = async <
  HandlerContext extends AnyMessageHandlerContext,
>(
  options: {
    processorId: string;
    lock: ProcessorLock<HandlerContext>;
    acquisitionPolicy?: LockAcquisitionPolicy;
    clock: Clock;
    scheduler: Scheduler;
    processingScope: MessageProcessingScope<HandlerContext>;
    signal?: AbortSignal;
    logRetry: (error: unknown, attempt: number) => void;
  },
  partialContext: WithObservabilityScope<PartialHandlerContext<HandlerContext>>,
): Promise<ProcessorLockAcquireResult> => {
  const policy =
    options.acquisitionPolicy ?? defaultLockAcquisitionPolicy(options.lock);
  const retryOptions = retryOptionsFor(policy);

  const outcome = await asyncRetryResult(
    () =>
      options.processingScope<boolean>(
        (context) => options.lock.tryAcquire(context),
        partialContext,
      ),
    {
      ...retryOptions,
      shouldRetryResult: (acquired) => !acquired && policy.type === 'retry',
      onRetry: (error, attempt) => {
        options.logRetry(error, attempt);
        retryOptions.onRetry?.(error, attempt);
      },
    },
    {
      clock: options.clock,
      scheduler: options.scheduler,
      signal: options.signal,
    },
  );

  if (outcome.stopReason === 'aborted') return { type: 'CANCELLED' };
  if (!outcome.ok)
    return {
      type: 'FAILED',
      error: EmmettError.mapFrom(outcome.error as Error),
    };
  if (outcome.result) return { type: 'ACQUIRED' };
  if (policy.type === 'skip') return { type: 'SKIPPED' };

  return {
    type: 'FAILED',
    error: new EmmettError(
      `Failed to acquire lock for processor '${options.processorId}'`,
    ),
  };
};

export type ProcessorLockLeaseOptions<
  HandlerContext extends AnyMessageHandlerContext,
> = {
  processorId: string;
  instanceId: string;
  lockOptions: ProcessorLockOptions<HandlerContext>;
  hooks: Pick<ProcessorHooks, 'onLockRenewed' | 'onLockTakenOver'>;
  collector: ReturnType<typeof processorCollector>;
  processingScope: MessageProcessingScope<HandlerContext>;
  clock: Clock;
  scheduler: Scheduler;
  onLockLost: () => void;
};

export type ProcessorLockLease<
  HandlerContext extends AnyMessageHandlerContext,
> = {
  readonly isAcquired: boolean;
  readonly processorInstanceId: string | undefined;
  readonly acquire: (
    startScope: ObservabilityScope,
    startOptions: PartialHandlerContext<HandlerContext>,
  ) => Promise<ProcessorLockAcquireResult>;
  readonly startRenewal: (signal: AbortSignal) => () => void;
  readonly scheduleRenewal: () => void;
  readonly clearRenewal: () => void;
  readonly markLost: () => void;
  readonly notifyTakenOver: (scope: ObservabilityScope) => Promise<void>;
  readonly release: (
    stopScope: ObservabilityScope,
    stopOptions: PartialHandlerContext<HandlerContext>,
  ) => Promise<void>;
};

export const processorLockLease = <
  HandlerContext extends AnyMessageHandlerContext,
>(
  options: ProcessorLockLeaseOptions<HandlerContext>,
): ProcessorLockLease<HandlerContext> => {
  const {
    processorId,
    instanceId,
    lockOptions,
    hooks,
    collector,
    processingScope,
    clock,
    scheduler,
    onLockLost,
  } = options;

  let isLockAcquired = false;
  let lockRenewTimer: ScheduledTask | null = null;
  let lockRenewContext: PartialHandlerContext<HandlerContext> = {};
  let leaseAbort: AbortScope | null = null;

  const lockOwner: ProcessorLockOwner = {
    processorId,
    processorInstanceId: instanceId,
  };

  const clearRenewal = () => {
    if (lockRenewTimer !== null) {
      lockRenewTimer.cancel();
      lockRenewTimer = null;
    }
  };

  const endLease = () => {
    clearRenewal();
    const currentLease = leaseAbort;
    leaseAbort = null;
    if (currentLease) {
      currentLease.abort();
      currentLease.dispose();
    }
  };

  const lockRenewIntervalMs = (): number =>
    lockOptions.lock?.renewIntervalInMs ??
    DefaultProcessorLockRenewIntervalInMs;

  const stopHoldingLock = () => {
    isLockAcquired = false;
    endLease();
    onLockLost();
  };

  const notifyLockHook = async (
    scope: ObservabilityScope,
    name: 'onLockRenewed' | 'onLockTakenOver',
  ): Promise<void> => {
    const hook = hooks[name];
    if (!hook) return;

    try {
      await collector.hook(scope, name, () => hook(lockOwner));
    } catch (error) {
      collector.logHookFailure(scope, name, error);
    }
  };

  const scheduleRenewal = () => {
    clearRenewal();
    const lease = leaseAbort;
    if (
      !lease ||
      lease.signal.aborted ||
      !isLockAcquired ||
      !lockOptions.lock?.renew
    )
      return;

    const intervalMs = lockRenewIntervalMs();
    if (intervalMs <= 0) return;

    lockRenewTimer = scheduler.schedule(
      () => {
        lockRenewTimer = null;
        return runLockRenew(lease);
      },
      intervalMs,
      { unref: true },
    );
  };

  const startRenewal = (signal: AbortSignal): (() => void) => {
    endLease();
    const lease = Abort.scope({ signal }, clearRenewal);
    leaseAbort = lease;
    scheduleRenewal();
    return () => {
      if (leaseAbort === lease) endLease();
    };
  };

  const runLockRenew = async (lease: AbortScope): Promise<void> => {
    const lock = lockOptions.lock;
    if (lease.signal.aborted || !lock?.renew) return;

    const renewRetry =
      lockOptions.renewRetry ?? DefaultProcessorLockRenewRetryOptions;
    const shouldRetry = renewRetry.shouldRetryError ?? isTransientError;

    try {
      await collector.lock.renew(async ({ scope: renewScope, logRetry }) => {
        const outcome = await asyncRetryResult(
          () =>
            processingScope<boolean>(
              (context) =>
                lock.renew!({
                  ...context,
                  observabilityScope: renewScope,
                }),
              {
                ...lockRenewContext,
                observabilityScope: renewScope,
              },
            ),
          {
            ...renewRetry,
            shouldRetryError: (error) => shouldRetry(error),
            onRetry: (error, attempt) => {
              logRetry(error, attempt);
              renewRetry.onRetry?.(error, attempt);
            },
          },
          { clock, scheduler, signal: lease.signal },
        );

        if (lease.signal.aborted) return;
        if (!outcome.ok) throw outcome.error;

        if (outcome.result) {
          await notifyLockHook(renewScope, 'onLockRenewed');
          return;
        }

        stopHoldingLock();
        await notifyLockHook(renewScope, 'onLockTakenOver');
      });

      if (!lease.signal.aborted) scheduleRenewal();
    } catch (err) {
      if (lease.signal.aborted) return;

      if (!shouldRetry(err)) {
        stopHoldingLock();
        return;
      }

      scheduleRenewal();
    }
  };

  const acquire = async (
    startScope: ObservabilityScope,
    startOptions: PartialHandlerContext<HandlerContext>,
  ): Promise<ProcessorLockAcquireResult> => {
    const { lock } = lockOptions;
    if (!lock) return { type: 'SKIPPED' };

    const {
      observabilityScope: _ignoredScope,
      signal: _ignoredSignal,
      ...renewContext
    } = startOptions;
    lockRenewContext = renewContext as PartialHandlerContext<HandlerContext>;

    const result = await collector.lock.acquire(
      startScope,
      ({ scope: lockScope, logRetry }) =>
        acquireProcessorLock(
          {
            processorId,
            lock,
            acquisitionPolicy: lockOptions.acquisitionPolicy,
            clock,
            scheduler,
            processingScope,
            signal: startOptions.signal,
            logRetry,
          },
          { ...startOptions, observabilityScope: lockScope },
        ),
    );

    isLockAcquired = result.type === 'ACQUIRED';
    return result.type !== 'FAILED' && startOptions.signal?.aborted
      ? { type: 'CANCELLED' }
      : result;
  };

  const release = async (
    stopScope: ObservabilityScope,
    stopOptions: PartialHandlerContext<HandlerContext>,
  ): Promise<void> => {
    endLease();
    const { lock } = lockOptions;
    if (!isLockAcquired || !lock) return;

    const { signal: _ignoredSignal, ...releaseContext } = stopOptions;

    try {
      await collector.lock.release(stopScope, async (lockScope) => {
        await processingScope(
          (context) =>
            lock.release({ ...context, observabilityScope: lockScope }),
          {
            ...(releaseContext as PartialHandlerContext<HandlerContext>),
            observabilityScope: lockScope,
          },
        );
      });
    } finally {
      isLockAcquired = false;
    }
  };

  return {
    get isAcquired() {
      return isLockAcquired;
    },
    get processorInstanceId() {
      return isLockAcquired ? lockOptions.lock?.processorInstanceId : undefined;
    },
    acquire,
    startRenewal,
    scheduleRenewal,
    clearRenewal,
    markLost: () => {
      isLockAcquired = false;
      endLease();
    },
    notifyTakenOver: (scope) => notifyLockHook(scope, 'onLockTakenOver'),
    release,
  };
};
