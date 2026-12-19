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
import { asyncDisposable, runSteps } from '../utils/lifecycle/closeable';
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

  type LifecyclePayload = {
    readonly partial: PartialHandlerContext<HandlerContext>;
    readonly options: ScopedOptions;
  };

  const instanceId = processorInstanceId ?? getProcessorInstanceId(processorId);
  const retryOptions = retry ?? DefaultMessageHandlerRetryOptions;
  const retries = retryOptions.retries ?? defaultProcessorRetries;
  const isCustomBatch = 'eachBatch' in options && !!options.eachBatch;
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
  let closing: Promise<void> | undefined;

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
    isClosed: () => closing !== undefined || lifecycle.status === 'closed',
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

  const onAlreadyActive = (payload?: LifecyclePayload) =>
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
      payload?.options.observabilityScope ?? noopScope,
    );

  const startProcessor = (
    payload: LifecyclePayload | undefined,
    signal: AbortSignal,
  ): Promise<CurrentMessageProcessorPosition | undefined> => {
    const partial = payload?.partial ?? {};
    const callerOptions = payload?.options ?? scoped(partial);

    return collector.lifecycleScope(
      EmmettSpans.processor.start,
      { processorId, instanceId, type },
      async (startScope) => {
        const startOptions = {
          ...partial,
          observabilityScope: startScope,
        } as ScopedOptions;

        await init(startOptions);
        if (signal.aborted) return undefined;

        await lockLease.acquire(startScope, startOptions, signal);
        if (signal.aborted) return undefined;

        const initial = await processingScope(async (context) => {
          if (hooks.onStart) {
            await context.observabilityScope.scope(
              EmmettSpans.processor.hooks.onStart,
              (hookScope) =>
                hooks.onStart!({
                  ...context,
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

        if (signal.aborted) return undefined;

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
  };

  const stopProcessor = (payload?: LifecyclePayload) => {
    const stopOptions = payload?.options ?? scoped();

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

  const closeProcessor = async (payload?: LifecyclePayload): Promise<void> => {
    if (!hooks.onClose) return;

    const closeOptions = payload?.options ?? scoped();
    try {
      await processingScope((context) => hooks.onClose!(context), closeOptions);
    } catch (error) {
      closeOptions.observabilityScope.log(
        LogEvent.error(`${EmmettSpans.processor.close.operation}.exception`, {
          body: `Processor '${processorId}' failed in onClose hook`,
          error,
          attributes: { ...processorIds },
        }),
      );
      throw error;
    }
  };

  const lifecycle = stateMachine<
    ProcessorStatus,
    ProcessorEvent,
    LifecyclePayload | undefined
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
        on: { stop: 'stopping' },
      },
      running: {
        onEnter: () => lockLease.scheduleRenewal(),
        on: {
          start: { to: 'running', run: onAlreadyActive },
          stop: 'stopping',
          deactivate: 'inactive',
        },
      },
      inactive: {
        onEnter: () => lockLease.clearRenewal(),
        on: { start: 'starting', stop: 'stopping', deactivate: 'inactive' },
      },
      stopping: {
        run: stopProcessor,
        then: 'stopped',
        catch: 'stopped',
      },
      closing: {
        onEnter: () => checkpoints.reset(),
        run: closeProcessor,
        then: 'closed',
        catch: 'closed',
      },
      closed: {
        on: { stop: 'closed', close: 'closed' },
      },
    },
  });

  const start = (
    partialOptions?: PartialHandlerContext<HandlerContext>,
  ): Promise<CurrentMessageProcessorPosition | undefined> => {
    const partial = (partialOptions ??
      {}) as PartialHandlerContext<HandlerContext>;
    return lifecycle.send<CurrentMessageProcessorPosition | undefined>(
      'start',
      { partial, options: scoped(partial) },
    );
  };

  const stop = (
    partialOptions?: PartialHandlerContext<HandlerContext>,
  ): Promise<void> => {
    const partial = (partialOptions ??
      {}) as PartialHandlerContext<HandlerContext>;
    return lifecycle.send('stop', { partial, options: scoped(partial) });
  };

  const close = (
    partialOptions?: PartialHandlerContext<HandlerContext>,
  ): Promise<void> => {
    if (closing) return closing;

    const partial = (partialOptions ??
      {}) as PartialHandlerContext<HandlerContext>;
    const callerOptions = scoped(partial);

    closing = collector.lifecycleScope(
      EmmettSpans.processor.close,
      { processorId, instanceId, type },
      async (closeScope) => {
        const payload: LifecyclePayload = {
          partial,
          options: { ...callerOptions, observabilityScope: closeScope },
        };

        const stopping = lifecycle.send('stop', payload);
        const closingStep = lifecycle.send('close', payload);
        void stopping.catch(() => {});
        void closingStep.catch(() => {});

        await runSteps(
          [() => stopping, () => closingStep],
          `Processor '${processorId}' failed to close`,
        );

        closeScope.log(
          LogEvent.info(`${EmmettSpans.processor.close.operation}.completed`, {
            body: 'Processor stopped',
            attributes: { ...processorIds },
          }),
        );
      },
      callerOptions.observabilityScope,
    );

    return closing;
  };

  const runMessages = async (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    context: HandlerContext,
    attempt?: BatchAttempt,
  ): Promise<BatchMessageHandlerResult> => {
    if (isCustomBatch) return options.eachBatch(messages, context);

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
                { [EmmettAttributes.processor.retry.attempt]: attempt.number },
                { target: 'currentSpan' },
              );
            }
            try {
              return await options.eachMessage(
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

  const runAttempt = async (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    partialContext: PartialHandlerContext<HandlerContext>,
    scope: ObservabilityScope,
    attempt?: BatchAttempt,
  ): Promise<BatchMessageHandlerResult> => {
    let failedCustomBatch:
      RecordedMessage<MessageType, MessageMetadataType>[] | undefined;

    try {
      const result = await processingScope(
        async (context): Promise<BatchMessageHandlerResult> => {
          const { aboveCheckpoint, unhandled, stopIndex } = filterMessages(
            messages,
            {
              checkpoint: checkpoints.current,
              hasCheckpointer: checkpoints.hasCheckpointer,
              upcast,
              canHandle,
              stopAfter,
              isCustomBatch,
            },
          );

          const handlerContext: HandlerContext = {
            ...withSessionStoreBehaviours(context, behaviours),
            ...(partialContext.messageSource
              ? { messageSource: partialContext.messageSource }
              : {}),
            ...(partialContext.signal ? { signal: partialContext.signal } : {}),
            observabilityScope: scope,
          };

          let batchResult: BatchMessageHandlerResult;
          try {
            batchResult = await runMessages(unhandled, handlerContext, attempt);
          } catch (err) {
            if (isCustomBatch) failedCustomBatch = unhandled;
            throw err;
          }

          const processingResult: BatchMessageHandlerResult =
            batchResult?.type === 'STOP'
              ? batchResult
              : stopIndex !== -1
                ? {
                    type: 'STOP',
                    reason: 'Stop condition reached',
                    lastSuccessfulMessage: unhandled[stopIndex],
                  }
                : batchResult;

          const checkpointMessage = (
            processingResult?.type === 'STOP'
              ? processingResult.lastSuccessfulMessage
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
            scope.setAttributes({
              [EmmettAttributes.processor.result]: 'stop',
            });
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
            [EmmettAttributes.processor.result]:
              processingResult?.type.toLowerCase() ?? 'ack',
          });

          return processingResult?.type === 'STOP'
            ? processingResult
            : undefined;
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
      scope.log(
        processorFailureLog(
          EmmettSpans.processor.handle.operation,
          failedCustomBatch ? 'batch handling failed' : 'processing failed',
          err,
          failedCustomBatch
            ? batchFailureAttributes(
                processorIds,
                checkpoints.current,
                failedCustomBatch,
              )
            : {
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
    start,
    stop,
    close,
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
    stopAfter?: (
      message: RecordedMessage<MessageType, MessageMetadataType>,
    ) => boolean;
    isCustomBatch: boolean;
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

  const upcasted = aboveCheckpoint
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

  const stopIndex =
    options.isCustomBatch && options.stopAfter
      ? upcasted.findIndex(options.stopAfter)
      : -1;

  return {
    aboveCheckpoint,
    unhandled: stopIndex !== -1 ? upcasted.slice(0, stopIndex + 1) : upcasted,
    stopIndex,
  };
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
