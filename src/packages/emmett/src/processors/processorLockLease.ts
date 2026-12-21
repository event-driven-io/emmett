import {
  LogEvent,
  type ObservabilityScope,
  type TelemetryName,
} from '@event-driven-io/almanac';
import { EmmettError, isTransientError } from '../errors';
import {
  EmmettAttributes,
  EmmettSpans,
  type WithObservabilityScope,
} from '../observability';
import { asyncRetry } from '../resiliency';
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
import type {
  MessageProcessingScope,
  OnReactorLockRenewedHook,
  OnReactorLockTakenOverHook,
} from './types';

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
  type: string;
  lockOptions: ProcessorLockOptions<HandlerContext>;
  hooks: {
    onLockRenewed?: OnReactorLockRenewedHook;
    onLockTakenOver?: OnReactorLockTakenOverHook;
  };
  collector: ReturnType<typeof processorCollector>;
  processingScope: MessageProcessingScope<HandlerContext>;
  clock: Clock;
  scheduler: Scheduler;
  isActive: () => boolean;
  onLockLost: () => void;
};

export type ProcessorLockLease<
  HandlerContext extends AnyMessageHandlerContext,
> = {
  readonly isAcquired: boolean;
  readonly processorInstanceId: string | undefined;
  readonly acquire: (
    startScope: ObservabilityScope,
    startOptions: WithObservabilityScope<PartialHandlerContext<HandlerContext>>,
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly scheduleRenewal: () => void;
  readonly clearRenewal: () => void;
  readonly markLost: () => void;
  readonly notifyTakenOver: (scope: ObservabilityScope) => Promise<void>;
  readonly release: (
    stopScope: ObservabilityScope,
    stopOptions: WithObservabilityScope<PartialHandlerContext<HandlerContext>>,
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
    type,
    lockOptions,
    hooks,
    collector,
    processingScope,
    clock,
    scheduler,
    isActive,
    onLockLost,
  } = options;

  const processorIds = {
    [EmmettAttributes.processor.id]: processorId,
    [EmmettAttributes.processor.instanceId]: instanceId,
    [EmmettAttributes.processor.type]: type,
  };

  let isLockAcquired = false;
  let lockRenewTimer: ScheduledTask | null = null;
  let lockRenewContext: PartialHandlerContext<HandlerContext> = {};

  const renewRetryEventName: TelemetryName = `${EmmettSpans.processor.lock.renew.operation}.retry`;
  const renewExceptionEventName: TelemetryName = `${EmmettSpans.processor.lock.renew.operation}.exception`;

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

  const lockRenewIntervalMs = (): number =>
    lockOptions.lock?.renewIntervalInMs ??
    DefaultProcessorLockRenewIntervalInMs;

  const stopHoldingLock = () => {
    isLockAcquired = false;
    clearRenewal();
    onLockLost();
  };

  const runLockHook = (
    scope: ObservabilityScope,
    span:
      | typeof EmmettSpans.processor.hooks.onLockRenewed
      | typeof EmmettSpans.processor.hooks.onLockTakenOver,
    hook: OnReactorLockRenewedHook | OnReactorLockTakenOverHook | undefined,
  ): Promise<void> =>
    hook
      ? scope.scope(span, () => hook(lockOwner)).catch(() => undefined)
      : Promise.resolve();

  const scheduleRenewal = () => {
    clearRenewal();
    if (!isActive() || !isLockAcquired || !lockOptions.lock?.renew) return;

    const intervalMs = lockRenewIntervalMs();
    if (intervalMs <= 0) return;

    lockRenewTimer = scheduler.schedule(
      () => {
        lockRenewTimer = null;
        return runLockRenew();
      },
      intervalMs,
      { unref: true },
    );
  };

  const runLockRenew = async (): Promise<void> => {
    const lock = lockOptions.lock;
    if (!isActive() || !isLockAcquired || !lock?.renew) return;

    const renewRetry =
      lockOptions.renewRetry ?? DefaultProcessorLockRenewRetryOptions;
    const shouldRetry = renewRetry.shouldRetryError ?? isTransientError;

    try {
      await collector.lifecycleScope(
        EmmettSpans.processor.lock.renew,
        async (renewScope) => {
          let renewed: boolean;
          try {
            renewed = await asyncRetry(
              async () => {
                if (!isActive() || !isLockAcquired) return false;
                return await processingScope<boolean>(
                  (context) =>
                    lock.renew!({
                      ...context,
                      observabilityScope: renewScope,
                    }),
                  {
                    ...lockRenewContext,
                    observabilityScope: renewScope,
                  },
                );
              },
              {
                ...renewRetry,
                shouldRetryError: (error) =>
                  isActive() && isLockAcquired && shouldRetry(error),
                onRetry: (error, attempt) => {
                  renewScope.log(
                    LogEvent.warn(renewRetryEventName, {
                      body: 'Processor lock renewal failed, retrying',
                      error,
                      attributes: {
                        ...processorIds,
                        [EmmettAttributes.processor.retry.attempt]: attempt,
                      },
                    }),
                  );
                  renewRetry.onRetry?.(error, attempt);
                },
              },
              { clock, scheduler },
            );
          } catch (err) {
            renewScope.log(
              LogEvent.error(renewExceptionEventName, {
                body: 'Processor lock renewal failed',
                error: err,
                attributes: { ...processorIds },
              }),
            );
            throw err;
          }

          if (!isActive() || !isLockAcquired) return;

          if (renewed) {
            await runLockHook(
              renewScope,
              EmmettSpans.processor.hooks.onLockRenewed,
              hooks.onLockRenewed,
            );
            return;
          }

          stopHoldingLock();
          await runLockHook(
            renewScope,
            EmmettSpans.processor.hooks.onLockTakenOver,
            hooks.onLockTakenOver,
          );
        },
      );

      if (!isActive() || !isLockAcquired) return;

      scheduleRenewal();
    } catch (err) {
      if (!isActive() || !isLockAcquired) return;

      if (!shouldRetry(err)) {
        stopHoldingLock();
        return;
      }

      scheduleRenewal();
    }
  };

  const acquire = async (
    startScope: ObservabilityScope,
    startOptions: WithObservabilityScope<PartialHandlerContext<HandlerContext>>,
  ): Promise<void> => {
    startOptions.signal?.throwIfAborted();
    const { lock } = lockOptions;
    if (!lock) return;

    const {
      observabilityScope: _ignoredScope,
      signal: _ignoredSignal,
      ...renewContext
    } = startOptions;
    lockRenewContext = renewContext as PartialHandlerContext<HandlerContext>;

    isLockAcquired = await startScope.scope(
      EmmettSpans.processor.lock.acquire,
      (lockScope) =>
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
    stopOptions: WithObservabilityScope<PartialHandlerContext<HandlerContext>>,
  ): Promise<void> => {
    clearRenewal();
    const { lock } = lockOptions;
    if (!isLockAcquired || !lock) return;

    try {
      await stopScope.scope(
        EmmettSpans.processor.lock.release,
        async (lockScope) => {
          try {
            await processingScope(
              (context) =>
                lock.release({ ...context, observabilityScope: lockScope }),
              { ...stopOptions, observabilityScope: lockScope },
            );
          } catch (error) {
            lockScope.log(
              LogEvent.error(
                `${EmmettSpans.processor.lock.release.operation}.exception`,
                {
                  body: `Processor '${processorId}' failed to release its lock; the lock stays held until it expires`,
                  error,
                  attributes: { ...processorIds },
                },
              ),
            );
            throw error;
          }
        },
      );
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
    scheduleRenewal,
    clearRenewal,
    markLost: () => {
      isLockAcquired = false;
      clearRenewal();
    },
    notifyTakenOver: (scope) =>
      runLockHook(
        scope,
        EmmettSpans.processor.hooks.onLockTakenOver,
        hooks.onLockTakenOver,
      ),
    release,
  };
};
