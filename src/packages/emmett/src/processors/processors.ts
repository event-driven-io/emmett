import { LogEvent, noopScope } from '@event-driven-io/almanac';
import { EmmettError } from '../errors';
import { withCheckpointBehaviours } from '../eventStore/eventStoreBehaviour';
import {
  EmmettAttributes,
  EmmettSpans,
  type WithObservabilityScope,
} from '../observability';
import { runnable } from '../taskProcessing/runnable';
import {
  DefaultMessageHandlerRetryOptions,
  type AnyMessage,
  type AnyMessageHandlerContext,
  type AnyReadEventMetadata,
  type AnyRecordedMessageMetadata,
  type BatchMessageHandlerResult,
  type Event,
  type Message,
  type PartialHandlerContext,
  type RecordedMessage,
} from '../typing';
import { systemClock } from '../utils/clock';
import {
  asyncDisposable,
  runSteps,
  type OrderedStep,
} from '../utils/lifecycle/closeable';
import { Scheduler } from '../utils/scheduler';
import type { ProcessorCheckpoint } from './checkpoints';
import { inMemoryCheckpointer } from './inMemoryProcessors';
import { processorCollector, processorObservability } from './observability';
import { processorBatchHandler } from './processorBatchHandler';
import { processorCheckpoints } from './processorCheckpoints';
import { processorLockLease } from './processorLockLease';
import { defaultProcessingMessageProcessingScope } from './sessionScope';
import {
  defaultProcessorPartition,
  defaultProcessorVersion,
  getProcessorInstanceId,
  getProjectorId,
  MessageProcessorType,
  type CurrentMessageProcessorPosition,
  type MessageProcessor,
  type ProjectorOptions,
  type ReactorOptions,
  type WaitOptions,
} from './types';

export * from './types';
export { wasMessageHandled } from './processorCheckpoints';
export { defaultProcessingMessageProcessingScope } from './sessionScope';

/**
 * Creates a processor that calls `eachMessage` or `eachBatch` for the messages
 * it handles.
 *
 * @param options The processor id, the handler, and optional checkpoints,
 * hooks, retry and lock options.
 * @returns A processor to pass to a consumer.
 */
export const reactor = <
  MessageType extends Message = AnyMessage,
  MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
  MessagePayloadType extends Message = MessageType,
>(
  options: ReactorOptions<
    MessageType,
    MessageMetadataType,
    HandlerContext,
    MessagePayloadType
  >,
): MessageProcessor<MessageType, MessageMetadataType, HandlerContext> => {
  const {
    processorId,
    processorInstanceId,
    type = MessageProcessorType.REACTOR,
    canHandle,
    version = defaultProcessorVersion,
    partition = defaultProcessorPartition,
    startFrom,
    stopAfter,
    processingScope = defaultProcessingMessageProcessingScope,
    checkpoints: checkpointsOption,
    hooks = {},
    lock: lockOptions = {},
    retry,
    behaviours,
    clock = systemClock,
    scheduler = Scheduler.system,
  } = options;

  type ScopedOptions = WithObservabilityScope<
    PartialHandlerContext<HandlerContext>
  >;

  const instanceId = processorInstanceId ?? getProcessorInstanceId(processorId);
  const retryOptions = retry ?? DefaultMessageHandlerRetryOptions;

  const checkpointer =
    checkpointsOption === undefined
      ? undefined
      : withCheckpointBehaviours(
          checkpointsOption === 'DISABLED'
            ? inMemoryCheckpointer<
                MessageType,
                MessageMetadataType,
                HandlerContext
              >()
            : checkpointsOption,
          behaviours,
        );

  const collector = processorCollector(processorObservability(options));
  const processorIds = {
    [EmmettAttributes.processor.id]: processorId,
    [EmmettAttributes.processor.instanceId]: instanceId,
    [EmmettAttributes.processor.type]: type,
  };

  let isInitiated = false;
  let deactivated = false;

  const isActive = (): boolean =>
    lifecycle.status === 'running' && !deactivated;
  const isStoppedOrClosing = (): boolean => lifecycle.status !== 'running';

  const checkpoints = processorCheckpoints({
    processorId,
    instanceId,
    partition,
    version,
    checkpointer,
    processingScope,
    scheduler,
  });

  const lockLease = processorLockLease({
    processorId,
    instanceId,
    type,
    processorIds,
    lockOptions,
    hooks: {
      onLockRenewed: hooks.onLockRenewed,
      onLockTakenOver: hooks.onLockTakenOver,
    },
    collector,
    processingScope,
    clock,
    scheduler,
    isActive,
    onLockLost: () => {
      deactivated = true;
      checkpoints.invalidate();
    },
  });

  const batchHandler = processorBatchHandler({
    processorId,
    type,
    processorIds,
    handler: options,
    canHandle,
    stopAfter,
    upcast: options.messageOptions?.schema?.versioning?.upcast,
    behaviours,
    retryOptions,
    clock,
    scheduler,
    collector,
    processingScope,
    checkpoints,
    lockLease,
    lockOwnerInstanceId: lockOptions.lock?.processorInstanceId,
    isStoppedOrClosing,
    onReactivateForRetry: () => {
      deactivated = false;
    },
    onDeactivate: () => {
      deactivated = true;
    },
  });

  const init = async (initOptions: ScopedOptions): Promise<void> => {
    if (isInitiated) return;

    if (hooks.onInit === undefined) {
      isInitiated = true;
      return;
    }

    await processingScope(async (context) => {
      await hooks.onInit!(context);
      isInitiated = true;
    }, initOptions);
  };

  const startProcessor = (
    partialOptions: PartialHandlerContext<HandlerContext>,
    callerOptions: ScopedOptions,
    signal: AbortSignal,
  ): Promise<CurrentMessageProcessorPosition | undefined> =>
    collector.lifecycleScope(
      EmmettSpans.processor.start,
      { processorId, instanceId, type },
      async (startScope) => {
        const ensureNotAborted = () => {
          if (signal.aborted) {
            throw new EmmettError(
              `Processor '${processorId}' was stopped while starting`,
            );
          }
        };

        const runStep = async <T>(step: () => Promise<T>): Promise<T> => {
          ensureNotAborted();
          const value = await step();
          ensureNotAborted();
          return value;
        };

        const recordStarted = (
          startFromKind: 'BEGINNING' | 'END' | 'checkpoint' | 'explicit',
          checkpoint: ProcessorCheckpoint | null,
        ) => {
          const attributes = {
            ...processorIds,
            [EmmettAttributes.processor.start.from]: startFromKind,
            ...(checkpoint !== null
              ? { [EmmettAttributes.processor.checkpoint.last]: checkpoint }
              : {}),
          };
          startScope.setAttributes(
            {
              ...attributes,
              [EmmettAttributes.processor.start.result]: 'started',
            },
            { target: 'currentSpan' },
          );
          startScope.log(
            LogEvent.info(
              `${EmmettSpans.processor.start.operation}.completed`,
              {
                body: 'Processor started',
                attributes: { ...attributes },
              },
            ),
          );
        };

        const startOptions: ScopedOptions = {
          ...partialOptions,
          observabilityScope: startScope,
        };

        await runStep(() => init(startOptions));

        const {
          observabilityScope: _ignored,
          signal: _ignoredSignal,
          ...renewContext
        } = partialOptions;
        const renewHandlerContext =
          renewContext as PartialHandlerContext<HandlerContext>;
        lockLease.setRenewContext(renewHandlerContext);

        if (
          checkpoints.current !== null &&
          (!lockOptions.lock || lockLease.isAcquired)
        ) {
          recordStarted('checkpoint', checkpoints.current);
          return { lastCheckpoint: checkpoints.current };
        }

        await runStep(() =>
          lockLease.acquire(
            startScope,
            startOptions,
            renewHandlerContext,
            signal,
          ),
        );

        const resolved = await runStep(() =>
          Promise.resolve(
            processingScope(async (context) => {
              if (hooks.onStart) {
                await runStep(() =>
                  context.observabilityScope.scope(
                    EmmettSpans.processor.hooks.onStart,
                    (hookScope) =>
                      hooks.onStart!({
                        ...context,
                        observabilityScope: hookScope,
                      }),
                  ),
                );
              }

              return checkpoints.readAndResolveStart(
                startFrom,
                context,
                startOptions,
                ensureNotAborted,
              );
            }, startOptions),
          ),
        );

        recordStarted(resolved.startFromKind, resolved.checkpoint);
        return resolved.position;
      },
      callerOptions.observabilityScope,
    );

  const lifecycle = runnable<
    {
      partialOptions: PartialHandlerContext<HandlerContext>;
      callerOptions: ScopedOptions;
    },
    CurrentMessageProcessorPosition | undefined,
    ScopedOptions,
    ScopedOptions
  >({
    onStart: ({ partialOptions, callerOptions }, signal) =>
      startProcessor(partialOptions, callerOptions, signal),
    onStarted: () => {
      deactivated = false;
      lockLease.scheduleRenewal();
    },
    onAlreadyRunning: ({ callerOptions }) =>
      collector.lifecycleScope(
        EmmettSpans.processor.start,
        { processorId, instanceId, type },
        (startScope) => {
          startScope.setAttributes(
            {
              ...processorIds,
              [EmmettAttributes.processor.start.result]: 'already_active',
            },
            { target: 'currentSpan' },
          );
          return Promise.resolve(undefined);
        },
        callerOptions.observabilityScope,
      ),
    onStop: (stopOptions, { action, awaitStart }) =>
      collector.lifecycleScope(
        EmmettSpans.processor.stop,
        { processorId, instanceId, type },
        async (stopScope) => {
          lockLease.clearRenewal();
          await awaitStart();

          checkpoints.rejectWaiters(
            lifecycle.status === 'closing' ? 'closed' : action,
          );
          checkpoints.reset();

          await lockLease.release(stopScope, stopOptions);
        },
        stopOptions.observabilityScope,
      ),
    onClose: (closeOptions, { runStop, markClosed }) =>
      collector.lifecycleScope(
        EmmettSpans.processor.close,
        { processorId, instanceId, type },
        async (closeScope) => {
          const steps: OrderedStep[] = [];

          if (runStop) {
            steps.push(() =>
              runStop({ ...closeOptions, observabilityScope: closeScope }),
            );
          }

          steps.push(() => checkpoints.rejectWaiters('closed'));

          if (hooks.onClose) {
            steps.push(async () => {
              try {
                await processingScope((context) => hooks.onClose!(context), {
                  ...closeOptions,
                  observabilityScope: closeScope,
                });
              } catch (error) {
                closeScope.log(
                  LogEvent.error(
                    `${EmmettSpans.processor.close.operation}.exception`,
                    {
                      body: `Processor '${processorId}' failed in onClose hook`,
                      error,
                      attributes: { ...processorIds },
                    },
                  ),
                );
                throw error;
              }
            });
          }

          steps.push(markClosed);

          await runSteps(steps, `Processor '${processorId}' failed to close`);

          closeScope.log(
            LogEvent.info(
              `${EmmettSpans.processor.close.operation}.completed`,
              {
                body: 'Processor stopped',
                attributes: { ...processorIds },
              },
            ),
          );
        },
        closeOptions.observabilityScope,
      ),
    canRestart: () => deactivated,
    hasWorkToStop: () => lockLease.isAcquired,
    closedError: () =>
      new EmmettError(
        `Processor '${processorId}' is closed and cannot be started again`,
      ),
    stoppedWhileStartingError: () =>
      new EmmettError(`Processor '${processorId}' was stopped while starting`),
  });

  const normalizeOptions = (
    partialOptions?: PartialHandlerContext<HandlerContext>,
  ): {
    partialOptions: PartialHandlerContext<HandlerContext>;
    scopedOptions: ScopedOptions;
  } => {
    const normalized = (partialOptions ??
      {}) as PartialHandlerContext<HandlerContext>;
    return {
      partialOptions: normalized,
      scopedOptions: {
        ...normalized,
        observabilityScope: normalized.observabilityScope ?? noopScope,
      },
    };
  };

  return asyncDisposable({
    id: processorId,
    instanceId,
    type,
    canHandle,
    init: (partialOptions) =>
      init(normalizeOptions(partialOptions).scopedOptions),
    start: (partialOptions?) => {
      const { partialOptions: normalized, scopedOptions } =
        normalizeOptions(partialOptions);
      return lifecycle.start({
        partialOptions: normalized,
        callerOptions: scopedOptions,
      });
    },
    stop: (partialOptions?) =>
      lifecycle.stop(normalizeOptions(partialOptions).scopedOptions),
    close: (partialOptions?) =>
      lifecycle.close(normalizeOptions(partialOptions).scopedOptions),
    get isActive() {
      return isActive();
    },
    get lastHandledCheckpoint() {
      return checkpoints.lastHandled;
    },
    lastHandledMessageAge: () => checkpoints.lastHandledAge(clock.now()),
    whenProcessed: (
      checkpoint: ProcessorCheckpoint,
      waitOptions?: WaitOptions,
    ) =>
      checkpoints.whenProcessed(
        checkpoint,
        lifecycle.status === 'closing' || lifecycle.status === 'closed',
        waitOptions?.timeout,
      ),
    handle: async (
      messages: RecordedMessage<MessageType, MessageMetadataType>[],
      partialContext: PartialHandlerContext<HandlerContext>,
    ): Promise<BatchMessageHandlerResult> => {
      if (!isActive()) return Promise.resolve();

      return batchHandler.handle(messages, partialContext);
    },
  });
};

export const projector = <
  EventType extends Event = Event,
  EventMetaDataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
  EventPayloadType extends Event = EventType,
>(
  options: ProjectorOptions<
    EventType,
    EventMetaDataType,
    HandlerContext,
    EventPayloadType
  >,
): MessageProcessor<EventType, EventMetaDataType, HandlerContext> => {
  const {
    projection,
    processorId = getProjectorId({
      projectionName: projection.name ?? 'unknown',
    }),
    ...rest
  } = options;

  return reactor<
    EventType,
    EventMetaDataType,
    HandlerContext,
    EventPayloadType
  >({
    ...rest,
    type: MessageProcessorType.PROJECTOR,
    canHandle: projection.canHandle,
    processorId,
    messageOptions: options.projection.eventsOptions,
    hooks: {
      onInit: options.hooks?.onInit,
      onStart:
        (options.truncateOnStart && options.projection.truncate) ||
        options.hooks?.onStart
          ? async (context) => {
              if (options.truncateOnStart && options.projection.truncate)
                await options.projection.truncate(context);

              if (options.hooks?.onStart) await options.hooks?.onStart(context);
            }
          : undefined,
      onClose: options.hooks?.onClose,
      onLockRenewed: options.hooks?.onLockRenewed,
      onLockTakenOver: options.hooks?.onLockTakenOver,
    },
    eachBatch: (events, context) =>
      context.observabilityScope.scope(
        EmmettSpans.projection.handle,
        async (observabilityScope) =>
          projection.handle(events, { ...context, observabilityScope }),
        {
          target: projection.name ?? 'unnamed',
          attributes: {
            [EmmettAttributes.projection.name]: projection.name,
            [EmmettAttributes.projection.version]: projection.version ?? 1,
            [EmmettAttributes.projection.handlingType]: 'async',
            [EmmettAttributes.projection.event.count]: events.length,
          },
        },
      ),
  });
};
