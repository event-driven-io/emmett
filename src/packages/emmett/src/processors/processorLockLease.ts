import type { ObservabilityScope } from '@event-driven-io/almanac';
import { EmmettError, isTransientError } from '../errors';
import type { WithObservabilityScope } from '../observability';
import { asyncRetry, asyncRetryResult } from '../resiliency';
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

const acquireProcessorLock = async <
  HandlerContext extends AnyMessageHandlerContext,
>(
  options: {
    processorId: string;
    lock: ProcessorLock<HandlerContext>;
    acquisitionPolicy?: LockAcquisitionPolicy;
    scheduler: Scheduler;
    processingScope: MessageProcessingScope<HandlerContext>;
    signal?: AbortSignal;
  },
  partialContext: WithObservabilityScope<PartialHandlerContext<HandlerContext>>,
): Promise<boolean> => {
  const policy = options.acquisitionPolicy ?? DefaultProcessorLockPolicy;
  const tryAcquire = () =>
    options.processingScope<Promise<boolean>>(
      (context) => options.lock.tryAcquire(context),
      partialContext,
    );

  const failedToAcquire = () =>
    new EmmettError(
      `Failed to acquire lock for processor '${options.processorId}'`,
    );

  if (policy.type === 'retry') {
    await asyncRetry(
      async () => {
        if (!(await tryAcquire())) throw failedToAcquire();
      },
      {
        retries: policy.retries - 1,
        minTimeout: policy.minTimeout,
        maxTimeout: policy.maxTimeout,
      },
      { scheduler: options.scheduler, signal: options.signal },
    );
    return true;
  }

  const acquired = await tryAcquire();

  if (!acquired && policy.type !== 'skip') throw failedToAcquire();

  return acquired;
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
  ) => Promise<void>;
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
  ): Promise<void> => {
    const { lock } = lockOptions;
    if (!lock) return;

    const {
      observabilityScope: _ignoredScope,
      signal: _ignoredSignal,
      ...renewContext
    } = startOptions;
    lockRenewContext = renewContext as PartialHandlerContext<HandlerContext>;

    isLockAcquired = await collector.lock.acquire(startScope, (lockScope) =>
      acquireProcessorLock(
        {
          processorId,
          lock,
          acquisitionPolicy: lockOptions.acquisitionPolicy,
          scheduler,
          processingScope,
          signal: startOptions.signal,
        },
        { ...startOptions, observabilityScope: lockScope },
      ),
    );
  };

  const release = async (
    stopScope: ObservabilityScope,
    stopOptions: PartialHandlerContext<HandlerContext>,
  ): Promise<void> => {
    endLease();
    const { lock } = lockOptions;
    if (!isLockAcquired || !lock) return;

    try {
      await collector.lock.release(stopScope, async (lockScope) => {
        await processingScope(
          (context) =>
            lock.release({ ...context, observabilityScope: lockScope }),
          { ...stopOptions, observabilityScope: lockScope },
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
