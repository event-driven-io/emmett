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
  getCheckpoint,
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

type ProcessorStatus =
  'stopped' | 'starting' | 'running' | 'stopping' | 'closing' | 'closed';

type ProcessorEvent = 'start' | 'stop' | 'close';

type RetryDecision =
  'retry' | 'closed' | 'not_retryable' | 'attempts_exhausted';

type AttemptContext = {
  readonly number: number;
  readonly willRetry: (error: unknown) => boolean;
};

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

  const checkpointer =
    checkpointsOption === undefined
      ? undefined
      : cachedCheckpointer(
          tracedCheckpointer(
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

  let isInitiated = false;
  let currentCheckpoint: ProcessorCheckpoint | null = null;
  let lastHandledCheckpoint: ProcessorCheckpoint | null = null;
  let lastHandledAt: Date | undefined = undefined;

  const isActive = (): boolean => lifecycle.status === 'running';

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
    current: () => currentCheckpoint,
    isClosed: () =>
      lifecycle.status === 'closing' || lifecycle.status === 'closed',
  });

  const resetCheckpoints = () => {
    progress.reset();
    checkpointer?.invalidate();
    currentCheckpoint = null;
    lastHandledCheckpoint = null;
    lastHandledAt = undefined;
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
    if (!checkpointer) return null;

    const { lastCheckpoint } = await checkpointer.read(
      { processorId, partition, version },
      { ...partialContext, ...context, observabilityScope: scope },
    );
    return lastCheckpoint;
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
    isActive,
    onLockLost: () => {
      checkpointer?.invalidate();
      currentCheckpoint = null;
      if (lifecycle.status === 'running') {
        void lifecycle.send('stop').catch(() => {});
      }
    },
  });

  const init = async (initOptions: ScopedOptions): Promise<void> => {
    initOptions.signal?.throwIfAborted();
    if (isInitiated) return;

    if (hooks.onInit === undefined) {
      isInitiated = true;
      return;
    }

    await processingScope(async (context) => {
      await hooks.onInit!({
        ...context,
        ...(initOptions.signal ? { signal: initOptions.signal } : {}),
      });
      isInitiated = true;
    }, initOptions);
  };

  const startProcessor = (
    payload: ScopedOptions | undefined,
    signal: AbortSignal,
  ): Promise<CurrentMessageProcessorPosition | undefined> => {
    const callerOptions = payload ?? scoped();
    const startSignal = callerOptions.signal
      ? AbortSignal.any([callerOptions.signal, signal])
      : signal;

    return collector.lifecycleScope(
      EmmettSpans.processor.start,
      { processorId, instanceId, type },
      async (startScope) => {
        const startOptions: ScopedOptions = {
          ...callerOptions,
          signal: startSignal,
          observabilityScope: startScope,
        };

        try {
          await init(startOptions);
          await lockLease.acquire(startScope, startOptions);
          startSignal.throwIfAborted();

          const initial = await processingScope(async (context) => {
            if (hooks.onStart) {
              await context.observabilityScope.scope(
                EmmettSpans.processor.hooks.onStart,
                (hookScope) =>
                  hooks.onStart!({
                    ...context,
                    signal: startSignal,
                    observabilityScope: hookScope,
                  }),
              );
            }

            startSignal.throwIfAborted();
            const persisted = await readCheckpoint(
              context.observabilityScope,
              context,
              startOptions,
            );
            const initial = initialStartPosition(persisted, startFrom);
            currentCheckpoint = initial.checkpoint;
            lastHandledCheckpoint = initial.checkpoint;
            lastHandledAt = undefined;
            return initial;
          }, startOptions);

          startSignal.throwIfAborted();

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
            LogEvent.info(
              `${EmmettSpans.processor.start.operation}.completed`,
              {
                body: 'Processor started',
                attributes: { ...startedAttributes },
              },
            ),
          );
          return initial.position;
        } catch (error) {
          if (signal.aborted) return undefined;
          throw error;
        }
      },
      callerOptions.observabilityScope,
    );
  };

  const stopProcessor = (payload?: ScopedOptions) => {
    const stopOptions = payload ?? scoped();

    return collector.lifecycleScope(
      EmmettSpans.processor.stop,
      { processorId, instanceId, type },
      async (stopScope) => {
        resetCheckpoints();
        await lockLease.release(stopScope, stopOptions);
      },
      stopOptions.observabilityScope,
    );
  };

  const closeProcessor = (payload?: ScopedOptions): Promise<void> => {
    resetCheckpoints();
    const callerOptions = payload ?? scoped();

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

  const lifecycle = stateMachine<
    ProcessorStatus,
    ProcessorEvent,
    ScopedOptions | undefined
  >({
    initial: 'stopped',
    states: {
      stopped: {
        on: { start: 'starting', stop: 'stopped', close: 'closing' },
      },
      starting: {
        run: startProcessor,
        then: 'running',
        catch: 'stopping',
        on: { stop: 'stopping', close: ['stopping', 'closing'] },
      },
      running: {
        onEnter: () => lockLease.scheduleRenewal(),
        on: {
          start: 'running',
          stop: 'stopping',
          close: ['stopping', 'closing'],
        },
      },
      stopping: {
        run: stopProcessor,
        then: 'stopped',
        catch: 'stopped',
      },
      closing: {
        run: closeProcessor,
        then: 'closed',
        catch: 'closed',
      },
      closed: {
        on: { stop: 'closed', close: 'closed' },
      },
    },
  });

  const sendLifecycle = <Result = void>(
    event: ProcessorEvent,
    partialOptions?: PartialHandlerContext<HandlerContext>,
  ): Promise<Result> => lifecycle.send<Result>(event, scoped(partialOptions));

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
      attempt?: AttemptContext,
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
        context.observabilityScope.log(
          processorFailureLog(
            EmmettSpans.processor.handle.operation,
            'batch handling failed',
            err,
            batchFailureAttributes(processorIds, currentCheckpoint, toHandle),
            attempt?.willRetry(err) ? attempt.number : undefined,
          ),
        );
        throw err;
      }
    };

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
      attempt?: AttemptContext,
    ): Promise<BatchMessageHandlerResult> => {
      let result: BatchMessageHandlerResult = undefined;

      for (let i = 0; i < messages.length; i++) {
        const message = messages[i]!;
        const outcome = await collector
          .startMessageScope(
            {
              processorId,
              type,
              checkpoint: currentCheckpoint,
              messageSource: context.messageSource,
            },
            message,
            context.observabilityScope,
            async (messageScope) => {
              if (attempt && retries > 0) {
                messageScope.setAttributes(
                  {
                    [EmmettAttributes.processor.retry.attempt]: attempt.number,
                  },
                  { target: 'currentSpan' },
                );
              }
              try {
                return await eachMessage(
                  message,
                  withScopedMessageStore(
                    { ...context, observabilityScope: messageScope },
                    messageScope,
                  ),
                );
              } catch (err) {
                messageScope.log(
                  processorFailureLog(
                    EmmettSpans.processor.message.handle.operation,
                    'message handling failed',
                    err,
                    messageFailureAttributes(
                      processorIds,
                      currentCheckpoint,
                      message,
                    ),
                    attempt?.willRetry(err) ? attempt.number : undefined,
                  ),
                );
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

  const storeCheckpoint = async (
    message: RecordedMessage<MessageType, MessageMetadataType>,
    stored: ProcessorCheckpoint | null,
    context: HandlerContext,
    scope: ObservabilityScope,
    attempt?: AttemptContext,
  ): Promise<StoreProcessorCheckpointResult> => {
    try {
      return await checkpointer!.store(
        {
          processorId,
          version,
          message,
          lastCheckpoint: stored,
          partition,
          processorInstanceId: lockOptions.lock?.processorInstanceId,
        },
        context,
      );
    } catch (err) {
      scope.log(
        processorFailureLog(
          EmmettSpans.processor.handle.operation,
          'checkpoint storing failed',
          err,
          {
            ...processorIds,
            ...(currentCheckpoint !== null
              ? {
                  [EmmettAttributes.processor.checkpoint.before]:
                    currentCheckpoint,
                }
              : {}),
          },
          attempt?.willRetry(err) ? attempt.number : undefined,
        ),
      );
      throw err;
    }
  };

  const runAttempt = async (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    partialContext: PartialHandlerContext<HandlerContext>,
    scope: ObservabilityScope,
    attempt?: AttemptContext,
  ): Promise<BatchMessageHandlerResult> => {
    const result = await processingScope(
      async (context): Promise<BatchMessageHandlerResult> => {
        const stored = await readCheckpoint(scope, context, partialContext);
        currentCheckpoint = stored ?? explicitStartCheckpoint;

        const { aboveCheckpoint, unhandled } = filterMessages(messages, {
          checkpoint: currentCheckpoint,
          hasCheckpointer: checkpointer !== undefined,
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
            : aboveCheckpoint[aboveCheckpoint.length - 1]
        ) as RecordedMessage<MessageType, MessageMetadataType> | undefined;

        if (checkpointMessage && checkpointer) {
          const storeResult = await storeCheckpoint(
            checkpointMessage,
            stored,
            context,
            scope,
            attempt,
          );

          if (
            !storeResult.success &&
            (storeResult.reason === 'TAKEN_OVER' ||
              storeResult.reason === 'MISMATCH')
          ) {
            currentCheckpoint = null;
            if (storeResult.reason === 'TAKEN_OVER') lockLease.markLost();
            else lockLease.clearRenewal();
            scope.setAttributes({
              [EmmettAttributes.processor.result]: 'stop',
            });
            return {
              type: 'STOP',
              reason: storeResult.reason,
              error: new EmmettError(
                storeResult.reason === 'TAKEN_OVER'
                  ? `Processor '${processorId}' lock was taken over by another instance`
                  : `Processor '${processorId}' checkpoint did not match stored checkpoint`,
              ),
            };
          }

          if (storeResult.success) {
            currentCheckpoint = storeResult.newCheckpoint;
            if (lockLease.isAcquired) lockLease.scheduleRenewal();
            scope.setAttributes({
              [EmmettAttributes.processor.checkpoint.after]:
                storeResult.newCheckpoint ?? undefined,
            });
          }
        }

        if (checkpointMessage) recordHandled(checkpointMessage);

        scope.setAttributes({
          [EmmettAttributes.processor.result]:
            batchResult?.type.toLowerCase() ?? 'ack',
        });

        return batchResult?.type === 'STOP' ? batchResult : undefined;
      },
      { ...partialContext, observabilityScope: scope },
    );

    if (
      result?.type === 'STOP' &&
      result.error !== undefined &&
      (result.reason === 'TAKEN_OVER' || result.reason === 'MISMATCH')
    ) {
      if (result.reason === 'TAKEN_OVER') {
        await lockLease.notifyTakenOver(scope);
      }
      return { type: 'STOP', reason: result.reason };
    }

    if (MessageProcessor.result.isError(result)) {
      currentCheckpoint = null;
      checkpointer?.invalidate();
    }

    progress.notify();
    return result;
  };

  const handleBatchWithRetries = async (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    partialContext: PartialHandlerContext<HandlerContext>,
    scope: ObservabilityScope,
  ): Promise<BatchMessageHandlerResult> => {
    let attempt = 0;
    let lastAttempt: Promise<BatchMessageHandlerResult> =
      Promise.resolve(undefined);
    let decision: RetryDecision | undefined;

    const decideRetry = (error: unknown): RetryDecision =>
      (decision ??=
        !isActive() || partialContext.signal?.aborted
          ? 'closed'
          : !(retryOptions.shouldRetryError?.(error) ?? true)
            ? 'not_retryable'
            : attempt > retries
              ? 'attempts_exhausted'
              : 'retry');

    await asyncRetry(
      async () => {
        if (!isActive()) return;

        attempt++;
        decision = undefined;
        lastAttempt = runAttempt(messages, partialContext, scope, {
          number: attempt,
          willRetry: (error) => decideRetry(error) === 'retry',
        });

        const result = await lastAttempt.catch((error) =>
          MessageProcessor.result.stop({
            error: error as EmmettError,
            reason: 'Error during message processing',
          }),
        );
        if (!MessageProcessor.result.isError(result)) return;

        if (decideRetry(result.error) !== 'retry' && retries > 0) {
          scope.setAttributes(
            {
              [EmmettAttributes.processor.retry.attempt]: attempt,
              [EmmettAttributes.processor.retry.decision]: decision,
            },
            { target: 'currentSpan' },
          );
        }
        throw result.error;
      },
      {
        ...retryOptions,
        retries,
        shouldRetryError: () => decision === 'retry',
      },
      { clock, scheduler, signal: partialContext.signal },
    ).catch(() => undefined);

    return lastAttempt;
  };

  return asyncDisposable({
    id: processorId,
    instanceId,
    type,
    canHandle,
    init: (partialOptions) => init(scoped(partialOptions)),
    start: (partialOptions) =>
      sendLifecycle<CurrentMessageProcessorPosition | undefined>(
        'start',
        partialOptions,
      ),
    stop: (partialOptions) => sendLifecycle('stop', partialOptions),
    close: (partialOptions?: PartialHandlerContext<HandlerContext>) =>
      sendLifecycle('close', partialOptions),
    get isActive() {
      return isActive();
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
      if (!isActive()) return Promise.resolve();

      try {
        const result = await collector.startScope(
          {
            processorId,
            type,
            checkpoint: currentCheckpoint,
            messageSource: partialContext.messageSource,
          },
          messages,
          (scope) => handleBatchWithRetries(messages, partialContext, scope),
        );

        if (result?.type === 'STOP') {
          await sendLifecycle('stop', partialContext).catch(() => {});
        }

        return result;
      } catch (err) {
        await sendLifecycle('stop', partialContext).catch(() => {});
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
});

const cachedCheckpointer = <
  MessageType extends Message,
  MessageMetadataType extends AnyReadEventMetadata,
  HandlerContext extends DefaultRecord,
>(
  inner: Checkpointer<MessageType, MessageMetadataType, HandlerContext>,
): Checkpointer<MessageType, MessageMetadataType, HandlerContext> & {
  invalidate: () => void;
} => {
  let cached: ProcessorCheckpoint | null | undefined = undefined;

  return {
    invalidate: () => {
      cached = undefined;
    },
    read: async (options, context) => {
      if (cached !== undefined) return { lastCheckpoint: cached };

      const result = await inner.read(options, context);
      cached = result.lastCheckpoint;
      return result;
    },
    store: async (options, context) => {
      try {
        const result = await inner.store(options, context);
        if (result.success) cached = result.newCheckpoint;
        else if (result.reason === 'TAKEN_OVER' || result.reason === 'MISMATCH')
          cached = undefined;
        return result;
      } catch (err) {
        cached = undefined;
        throw err;
      }
    },
    reset: async (options, context) => {
      cached = undefined;
      return inner.reset(options, context);
    },
  };
};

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
  const aboveCheckpoint = options.hasCheckpointer
    ? messages.filter((message) => {
        if (wasMessageHandled(message, cursor)) return false;
        cursor = getCheckpoint(message) ?? cursor;
        return true;
      })
    : messages.filter(
        (message) => !wasMessageHandled(message, options.checkpoint),
      );

  const unhandled = aboveCheckpoint
    .map((message) =>
      upcastRecordedMessage(
        message as unknown as RecordedMessage<
          MessagePayloadType,
          MessageMetadataType
        >,
        options.upcast ? { upcast: options.upcast } : undefined,
      ),
    )
    .filter(
      (message) =>
        !options.canHandle || options.canHandle.includes(message.type),
    );

  return { aboveCheckpoint, unhandled };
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
  let progressGate = asyncAwaiter<'progress'>();
  let resetGate = asyncAwaiter<'reset'>();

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
    notify: () => {
      const gate = progressGate;
      progressGate = asyncAwaiter<'progress'>();
      gate.resolve('progress');
    },
    reset: () => {
      const gate = resetGate;
      resetGate = asyncAwaiter<'reset'>();
      gate.resolve('reset');
    },
    whenProcessed: async (
      target: ProcessorCheckpoint,
      waitOptions?: WaitOptions,
    ): Promise<void> => {
      const timeout = waitOptions?.timeout;
      let timer: ScheduledTask | undefined;
      const timeoutController =
        timeout !== undefined ? new AbortController() : undefined;

      if (timeoutController) {
        timer = scheduler.schedule(() => timeoutController.abort(), timeout!);
      }

      try {
        while (!hasProcessed(target)) {
          const lastKnown = current();
          if (isClosed()) throw stoppedError(target, 'closed', lastKnown);

          const outcome = await orAborted(
            Promise.race([progressGate.wait, resetGate.wait]),
            timeoutController?.signal,
          );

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
