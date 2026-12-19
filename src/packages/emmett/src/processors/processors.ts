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
import { asyncRetry, type AsyncRetryOptions } from '../resiliency';
import { stateMachine } from '../taskProcessing/stateMachine';
import {
  DefaultMessageHandlerRetryOptions,
  type AnyMessage,
  type AnyMessageHandlerContext,
  type AnyReadEventMetadata,
  type AnyRecordedMessageMetadata,
  type BatchMessageHandlerResult,
  type CanHandle,
  type Event,
  type Message,
  type PartialHandlerContext,
  type RecordedMessage,
  type SingleMessageHandlerResult,
} from '../typing';
import { systemClock } from '../utils/clock';
import { asyncDisposable } from '../utils/lifecycle/closeable';
import { Scheduler } from '../utils/scheduler';
import {
  getCheckpoint,
  wasMessageHandled,
  type ProcessorCheckpoint,
} from './checkpoints';
import { inMemoryCheckpointer } from './inMemoryProcessors';
import { processorCollector, processorObservability } from './observability';
import {
  batchFailureAttributes,
  messageFailureAttributes,
  processorFailureLog,
} from './observability/processorLogs';
import { processorCheckpoints } from './processorCheckpoints';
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
  type ProjectorOptions,
  type ReactorOptions,
} from './types';

export * from './types';
export { wasMessageHandled } from './checkpoints';
export { defaultProcessingMessageProcessingScope } from './sessionScope';

const defaultProcessorRetries = 10;

type ProcessorStatus =
  | 'stopped'
  | 'starting'
  | 'running'
  | 'inactive'
  | 'stopping'
  | 'closing'
  | 'closed';

type ProcessorEvent = 'start' | 'stop' | 'close' | 'deactivate';

type RetryDecision =
  'retry' | 'closed' | 'not_retryable' | 'attempts_exhausted';

type BatchAttempt = {
  number: number;
  willRetry: (error: unknown) => boolean;
  decision: (error: unknown) => RetryDecision;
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

  const checkpoints = processorCheckpoints({
    processorId,
    instanceId,
    partition,
    version,
    startFrom,
    checkpointer,
    lockOwnerId: lockOptions.lock?.processorInstanceId,
    clock,
    scheduler,
    isClosed: () =>
      lifecycle.status === 'closing' || lifecycle.status === 'closed',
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
      checkpoints.invalidate();
      if (lifecycle.status === 'running') {
        void lifecycle.send('deactivate').catch(() => {});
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

            return checkpoints.load(
              context.observabilityScope,
              context,
              startOptions,
            );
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
        checkpoints.reset();
        await lockLease.release(stopScope, stopOptions);
      },
      stopOptions.observabilityScope,
    );
  };

  const closeProcessor = (payload?: ScopedOptions): Promise<void> => {
    checkpoints.reset();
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
          deactivate: 'inactive',
        },
      },
      inactive: {
        onEnter: () => lockLease.clearRenewal(),
        on: {
          start: 'starting',
          stop: 'stopping',
          close: ['stopping', 'closing'],
          deactivate: 'inactive',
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
      attempt?: BatchAttempt,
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
            batchFailureAttributes(processorIds, checkpoints.current, toHandle),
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
      attempt?: BatchAttempt,
    ): Promise<BatchMessageHandlerResult> => {
      let result: BatchMessageHandlerResult = undefined;

      for (let i = 0; i < messages.length; i++) {
        const message = messages[i]!;
        const outcome = await collector
          .startMessageScope(
            {
              processorId,
              type,
              checkpoint: checkpoints.current,
              messageSource: context.messageSource,
            },
            message,
            context.observabilityScope,
            async (messageScope) => {
              if (attempt) {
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
                      checkpoints.current,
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

  const commitCheckpoint = async (
    result: BatchMessageHandlerResult,
    aboveCheckpoint: RecordedMessage<MessageType, MessageMetadataType>[],
    context: HandlerContext,
    scope: ObservabilityScope,
  ): Promise<BatchMessageHandlerResult> => {
    const checkpointMessage = (
      result?.type === 'STOP'
        ? result.lastSuccessfulMessage
        : aboveCheckpoint[aboveCheckpoint.length - 1]
    ) as RecordedMessage<MessageType, MessageMetadataType> | undefined;

    const storeOutcome = await checkpoints.store(
      checkpointMessage,
      context,
      scope,
    );

    if (storeOutcome === 'stored' && lockLease.isAcquired) {
      lockLease.scheduleRenewal();
    }

    if (storeOutcome === 'TAKEN_OVER' || storeOutcome === 'MISMATCH') {
      if (storeOutcome === 'TAKEN_OVER') lockLease.markLost();
      else lockLease.clearRenewal();
      scope.setAttributes({ [EmmettAttributes.processor.result]: 'stop' });
      return {
        type: 'STOP',
        reason: storeOutcome,
        error: new EmmettError(
          storeOutcome === 'TAKEN_OVER'
            ? `Processor '${processorId}' lock was taken over by another instance`
            : `Processor '${processorId}' checkpoint did not match stored checkpoint`,
        ),
      };
    }

    scope.setAttributes({
      [EmmettAttributes.processor.result]: result?.type.toLowerCase() ?? 'ack',
    });

    return result?.type === 'STOP' ? result : undefined;
  };

  const runAttempt = async (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    partialContext: PartialHandlerContext<HandlerContext>,
    scope: ObservabilityScope,
    attempt?: BatchAttempt,
  ): Promise<BatchMessageHandlerResult> => {
    let handlerError: unknown;

    try {
      const result = await processingScope(
        async (context): Promise<BatchMessageHandlerResult> => {
          const { aboveCheckpoint, unhandled } = filterMessages(messages, {
            checkpoint: checkpoints.current,
            hasCheckpointer: checkpoints.hasCheckpointer,
            upcast,
            canHandle,
          });

          const handlerContext: HandlerContext = {
            ...withSessionStoreBehaviours(context, behaviours),
            ...(partialContext.messageSource
              ? { messageSource: partialContext.messageSource }
              : {}),
            ...(partialContext.signal ? { signal: partialContext.signal } : {}),
            observabilityScope: scope,
          };

          const batchResult = await handleMessages(
            unhandled,
            handlerContext,
            attempt,
          ).catch((err) => {
            handlerError = err;
            throw err;
          });

          return commitCheckpoint(batchResult, aboveCheckpoint, context, scope);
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
        checkpoints.invalidate();
      }

      checkpoints.notifyProgress();
      return result;
    } catch (err) {
      if (err !== handlerError) {
        scope.log(
          processorFailureLog(
            EmmettSpans.processor.handle.operation,
            'processing failed',
            err,
            {
              ...processorIds,
              ...(checkpoints.current !== null
                ? {
                    [EmmettAttributes.processor.checkpoint.before]:
                      checkpoints.current,
                  }
                : {}),
            },
            attempt?.willRetry(err) ? attempt.number : undefined,
          ),
        );
      }
      throw err;
    }
  };

  const handleWithRetries = async (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    partialContext: PartialHandlerContext<HandlerContext>,
    scope: ObservabilityScope,
  ): Promise<BatchMessageHandlerResult> => {
    let attemptNumber = 0;
    let lastAttempt: Promise<BatchMessageHandlerResult> =
      Promise.resolve(undefined);
    let decision: RetryDecision = 'not_retryable';

    await asyncRetry(
      async () => {
        if (!isActive()) return;

        const attempt = batchAttempt(
          ++attemptNumber,
          retries,
          retryOptions,
          isActive,
          partialContext.signal,
        );
        lastAttempt = runAttempt(messages, partialContext, scope, attempt);

        const result = await lastAttempt.catch((error) =>
          MessageProcessor.result.stop({
            error: error as EmmettError,
            reason: 'Error during message processing',
          }),
        );
        if (!MessageProcessor.result.isError(result)) return;

        decision = attempt.decision(result.error);
        if (decision === 'retry') {
          await processingScope(
            (context) => checkpoints.reload(scope, context, partialContext),
            { ...partialContext, observabilityScope: scope },
          );
        } else {
          scope.setAttributes(
            {
              [EmmettAttributes.processor.retry.attempt]: attempt.number,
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
      return checkpoints.lastHandled;
    },
    lastHandledMessageAge: checkpoints.lastHandledAge,
    whenProcessed: checkpoints.whenProcessed,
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
            checkpoint: checkpoints.current,
            messageSource: partialContext.messageSource,
          },
          messages,
          (scope) =>
            retries > 0
              ? handleWithRetries(messages, partialContext, scope)
              : runAttempt(messages, partialContext, scope),
        );

        if (result?.type === 'STOP') {
          await lifecycle.send('deactivate').catch(() => {});
        }

        return result;
      } catch (err) {
        await lifecycle.send('deactivate').catch(() => {});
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

const batchAttempt = (
  number: number,
  retries: number,
  retryOptions: AsyncRetryOptions,
  isRunning: () => boolean,
  signal?: AbortSignal,
): BatchAttempt => {
  let cached: RetryDecision | undefined;

  const decision = (error: unknown): RetryDecision =>
    (cached ??=
      !isRunning() || signal?.aborted
        ? 'closed'
        : !(retryOptions.shouldRetryError?.(error) ?? true)
          ? 'not_retryable'
          : number > retries
            ? 'attempts_exhausted'
            : 'retry');

  return {
    number,
    decision,
    willRetry: (error) => decision(error) === 'retry',
  };
};
