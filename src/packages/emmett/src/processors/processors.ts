import {
  LogEvent,
  noopScope,
  type ObservabilityScope,
} from '@event-driven-io/almanac';
import { EmmettError } from '../errors';
import { upcastRecordedMessage } from '../eventStore';
import { withCheckpointBehaviours } from '../eventStore/eventStoreBehaviour';
import {
  EmmettAttributes,
  EmmettSpans,
  type WithObservabilityScope,
} from '../observability';
import { asyncRetry } from '../resiliency';
import { stateMachine } from '../taskProcessing/stateMachine';
import {
  DefaultMessageHandlerRetryOptions,
  type AnyMessage,
  type AnyMessageHandlerContext,
  type AnyReadEventMetadata,
  type AnyRecordedMessageMetadata,
  type BatchMessageHandlerResult,
  type CanHandle,
  type DefaultRecord,
  type Event,
  type Message,
  type PartialHandlerContext,
  type RecordedMessage,
  type SingleMessageHandlerResult,
} from '../typing';
import { systemClock } from '../utils/clock';
import { asyncDisposable } from '../utils/lifecycle/closeable';
import { Aborted, asyncAwaiter, orAborted } from '../utils/promises';
import { Scheduler, type ScheduledTask } from '../utils/scheduler';
import {
  cachedCheckpointer,
  getCheckpoint,
  noopCheckpointer,
  ProcessorCheckpoint,
  wasMessageHandled,
  type Checkpointer,
  type StoreProcessorCheckpointResult,
} from './checkpoints';
import { inMemoryCheckpointer } from './inMemoryProcessors';
import { processorCollector, processorObservability } from './observability';
import {
  batchFailureAttributes,
  messageFailureAttributes,
  processorFailureLog,
} from './observability/processorLogs';
import { processorLockLease } from './processorLockLease';
import {
  defaultProcessingMessageProcessingScope,
  withScopedMessageStore,
  withSessionStoreBehaviours,
} from './sessionScope';
import {
  defaultProcessorPartition,
  defaultProcessorVersion,
  getProcessorInstanceId,
  getProjectorId,
  MessageProcessor,
  MessageProcessorType,
  type CurrentMessageProcessorPosition,
  type MessageProcessorStartFrom,
  type ProjectorOptions,
  type ReactorOptions,
  type WaitOptions,
} from './types';

export * from './types';
export { wasMessageHandled } from './checkpoints';
export { defaultProcessingMessageProcessingScope } from './sessionScope';

const defaultProcessorRetries = 10;

/**
 * Builds a processor that calls `eachMessage` or `eachBatch` for the messages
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
  const retries = retryOptions.retries ?? defaultProcessorRetries;
  const upcast = options.messageOptions?.schema?.versioning?.upcast;

  const explicitStartCheckpoint =
    startFrom !== undefined && typeof startFrom !== 'string'
      ? startFrom.lastCheckpoint
      : null;

  const checkpointer = cachedCheckpointer(
    checkpointsOption === undefined
      ? noopCheckpointer<MessageType, MessageMetadataType, HandlerContext>()
      : tracedCheckpointer(
          withCheckpointBehaviours(
            checkpointsOption === 'DISABLED'
              ? inMemoryCheckpointer<
                  MessageType,
                  MessageMetadataType,
                  HandlerContext
                >()
              : checkpointsOption,
            behaviours,
          ),
        ),
  );

  const collector = processorCollector(processorObservability(options));
  const processorIds = {
    [EmmettAttributes.processor.id]: processorId,
    [EmmettAttributes.processor.instanceId]: instanceId,
    [EmmettAttributes.processor.type]: type,
  };

  let lastHandledCheckpoint: ProcessorCheckpoint | null = null;
  let lastHandledAt: Date | undefined = undefined;
  let failedStep:
    | {
        kind: 'message';
        message: RecordedMessage<MessageType, MessageMetadataType>;
        scope: ObservabilityScope;
        checkpoint: ProcessorCheckpoint | null;
      }
    | {
        kind: 'batch';
        messages: RecordedMessage<MessageType, MessageMetadataType>[];
        checkpoint: ProcessorCheckpoint | null;
      }
    | {
        kind: 'checkpoint';
        checkpoint: ProcessorCheckpoint | null;
      }
    | undefined;

  const currentCheckpoint = (): ProcessorCheckpoint | null =>
    checkpointer.current ??
    (lifecycle.isActive() ? explicitStartCheckpoint : null);

  const scoped = (
    partialOptions?: PartialHandlerContext<HandlerContext>,
  ): ScopedOptions => {
    const normalized = (partialOptions ??
      {}) as PartialHandlerContext<HandlerContext>;
    return {
      ...normalized,
      observabilityScope: normalized.observabilityScope ?? noopScope,
    };
  };

  const progress = checkpointProgress({
    processorId,
    instanceId,
    scheduler,
    current: currentCheckpoint,
    isClosed: () => lifecycle.isClosed(),
  });

  const resetCheckpoints = () => {
    progress.reset();
    checkpointer.invalidate();
  };

  const recordHandled = (
    message: RecordedMessage<MessageType, MessageMetadataType>,
  ) => {
    lastHandledCheckpoint = getCheckpoint(message) ?? lastHandledCheckpoint;
    lastHandledAt = message.metadata.timestamp;
  };

  const readCheckpoint = async (
    scope: ObservabilityScope,
    context: HandlerContext,
    partialContext: PartialHandlerContext<HandlerContext>,
  ): Promise<ProcessorCheckpoint | null> => {
    const { lastCheckpoint } = await checkpointer.read(
      { processorId, partition, version },
      { ...partialContext, ...context, observabilityScope: scope },
    );
    return lastCheckpoint;
  };

  const storeCheckpoint = async (
    message: RecordedMessage<MessageType, MessageMetadataType>,
    stored: ProcessorCheckpoint | null,
    context: HandlerContext,
    scope: ObservabilityScope,
  ): Promise<BatchMessageHandlerResult> => {
    let storeResult: StoreProcessorCheckpointResult;
    try {
      storeResult = await checkpointer.store(
        {
          processorId,
          version,
          message,
          lastCheckpoint: stored,
          partition,
          processorInstanceId: lockOptions.lock?.processorInstanceId,
        },
        { ...context, observabilityScope: scope },
      );
    } catch (err) {
      failedStep = {
        kind: 'checkpoint',
        checkpoint: stored ?? explicitStartCheckpoint,
      };
      throw err;
    }

    if (storeResult.success) {
      if (lockLease.isAcquired) lockLease.scheduleRenewal();
      return undefined;
    }

    const conflict = MessageProcessor.result.stop({
      reason: storeResult.reason,
    });
    if (!MessageProcessor.result.isConflict(conflict)) return undefined;

    if (conflict.reason === 'TAKEN_OVER') lockLease.markLost();
    else lockLease.clearRenewal();
    scope.setAttributes({ [EmmettAttributes.processor.result]: 'stop' });

    return conflict;
  };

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
    isActive: () => lifecycle.isActive(),
    onLockLost: () => {
      void lifecycle.stop().catch(() => {});
    },
  });

  const initProcessor = async (callerOptions: ScopedOptions): Promise<void> => {
    if (hooks.onInit) {
      await processingScope((context) => hooks.onInit!(context), callerOptions);
    }
  };

  const startProcessor = (
    callerOptions: ScopedOptions,
    signal: AbortSignal,
  ): Promise<CurrentMessageProcessorPosition | undefined> =>
    collector.lifecycleScope(
      EmmettSpans.processor.start,
      { processorId, instanceId, type },
      async (startScope) => {
        const startOptions: ScopedOptions = {
          ...callerOptions,
          signal,
          observabilityScope: startScope,
        };

        await lockLease.acquire(startScope, startOptions);
        signal.throwIfAborted();

        const initial = await processingScope(async (context) => {
          if (hooks.onStart) {
            await context.observabilityScope.scope(
              EmmettSpans.processor.hooks.onStart,
              (hookScope) =>
                hooks.onStart!({
                  ...context,
                  signal,
                  observabilityScope: hookScope,
                }),
            );
          }

          signal.throwIfAborted();
          const persisted = await readCheckpoint(
            context.observabilityScope,
            context,
            startOptions,
          );
          const initial = initialStartPosition(persisted, startFrom);
          lastHandledCheckpoint = initial.checkpoint;
          lastHandledAt = undefined;
          return initial;
        }, startOptions);

        signal.throwIfAborted();

        const startedAttributes = {
          ...processorIds,
          [EmmettAttributes.processor.start.from]: initial.kind,
          ...(initial.checkpoint !== null
            ? {
                [EmmettAttributes.processor.checkpoint.last]:
                  initial.checkpoint,
              }
            : {}),
        };
        startScope.setAttributes(
          {
            ...startedAttributes,
            [EmmettAttributes.processor.start.result]: 'started',
          },
          { target: 'currentSpan' },
        );
        startScope.log(
          LogEvent.info(`${EmmettSpans.processor.start.operation}.completed`, {
            body: 'Processor started',
            attributes: { ...startedAttributes },
          }),
        );
        return initial.position;
      },
      callerOptions.observabilityScope,
    );

  const stopProcessor = (stopOptions: ScopedOptions) =>
    collector.lifecycleScope(
      EmmettSpans.processor.stop,
      { processorId, instanceId, type },
      async (stopScope) => {
        resetCheckpoints();
        await lockLease.release(stopScope, stopOptions);
      },
      stopOptions.observabilityScope,
    );

  const closeProcessor = (callerOptions: ScopedOptions): Promise<void> => {
    resetCheckpoints();

    return collector.lifecycleScope(
      EmmettSpans.processor.close,
      { processorId, instanceId, type },
      async (closeScope) => {
        if (hooks.onClose) {
          const closeOptions: ScopedOptions = {
            ...callerOptions,
            observabilityScope: closeScope,
          };
          try {
            await processingScope(
              (context) => hooks.onClose!(context),
              closeOptions,
            );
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
        }

        closeScope.log(
          LogEvent.info(`${EmmettSpans.processor.close.operation}.completed`, {
            body: 'Processor stopped',
            attributes: { ...processorIds },
          }),
        );
      },
      callerOptions.observabilityScope,
    );
  };

  const lifecycle = processorLifecycle({
    scoped,
    init: initProcessor,
    start: startProcessor,
    stop: stopProcessor,
    close: closeProcessor,
    onRunning: () => lockLease.scheduleRenewal(),
  });

  const handleBatch =
    (
      eachBatch: (
        messages: RecordedMessage<MessageType, MessageMetadataType>[],
        context: HandlerContext,
      ) => BatchMessageHandlerResult | Promise<BatchMessageHandlerResult>,
    ) =>
    async (
      messages: RecordedMessage<MessageType, MessageMetadataType>[],
      context: HandlerContext,
    ): Promise<BatchMessageHandlerResult> => {
      const stopIndex = stopAfter ? messages.findIndex(stopAfter) : -1;
      const toHandle =
        stopIndex !== -1 ? messages.slice(0, stopIndex + 1) : messages;

      try {
        const result = await eachBatch(toHandle, context);
        if (result?.type === 'STOP') return result;
        return stopIndex !== -1
          ? {
              type: 'STOP',
              reason: 'Stop condition reached',
              lastSuccessfulMessage: toHandle[stopIndex],
            }
          : result;
      } catch (err) {
        failedStep = {
          kind: 'batch',
          messages: toHandle,
          checkpoint: currentCheckpoint(),
        };
        throw err;
      }
    };

  const handleSingleMessage = (
    eachMessage: (
      message: RecordedMessage<MessageType, MessageMetadataType>,
      context: HandlerContext,
    ) => SingleMessageHandlerResult | Promise<SingleMessageHandlerResult>,
    message: RecordedMessage<MessageType, MessageMetadataType>,
    context: HandlerContext,
    attempt: number,
  ): Promise<SingleMessageHandlerResult> =>
    collector
      .startMessageScope(
        {
          processorId,
          type,
          checkpoint: currentCheckpoint(),
          messageSource: context.messageSource,
          retryAttempt: retries > 0 ? attempt : undefined,
        },
        message,
        context.observabilityScope,
        async (messageScope) => {
          try {
            return await eachMessage(
              message,
              withScopedMessageStore(
                { ...context, observabilityScope: messageScope },
                messageScope,
              ),
            );
          } catch (err) {
            failedStep = {
              kind: 'message',
              message,
              scope: messageScope,
              checkpoint: currentCheckpoint(),
            };
            throw err;
          }
        },
      )
      .catch((err): SingleMessageHandlerResult =>
        MessageProcessor.result.stop({
          error: err as EmmettError,
          reason: 'Error during message processing',
        }),
      );

  const handleEachMessage =
    (
      eachMessage: (
        message: RecordedMessage<MessageType, MessageMetadataType>,
        context: HandlerContext,
      ) => SingleMessageHandlerResult | Promise<SingleMessageHandlerResult>,
    ) =>
    async (
      messages: RecordedMessage<MessageType, MessageMetadataType>[],
      context: HandlerContext,
      attempt: number,
    ): Promise<BatchMessageHandlerResult> => {
      let result: BatchMessageHandlerResult = undefined;

      for (let i = 0; i < messages.length; i++) {
        const message = messages[i]!;
        const outcome = await handleSingleMessage(
          eachMessage,
          message,
          context,
          attempt,
        );

        if (outcome?.type === 'STOP') {
          return {
            ...outcome,
            lastSuccessfulMessage: outcome.error ? messages[i - 1] : message,
          };
        }

        if (stopAfter?.(message)) {
          return {
            type: 'STOP',
            reason: 'Stop condition reached',
            lastSuccessfulMessage: message,
          };
        }

        if (outcome?.type === 'SKIP') {
          result = { ...outcome, lastSuccessfulMessage: message };
        }
      }

      return result;
    };

  const handleMessages =
    'eachBatch' in options && options.eachBatch
      ? handleBatch(options.eachBatch)
      : handleEachMessage(options.eachMessage);

  const runAttempt = async (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    partialContext: PartialHandlerContext<HandlerContext>,
    scope: ObservabilityScope,
    attempt: number,
  ): Promise<BatchMessageHandlerResult> => {
    const result = await processingScope(
      async (context) => {
        const stored = await readCheckpoint(scope, context, partialContext);
        const checkpoint = stored ?? explicitStartCheckpoint;

        const { unhandled, lastMessage } = filterMessages(messages, {
          checkpoint,
          hasCheckpointer: checkpointsOption !== undefined,
          upcast,
          canHandle,
        });

        const batchResult = await handleMessages(
          unhandled,
          {
            ...withSessionStoreBehaviours(context, behaviours),
            ...(partialContext.messageSource
              ? { messageSource: partialContext.messageSource }
              : {}),
            ...(partialContext.signal ? { signal: partialContext.signal } : {}),
            observabilityScope: scope,
          },
          attempt,
        );

        const checkpointMessage = (
          batchResult?.type === 'STOP'
            ? batchResult.lastSuccessfulMessage
            : lastMessage
        ) as RecordedMessage<MessageType, MessageMetadataType> | undefined;

        if (checkpointMessage) {
          const conflict = await storeCheckpoint(
            checkpointMessage,
            stored,
            context,
            scope,
          );
          if (conflict) return conflict;

          recordHandled(checkpointMessage);
        }

        scope.setAttributes({
          [EmmettAttributes.processor.result]:
            batchResult?.type.toLowerCase() ?? 'ack',
        });

        return batchResult?.type === 'STOP' ? batchResult : undefined;
      },
      { ...partialContext, observabilityScope: scope },
    );

    if (result?.type === 'STOP' && result.reason === 'TAKEN_OVER') {
      await lockLease.notifyTakenOver(scope);
    }

    if (MessageProcessor.result.isSuccess(result)) progress.notify();
    return result;
  };

  const handleBatchWithRetries = async (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    partialContext: PartialHandlerContext<HandlerContext>,
    scope: ObservabilityScope,
  ): Promise<BatchMessageHandlerResult> => {
    let stoppedResult: BatchMessageHandlerResult = undefined;

    const logFailure = (error: unknown, retryAttempt?: number) => {
      if (!failedStep) return;

      if (failedStep.kind === 'message') {
        failedStep.scope.log(
          processorFailureLog(
            EmmettSpans.processor.message.handle.operation,
            'message handling failed',
            error,
            messageFailureAttributes(
              processorIds,
              failedStep.checkpoint,
              failedStep.message,
            ),
            retryAttempt,
          ),
        );
        return;
      }

      if (failedStep.kind === 'batch') {
        scope.log(
          processorFailureLog(
            EmmettSpans.processor.handle.operation,
            'batch handling failed',
            error,
            batchFailureAttributes(
              processorIds,
              failedStep.checkpoint,
              failedStep.messages,
            ),
            retryAttempt,
          ),
        );
        return;
      }

      scope.log(
        processorFailureLog(
          EmmettSpans.processor.handle.operation,
          'checkpoint storing failed',
          error,
          {
            ...processorIds,
            ...(failedStep.checkpoint !== null
              ? {
                  [EmmettAttributes.processor.checkpoint.before]:
                    failedStep.checkpoint,
                }
              : {}),
          },
          retryAttempt,
        ),
      );
    };

    try {
      return await asyncRetry(
        async (attempt) => {
          if (!lifecycle.isActive()) return undefined;

          failedStep = undefined;
          stoppedResult = undefined;

          try {
            const result = await runAttempt(
              messages,
              partialContext,
              scope,
              attempt,
            );

            if (MessageProcessor.result.isError(result)) {
              stoppedResult = result;
              throw result.error;
            }

            return result;
          } catch (error) {
            checkpointer.invalidate();
            throw error;
          }
        },
        {
          ...retryOptions,
          retries,
          shouldRetryError: (error) =>
            lifecycle.isActive() &&
            (retryOptions.shouldRetryError?.(error) ?? true),
          onRetry: (error, attempt) => {
            logFailure(error, attempt);
            retryOptions.onRetry?.(error, attempt);
          },
          onStop: ({ attempt, reason, error }) => {
            logFailure(error);
            if (retries > 0) {
              scope.setAttributes(
                {
                  [EmmettAttributes.processor.retry.attempt]: attempt,
                  [EmmettAttributes.processor.retry.decision]:
                    !lifecycle.isActive() || reason === 'aborted'
                      ? 'closed'
                      : reason,
                },
                { target: 'currentSpan' },
              );
            }
          },
        },
        { clock, scheduler, signal: partialContext.signal },
      );
    } catch (error) {
      if (stoppedResult !== undefined) return stoppedResult;
      throw error;
    }
  };

  return asyncDisposable({
    id: processorId,
    instanceId,
    type,
    canHandle,
    init: lifecycle.init,
    start: lifecycle.start,
    stop: lifecycle.stop,
    close: lifecycle.close,
    get isActive() {
      return lifecycle.isActive();
    },
    get lastHandledCheckpoint() {
      return lastHandledCheckpoint;
    },
    lastHandledMessageAge: () =>
      lastHandledAt !== undefined
        ? (clock.now() - lastHandledAt.getTime()) / 1000
        : undefined,
    whenProcessed: progress.whenProcessed,
    handle: async (
      messages: RecordedMessage<MessageType, MessageMetadataType>[],
      partialContext: PartialHandlerContext<HandlerContext>,
    ): Promise<BatchMessageHandlerResult> => {
      if (!lifecycle.isActive()) return Promise.resolve();

      try {
        const result = await collector.startScope(
          {
            processorId,
            type,
            checkpoint: currentCheckpoint(),
            messageSource: partialContext.messageSource,
          },
          messages,
          (scope) => handleBatchWithRetries(messages, partialContext, scope),
        );

        if (result?.type === 'STOP') {
          await lifecycle.stop(partialContext).catch(() => {});
        }

        return result;
      } catch (err) {
        await lifecycle.stop(partialContext).catch(() => {});
        return {
          type: 'STOP',
          error: err as EmmettError,
          reason: 'Error during message processing',
        };
      }
    },
  });
};

/**
 * Builds a projector processor wrapping a projection definition.
 *
 * @param options Projection definition and processor options.
 * @returns A processor to pass to a consumer.
 */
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

type ProcessorStatus =
  | 'uninitialized'
  | 'initializing'
  | 'stopped'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'closing'
  | 'closed';

type ProcessorEvent = 'init' | 'start' | 'stop' | 'close';

const processorLifecycle = <
  HandlerContext extends AnyMessageHandlerContext,
>(options: {
  scoped: (
    partialOptions?: PartialHandlerContext<HandlerContext>,
  ) => WithObservabilityScope<PartialHandlerContext<HandlerContext>>;
  init: (
    payload: WithObservabilityScope<PartialHandlerContext<HandlerContext>>,
  ) => Promise<void>;
  start: (
    payload: WithObservabilityScope<PartialHandlerContext<HandlerContext>>,
    signal: AbortSignal,
  ) => Promise<CurrentMessageProcessorPosition | undefined>;
  stop: (
    payload: WithObservabilityScope<PartialHandlerContext<HandlerContext>>,
  ) => Promise<void>;
  close: (
    payload: WithObservabilityScope<PartialHandlerContext<HandlerContext>>,
  ) => Promise<void>;
  onRunning: () => void;
}) => {
  type ScopedOptions = WithObservabilityScope<
    PartialHandlerContext<HandlerContext>
  >;

  const machine = stateMachine<ProcessorStatus, ProcessorEvent, ScopedOptions>({
    initial: 'uninitialized',
    states: {
      uninitialized: {
        on: {
          init: 'initializing',
          start: ['initializing', 'starting'],
          stop: 'uninitialized',
          close: 'closing',
        },
      },
      initializing: {
        run: options.init,
        then: 'stopped',
        catch: 'uninitialized',
      },
      stopped: {
        on: {
          init: 'stopped',
          start: 'starting',
          stop: 'stopped',
          close: 'closing',
        },
      },
      starting: {
        run: options.start,
        then: 'running',
        catch: 'stopping',
        on: { stop: 'stopping', close: ['stopping', 'closing'] },
      },
      running: {
        onEnter: options.onRunning,
        on: {
          init: 'running',
          start: 'running',
          stop: 'stopping',
          close: ['stopping', 'closing'],
        },
      },
      stopping: {
        run: options.stop,
        then: 'stopped',
        catch: 'stopped',
      },
      closing: {
        run: options.close,
        then: 'closed',
        catch: 'closed',
      },
      closed: {
        on: { stop: 'closed', close: 'closed' },
      },
    },
  });

  const send = <Result = void>(
    event: ProcessorEvent,
    partialOptions?: PartialHandlerContext<HandlerContext>,
    signal?: AbortSignal,
  ): Promise<Result> =>
    machine.send<Result>(
      event,
      options.scoped(partialOptions),
      signal ? { abort: { signal } } : undefined,
    );

  return {
    isActive: (): boolean => machine.status === 'running',
    isClosed: (): boolean =>
      machine.status === 'closing' || machine.status === 'closed',
    init: (partialOptions?: PartialHandlerContext<HandlerContext>) =>
      send('init', partialOptions),
    start: (partialOptions?: PartialHandlerContext<HandlerContext>) =>
      send<CurrentMessageProcessorPosition | undefined>(
        'start',
        partialOptions,
        partialOptions?.signal,
      ),
    stop: (partialOptions?: PartialHandlerContext<HandlerContext>) =>
      send('stop', partialOptions),
    close: (partialOptions?: PartialHandlerContext<HandlerContext>) =>
      send('close', partialOptions),
  };
};

const tracedCheckpointer = <
  MessageType extends Message,
  MessageMetadataType extends AnyReadEventMetadata,
  HandlerContext extends DefaultRecord,
>(
  inner: Checkpointer<MessageType, MessageMetadataType, HandlerContext>,
): Checkpointer<MessageType, MessageMetadataType, HandlerContext> => ({
  ...inner,
  read: (options, context) => {
    const scope = (context as { observabilityScope?: ObservabilityScope })
      .observabilityScope;
    if (!scope) return inner.read(options, context);

    return scope.scope(
      EmmettSpans.processor.checkpoint.read,
      async (readScope) => {
        const result = await inner.read(options, {
          ...context,
          observabilityScope: readScope,
        });
        if (result.lastCheckpoint !== null) {
          readScope.setAttributes(
            {
              [EmmettAttributes.processor.checkpoint.last]:
                result.lastCheckpoint,
            },
            { target: 'currentSpan' },
          );
        }
        return result;
      },
    );
  },
  store: async (options, context) => {
    const result = await inner.store(options, context);
    const scope = (context as { observabilityScope?: ObservabilityScope })
      .observabilityScope;
    if (scope && result.success && result.newCheckpoint !== null) {
      scope.setAttributes({
        [EmmettAttributes.processor.checkpoint.after]: result.newCheckpoint,
      });
    }
    return result;
  },
});

const filterMessages = <
  MessageType extends Message,
  MessageMetadataType extends AnyReadEventMetadata,
  MessagePayloadType extends Message,
>(
  messages: RecordedMessage<MessageType, MessageMetadataType>[],
  options: {
    checkpoint: ProcessorCheckpoint | null;
    hasCheckpointer: boolean;
    upcast?: (event: MessagePayloadType) => MessageType;
    canHandle?: CanHandle<MessageType>;
  },
) => {
  let cursor = options.checkpoint;
  let lastMessage:
    RecordedMessage<MessageType, MessageMetadataType> | undefined;
  const unhandled: RecordedMessage<MessageType, MessageMetadataType>[] = [];

  for (const message of messages) {
    if (wasMessageHandled(message, cursor)) continue;
    if (options.hasCheckpointer) cursor = getCheckpoint(message) ?? cursor;

    lastMessage = message;
    const upcasted = upcastRecordedMessage(
      message as unknown as RecordedMessage<
        MessagePayloadType,
        MessageMetadataType
      >,
      options.upcast ? { upcast: options.upcast } : undefined,
    );
    if (!options.canHandle || options.canHandle.includes(upcasted.type)) {
      unhandled.push(upcasted);
    }
  }

  return { unhandled, lastMessage };
};

const initialStartPosition = (
  stored: ProcessorCheckpoint | null,
  startFrom: MessageProcessorStartFrom | undefined,
): {
  position: CurrentMessageProcessorPosition;
  kind: 'BEGINNING' | 'END' | 'checkpoint' | 'explicit';
  checkpoint: ProcessorCheckpoint | null;
} => {
  if (stored !== null) {
    return {
      position: { lastCheckpoint: stored },
      kind: 'checkpoint',
      checkpoint: stored,
    };
  }

  if (startFrom !== undefined && typeof startFrom !== 'string') {
    return {
      position: startFrom,
      kind: 'explicit',
      checkpoint: startFrom.lastCheckpoint,
    };
  }

  const kind: 'BEGINNING' | 'END' = startFrom === 'END' ? 'END' : 'BEGINNING';
  return { position: kind, kind, checkpoint: null };
};

const checkpointProgress = (options: {
  processorId: string;
  instanceId: string;
  scheduler: Scheduler;
  current: () => ProcessorCheckpoint | null;
  isClosed: () => boolean;
}) => {
  const { processorId, instanceId, scheduler, current, isClosed } = options;
  let gate = asyncAwaiter<'progress' | 'reset'>();

  const wake = (event: 'progress' | 'reset') => {
    const currentGate = gate;
    gate = asyncAwaiter<'progress' | 'reset'>();
    currentGate.resolve(event);
  };

  const hasProcessed = (target: ProcessorCheckpoint): boolean => {
    const position = current();
    return (
      position !== null && ProcessorCheckpoint.compare(position, target) >= 0
    );
  };

  const stoppedError = (
    target: ProcessorCheckpoint,
    action: 'stopped' | 'closed',
    last: ProcessorCheckpoint | null,
  ) =>
    new EmmettError(
      `Processor ${processorId} with instance id ${instanceId} was ${action} before reaching checkpoint ${target} (last processed checkpoint: ${last ?? 'none'})`,
    );

  return {
    notify: () => wake('progress'),
    reset: () => wake('reset'),
    whenProcessed: async (
      target: ProcessorCheckpoint,
      waitOptions?: WaitOptions,
    ): Promise<void> => {
      const timeout = waitOptions?.timeout;
      const timeoutController =
        timeout !== undefined ? new AbortController() : undefined;
      const timer: ScheduledTask | undefined = timeoutController
        ? scheduler.schedule(() => timeoutController.abort(), timeout!)
        : undefined;

      try {
        while (!hasProcessed(target)) {
          const lastKnown = current();
          if (isClosed()) throw stoppedError(target, 'closed', lastKnown);

          const outcome = await orAborted(gate.wait, timeoutController?.signal);

          if (outcome === Aborted) {
            throw new EmmettError(
              `Processor ${processorId} with instance id ${instanceId} did not process checkpoint ${target} within ${timeout}ms (last processed checkpoint: ${lastKnown ?? 'none'})`,
            );
          }

          if (outcome === 'reset') {
            throw stoppedError(target, 'stopped', lastKnown);
          }
        }
      } finally {
        timer?.cancel();
      }
    },
  };
};
