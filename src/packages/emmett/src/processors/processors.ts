import { noopScope, type ObservabilityScope } from '@event-driven-io/almanac';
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
  type Event,
  type Message,
  type PartialHandlerContext,
  type RecordedMessage,
  type SingleMessageHandlerResult,
} from '../typing';
import { systemClock } from '../utils/clock';
import { asyncDisposable } from '../utils/lifecycle/closeable';
import { asyncAwaiter, orTimeout, TimedOut } from '../utils/promises';
import { Scheduler } from '../utils/scheduler';
import {
  cachedCheckpointer,
  getCheckpoint,
  noopCheckpointer,
  ProcessorCheckpoint,
  wasMessageHandled,
  type StoreProcessorCheckpointResult,
} from './checkpoints';
import { inMemoryCheckpointer } from './inMemoryProcessors';
import {
  processorCollector,
  processorObservability,
  type ProcessorBatchScope,
} from './observability';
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

  const collector = processorCollector(processorObservability(options), {
    processorId,
    instanceId,
    type,
  });

  const checkpointer = cachedCheckpointer(
    checkpointsOption === undefined
      ? noopCheckpointer<MessageType, MessageMetadataType, HandlerContext>()
      : collector.wrapCheckpointer(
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

  type FailedStep =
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
      };

  let lastHandledCheckpoint: ProcessorCheckpoint | null = null;
  let lastHandledAt: Date | undefined = undefined;
  let failedStep: FailedStep | undefined;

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

  const storeCheckpoint = (
    message: RecordedMessage<MessageType, MessageMetadataType>,
    stored: ProcessorCheckpoint | null,
    context: HandlerContext,
    scope: ObservabilityScope,
  ): Promise<StoreProcessorCheckpointResult> =>
    checkpointer.store(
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

  const lockLease = processorLockLease({
    processorId,
    instanceId,
    type,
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
    collector.traceStart(callerOptions.observabilityScope, async (start) => {
      const startOptions: ScopedOptions = {
        ...callerOptions,
        signal,
        observabilityScope: start.scope,
      };

      await lockLease.acquire(start.scope, startOptions);
      signal.throwIfAborted();

      const persisted = await processingScope(async (context) => {
        if (hooks.onStart) {
          await start.onStartHook(context.observabilityScope, (hookScope) =>
            hooks.onStart!({
              ...context,
              signal,
              observabilityScope: hookScope,
            }),
          );
        }

        signal.throwIfAborted();
        return readCheckpoint(
          context.observabilityScope,
          context,
          startOptions,
        );
      }, startOptions);

      signal.throwIfAborted();

      const position = resolveStartPosition(persisted, startFrom);
      lastHandledCheckpoint =
        typeof position === 'string' ? null : position.lastCheckpoint;
      lastHandledAt = undefined;

      start.logStarted(position);
      return position;
    });

  const stopProcessor = (stopOptions: ScopedOptions) =>
    collector.traceStop(stopOptions.observabilityScope, async (stopScope) => {
      resetCheckpoints();
      await lockLease.release(stopScope, stopOptions);
    });

  const closeProcessor = (callerOptions: ScopedOptions): Promise<void> => {
    resetCheckpoints();

    return collector.traceClose(
      callerOptions.observabilityScope,
      async (closeScope) => {
        if (!hooks.onClose) return;

        await processingScope((context) => hooks.onClose!(context), {
          ...callerOptions,
          observabilityScope: closeScope,
        });
      },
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

  const handleBatch = async (
    eachBatch: (
      messages: RecordedMessage<MessageType, MessageMetadataType>[],
      context: HandlerContext,
    ) => BatchMessageHandlerResult | Promise<BatchMessageHandlerResult>,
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

  const handleEachMessage = async (
    eachMessage: (
      message: RecordedMessage<MessageType, MessageMetadataType>,
      context: HandlerContext,
    ) => SingleMessageHandlerResult | Promise<SingleMessageHandlerResult>,
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    context: HandlerContext,
    batch: ProcessorBatchScope,
    attempt: number,
  ): Promise<BatchMessageHandlerResult> => {
    let result: BatchMessageHandlerResult = undefined;

    for (let i = 0; i < messages.length; i++) {
      const message = messages[i]!;
      let outcome: SingleMessageHandlerResult;
      try {
        outcome = await batch.traceMessage(
          message,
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
          { retryAttempt: retries > 0 ? attempt : undefined },
        );
      } catch (err) {
        return {
          type: 'STOP',
          error: err as EmmettError,
          reason: 'Error during message processing',
          lastSuccessfulMessage: messages[i - 1],
        };
      }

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

  const processBatch = async (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    partialContext: PartialHandlerContext<HandlerContext>,
    batch: ProcessorBatchScope,
    attempt: number,
  ): Promise<BatchMessageHandlerResult> => {
    let checkpointStored = false;

    const result = await processingScope(
      async (context): Promise<BatchMessageHandlerResult> => {
        const stored = await readCheckpoint(
          batch.scope,
          context,
          partialContext,
        );
        const checkpoint = stored ?? explicitStartCheckpoint;

        const { unhandled, lastMessage } = filterMessages(messages, {
          checkpoint,
          upcast,
          canHandle,
        });

        const handlerContext = {
          ...withSessionStoreBehaviours(context, behaviours),
          ...(partialContext.messageSource
            ? { messageSource: partialContext.messageSource }
            : {}),
          ...(partialContext.signal ? { signal: partialContext.signal } : {}),
          observabilityScope: batch.scope,
        };

        const batchResult =
          'eachBatch' in options && options.eachBatch
            ? await handleBatch(options.eachBatch, unhandled, handlerContext)
            : await handleEachMessage(
                options.eachMessage,
                unhandled,
                handlerContext,
                batch,
                attempt,
              );

        const checkpointMessage = (
          batchResult?.type === 'STOP'
            ? batchResult.lastSuccessfulMessage
            : lastMessage
        ) as RecordedMessage<MessageType, MessageMetadataType> | undefined;

        if (checkpointMessage) {
          let storeResult: StoreProcessorCheckpointResult;
          try {
            storeResult = await storeCheckpoint(
              checkpointMessage,
              stored,
              context,
              batch.scope,
            );
          } catch (err) {
            failedStep = {
              kind: 'checkpoint',
              checkpoint: stored ?? explicitStartCheckpoint,
            };
            throw err;
          }

          if (
            !storeResult.success &&
            (storeResult.reason === 'TAKEN_OVER' ||
              storeResult.reason === 'MISMATCH')
          ) {
            return { type: 'STOP', reason: storeResult.reason };
          }

          checkpointStored = storeResult.success;
          recordHandled(checkpointMessage);
        }

        return batchResult;
      },
      { ...partialContext, observabilityScope: batch.scope },
    );

    if (MessageProcessor.result.isConflict(result)) {
      if (result.reason === 'TAKEN_OVER') {
        lockLease.markLost();
        await lockLease.notifyTakenOver(batch.scope);
      } else {
        lockLease.clearRenewal();
      }
      return result;
    }

    if (MessageProcessor.result.isSuccess(result)) {
      if (checkpointStored && lockLease.isAcquired) lockLease.scheduleRenewal();
      progress.notify();
    }

    return result;
  };

  const handleBatchWithRetries = async (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    partialContext: PartialHandlerContext<HandlerContext>,
    batch: ProcessorBatchScope,
  ): Promise<BatchMessageHandlerResult> => {
    let stoppedResult: BatchMessageHandlerResult = undefined;

    const logFailure = (error: unknown, retryAttempt?: number) => {
      if (!failedStep) return;

      if (failedStep.kind === 'message') {
        batch.logMessageFailure(
          failedStep.scope,
          failedStep.message,
          failedStep.checkpoint,
          error,
          retryAttempt,
        );
        return;
      }

      if (failedStep.kind === 'batch') {
        batch.logBatchFailure(
          failedStep.messages,
          failedStep.checkpoint,
          error,
          retryAttempt,
        );
        return;
      }

      batch.logCheckpointFailure(failedStep.checkpoint, error, retryAttempt);
    };

    try {
      return await asyncRetry(
        async (attempt) => {
          if (!lifecycle.isActive()) return undefined;

          failedStep = undefined;
          stoppedResult = undefined;

          try {
            const result = await processBatch(
              messages,
              partialContext,
              batch,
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
              batch.setRetryStop(
                attempt,
                !lifecycle.isActive() || reason === 'aborted'
                  ? 'closed'
                  : reason,
              );
            }
          },
        },
        { clock, scheduler, signal: partialContext.signal },
      );
    } catch (error) {
      return (
        stoppedResult ?? {
          type: 'STOP',
          error: error as EmmettError,
          reason: 'Error during message processing',
        }
      );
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

      const result = await collector.traceBatch(
        {
          checkpoint: currentCheckpoint(),
          messageSource: partialContext.messageSource,
        },
        messages,
        (batch) => handleBatchWithRetries(messages, partialContext, batch),
      );

      if (result?.type === 'STOP') {
        await lifecycle.stop(partialContext).catch(() => {});
      }

      return result;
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

const filterMessages = <
  MessageType extends Message,
  MessageMetadataType extends AnyReadEventMetadata,
  MessagePayloadType extends Message,
>(
  messages: RecordedMessage<MessageType, MessageMetadataType>[],
  options: {
    checkpoint: ProcessorCheckpoint | null;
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
    cursor = getCheckpoint(message) ?? cursor;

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

const resolveStartPosition = (
  persisted: ProcessorCheckpoint | null,
  startFrom: MessageProcessorStartFrom | undefined,
): CurrentMessageProcessorPosition => {
  if (persisted !== null) return { lastCheckpoint: persisted };
  if (startFrom !== undefined && startFrom !== 'CURRENT') return startFrom;
  return 'BEGINNING';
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
      let done = false;
      const wait = async (): Promise<void> => {
        while (!done && !hasProcessed(target)) {
          const lastKnown = current();
          if (isClosed()) throw stoppedError(target, 'closed', lastKnown);

          const outcome = await gate.wait;
          if (done) return;
          if (outcome === 'reset') {
            throw stoppedError(target, 'stopped', lastKnown);
          }
        }
      };

      const outcome = await orTimeout(wait(), waitOptions?.timeout, scheduler);
      done = true;

      if (outcome === TimedOut) {
        throw new EmmettError(
          `Processor ${processorId} with instance id ${instanceId} did not process checkpoint ${target} within ${waitOptions?.timeout}ms (last processed checkpoint: ${current() ?? 'none'})`,
        );
      }
    },
  };
};
