import {
  LogEvent,
  noopScope,
  type ObservabilityScope,
  type TelemetryName,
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
import { Abort, type AbortScope } from '../taskProcessing/abort';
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
import { asyncAwaiter } from '../utils/promises';
import { Scheduler, type ScheduledTask } from '../utils/scheduler';
import {
  getCheckpoint,
  ProcessorCheckpoint,
  wasMessageHandled,
  type StoreProcessorCheckpointResult,
} from './checkpoints';
import { inMemoryCheckpointer } from './inMemoryProcessors';
import { processorCollector, processorObservability } from './observability';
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

type BatchAttempt = {
  number: number;
  willRetry: (error: unknown) => boolean;
  decision: (error: unknown) => RetryDecision;
};

const stoppedBy = (error: unknown): BatchMessageHandlerResult => ({
  type: 'STOP',
  error: error as EmmettError,
  reason: 'Error during message processing',
});

const skipHandledMessages = <
  MessageType extends Message,
  MessageMetadataType extends AnyReadEventMetadata,
>(
  messages: RecordedMessage<MessageType, MessageMetadataType>[],
  checkpoint: ProcessorCheckpoint | null,
): RecordedMessage<MessageType, MessageMetadataType>[] => {
  let cursor = checkpoint;

  return messages.filter((message) => {
    if (wasMessageHandled(message, cursor)) return false;

    cursor = getCheckpoint(message) ?? cursor;
    return true;
  });
};

const selectMessagesForBatch = <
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
  const aboveCheckpoint = options.hasCheckpointer
    ? skipHandledMessages(messages, options.checkpoint)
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

const logStarted = (
  scope: ObservabilityScope,
  processorIds: Record<string, string>,
  kind: 'BEGINNING' | 'END' | 'checkpoint' | 'explicit',
  checkpoint: ProcessorCheckpoint | null,
) => {
  const attributes = {
    ...processorIds,
    [EmmettAttributes.processor.start.from]: kind,
    ...(checkpoint !== null
      ? { [EmmettAttributes.processor.checkpoint.last]: checkpoint }
      : {}),
  };
  scope.setAttributes(
    {
      ...attributes,
      [EmmettAttributes.processor.start.result]: 'started',
    },
    { target: 'currentSpan' },
  );
  scope.log(
    LogEvent.info(`${EmmettSpans.processor.start.operation}.completed`, {
      body: 'Processor started',
      attributes: { ...attributes },
    }),
  );
};

const withTimeout = (
  promise: Promise<void>,
  timeout: number | undefined,
  message: () => string,
  scheduler: Scheduler,
): Promise<void> => {
  if (timeout === undefined) return promise;

  let timer: ScheduledTask | undefined;
  const timeoutPromise = new Promise<void>((_onFulfill, onReject) => {
    timer = scheduler.schedule(
      () => onReject(new EmmettError(message())),
      timeout,
    );
  });

  return Promise.race([promise, timeoutPromise]).finally(() => timer?.cancel());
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

const failureLog = (
  operation: TelemetryName,
  failure: string,
  err: unknown,
  attributes: Record<string, unknown>,
  attempt?: BatchAttempt,
): LogEvent => {
  const retryAttempt = attempt?.willRetry(err) ? attempt.number : undefined;
  const retrying = retryAttempt !== undefined;

  return LogEvent(
    retrying ? `${operation}.retry` : `${operation}.exception`,
    {
      body: `Processor ${retrying ? 'retrying' : 'stopped'}: ${failure}`,
      error: err,
      attributes: retrying
        ? {
            ...attributes,
            [EmmettAttributes.processor.retry.attempt]: retryAttempt,
          }
        : attributes,
    },
    { level: retrying ? 'warn' : 'error' },
  );
};

const batchFailureAttributes = <
  MessageType extends Message,
  MessageMetadataType extends AnyReadEventMetadata,
>(
  processorIds: Record<string, string>,
  checkpoint: ProcessorCheckpoint | null,
  messages: RecordedMessage<MessageType, MessageMetadataType>[],
): Record<string, unknown> => {
  const first = messages[0] ? getCheckpoint(messages[0]) : null;
  const last = messages[messages.length - 1]
    ? getCheckpoint(messages[messages.length - 1]!)
    : null;

  return {
    ...processorIds,
    [EmmettAttributes.processor.batch.message.count]: messages.length,
    ...(first !== null
      ? { [EmmettAttributes.processor.batch.checkpoint.first]: first }
      : {}),
    ...(last !== null
      ? { [EmmettAttributes.processor.batch.checkpoint.last]: last }
      : {}),
    ...(checkpoint !== null
      ? { [EmmettAttributes.processor.checkpoint.before]: checkpoint }
      : {}),
  };
};

const messageFailureAttributes = <
  MessageType extends Message,
  MessageMetadataType extends AnyReadEventMetadata,
>(
  processorIds: Record<string, string>,
  checkpoint: ProcessorCheckpoint | null,
  message: RecordedMessage<MessageType, MessageMetadataType>,
): Record<string, unknown> => {
  const meta = message.metadata as Record<string, unknown>;
  return {
    ...processorIds,
    [EmmettAttributes.message.type]: message.type,
    ...(meta.messageId !== undefined
      ? { [EmmettAttributes.message.id]: meta.messageId }
      : {}),
    ...(meta.streamName !== undefined
      ? { [EmmettAttributes.stream.name]: meta.streamName }
      : {}),
    ...(meta.streamPosition !== undefined
      ? { [EmmettAttributes.stream.position]: Number(meta.streamPosition) }
      : {}),
    ...(checkpoint !== null
      ? { [EmmettAttributes.processor.checkpoint.before]: checkpoint }
      : {}),
  };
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
  let handlingStopped = false;
  let closing: Promise<void> | undefined;
  let pendingStartAbort: AbortScope | undefined;

  type LifecyclePayload = {
    readonly partial: PartialHandlerContext<HandlerContext>;
    readonly options: ScopedOptions;
    readonly action?: 'stopped' | 'closed';
    readonly abort?: AbortScope;
  };

  const position = {
    current: null as ProcessorCheckpoint | null,
    stored: null as ProcessorCheckpoint | null,
  };
  const lastHandled = {
    checkpoint: null as ProcessorCheckpoint | null,
    timestamp: undefined as Date | undefined,
  };

  const checkpointWaiters = new Set<{
    target: ProcessorCheckpoint;
    complete: () => void;
    fail: (error: EmmettError) => void;
  }>();

  const isActive = (): boolean =>
    lifecycle.status === 'running' && !handlingStopped;

  const closedError = () =>
    new EmmettError(
      `Processor '${processorId}' is closed and cannot be started again`,
    );

  const stoppedWhileStartingError = () =>
    new EmmettError(`Processor '${processorId}' was stopped while starting`);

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

  const hasProcessed = (target: ProcessorCheckpoint): boolean =>
    position.current !== null &&
    ProcessorCheckpoint.compare(position.current, target) >= 0;

  const notifyCheckpointWaiters = () => {
    for (const waiter of checkpointWaiters) {
      if (hasProcessed(waiter.target)) {
        checkpointWaiters.delete(waiter);
        waiter.complete();
      }
    }
  };

  const checkpointStoppedError = (
    target: ProcessorCheckpoint,
    action: 'stopped' | 'closed',
  ) =>
    new EmmettError(
      `Processor ${processorId} with instance id ${instanceId} was ${action} before reaching checkpoint ${target} (last processed checkpoint: ${position.current ?? 'none'})`,
    );

  const rejectCheckpointWaiters = (action: 'stopped' | 'closed') => {
    for (const waiter of checkpointWaiters) {
      checkpointWaiters.delete(waiter);
      waiter.fail(checkpointStoppedError(waiter.target, action));
    }
  };

  const resetPosition = () => {
    position.current = null;
    position.stored = null;
    lastHandled.checkpoint = null;
    lastHandled.timestamp = undefined;
  };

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

  const readCheckpoint = async (
    scope: ObservabilityScope,
    context: HandlerContext,
    partialContext: PartialHandlerContext<HandlerContext>,
    recordLastAttribute: boolean,
  ): Promise<ProcessorCheckpoint | null> => {
    if (!checkpointer) return position.stored;

    return scope.scope(
      EmmettSpans.processor.checkpoint.read,
      async (readScope) => {
        const { lastCheckpoint: stored } = await checkpointer.read(
          { processorId, partition, version },
          { ...partialContext, ...context, observabilityScope: readScope },
        );
        if (recordLastAttribute && stored !== null) {
          readScope.setAttributes(
            { [EmmettAttributes.processor.checkpoint.last]: stored },
            { target: 'currentSpan' },
          );
        }
        return stored;
      },
    );
  };

  const recordHandled = (
    message: RecordedMessage<MessageType, MessageMetadataType>,
  ) => {
    lastHandled.checkpoint = getCheckpoint(message) ?? lastHandled.checkpoint;
    lastHandled.timestamp = message.metadata.timestamp;
  };

  const storeCheckpoint = async (
    message: RecordedMessage<MessageType, MessageMetadataType> | undefined,
    context: HandlerContext,
    scope: ObservabilityScope,
  ): Promise<'stored' | 'unchanged' | 'TAKEN_OVER' | 'MISMATCH'> => {
    if (!message) return 'unchanged';

    if (!checkpointer) {
      recordHandled(message);
      return 'unchanged';
    }

    const result: StoreProcessorCheckpointResult = await checkpointer.store(
      {
        processorId,
        version,
        message,
        lastCheckpoint: position.stored,
        partition,
        processorInstanceId: lockOptions.lock?.processorInstanceId,
      },
      context,
    );

    if (result.success) {
      position.current = result.newCheckpoint;
      position.stored = result.newCheckpoint;
      recordHandled(message);
      if (lockLease.isAcquired) lockLease.scheduleRenewal();
      scope.setAttributes({
        [EmmettAttributes.processor.checkpoint.after]:
          result.newCheckpoint ?? undefined,
      });
      return 'stored';
    }

    if (result.reason === 'TAKEN_OVER' || result.reason === 'MISMATCH') {
      position.current = null;
      position.stored = null;
      if (result.reason === 'TAKEN_OVER') lockLease.markLost();
      else lockLease.clearRenewal();
      return result.reason;
    }

    recordHandled(message);
    return 'unchanged';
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
      handlingStopped = true;
      position.current = null;
    },
  });

  const logAlreadyActive = ({
    options,
  }: LifecyclePayload): Promise<undefined> =>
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
      options.observabilityScope,
    );

  const startProcessor = ({
    partial,
    options: callerOptions,
    abort,
  }: LifecyclePayload): Promise<
    CurrentMessageProcessorPosition | undefined
  > => {
    const signal = abort?.signal;
    if (signal?.aborted) {
      return Promise.reject(Abort.reason(abort!));
    }

    handlingStopped = false;

    return collector.lifecycleScope(
      EmmettSpans.processor.start,
      { processorId, instanceId, type },
      async (startScope) => {
        const startOptions: ScopedOptions = {
          ...partial,
          observabilityScope: startScope,
        };
        const {
          observabilityScope: _ignored,
          signal: _ignoredSignal,
          ...renewContext
        } = partial;
        const renewHandlerContext =
          renewContext as PartialHandlerContext<HandlerContext>;

        await init(startOptions);
        if (signal?.aborted) throw Abort.reason(abort!);

        lockLease.setRenewContext(renewHandlerContext);
        await lockLease.acquire(
          startScope,
          startOptions,
          renewHandlerContext,
          signal,
        );
        if (signal?.aborted) throw Abort.reason(abort!);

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

          const stored = await readCheckpoint(
            context.observabilityScope,
            context,
            startOptions,
            true,
          );
          if (signal?.aborted) throw Abort.reason(abort!);

          const initialPos = initialStartPosition(stored, startFrom);
          position.stored = stored;
          position.current = initialPos.checkpoint;
          lastHandled.checkpoint = initialPos.checkpoint;
          lastHandled.timestamp = undefined;
          return initialPos;
        }, startOptions);

        logStarted(startScope, processorIds, initial.kind, initial.checkpoint);
        return initial.position;
      },
      callerOptions.observabilityScope,
    );
  };

  const stopProcessor = ({
    options: stopOptions,
    action = 'stopped',
  }: LifecyclePayload): Promise<void> =>
    collector.lifecycleScope(
      EmmettSpans.processor.stop,
      { processorId, instanceId, type },
      async (stopScope) => {
        handlingStopped = false;
        lockLease.clearRenewal();
        rejectCheckpointWaiters(action);
        resetPosition();
        await lockLease.release(stopScope, stopOptions);
      },
      stopOptions.observabilityScope,
    );

  const closeProcessor = async ({
    options: closeOptions,
  }: LifecyclePayload): Promise<void> => {
    rejectCheckpointWaiters('closed');
    if (!hooks.onClose) return;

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
    LifecyclePayload
  >({
    initial: 'stopped',
    states: {
      stopped: {
        on: {
          start: 'starting',
          stop: 'stopped',
          close: 'closing',
        },
      },
      starting: {
        run: startProcessor,
        then: 'running',
        catch: 'stopping',
      },
      running: {
        onEnter: () => lockLease.scheduleRenewal(),
        on: {
          start: { to: 'running', run: logAlreadyActive },
          stop: 'stopping',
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
        on: {
          stop: 'closed',
          close: 'closed',
        },
      },
    },
  });

  const abortPendingStart = (reason: Error) => {
    const abort = pendingStartAbort;
    pendingStartAbort = undefined;
    abort?.abort(reason);
  };

  const releaseStartAbort = (abort: AbortScope) => {
    if (pendingStartAbort === abort) pendingStartAbort = undefined;
    abort.dispose();
  };

  const start = (
    partialOptions?: PartialHandlerContext<HandlerContext>,
  ): Promise<CurrentMessageProcessorPosition | undefined> => {
    const partial = (partialOptions ??
      {}) as PartialHandlerContext<HandlerContext>;
    const options = scoped(partial);

    if (closing) return Promise.reject(closedError());
    if (handlingStopped) {
      void lifecycle.send('stop', { partial, options }).catch(() => undefined);
    }

    const abort = pendingStartAbort ?? (pendingStartAbort = Abort.scope());
    const starting = lifecycle.send<
      CurrentMessageProcessorPosition | undefined
    >('start', { partial, options, abort });
    void starting.then(
      () => releaseStartAbort(abort),
      () => releaseStartAbort(abort),
    );
    return starting;
  };

  const stop = (
    partialOptions?: PartialHandlerContext<HandlerContext>,
  ): Promise<void> => {
    const partial = (partialOptions ??
      {}) as PartialHandlerContext<HandlerContext>;
    abortPendingStart(stoppedWhileStartingError());
    return lifecycle.send('stop', {
      partial,
      options: scoped(partial),
      action: 'stopped',
    });
  };

  const close = (
    partialOptions?: PartialHandlerContext<HandlerContext>,
  ): Promise<void> => {
    if (closing) return closing;

    const partial = (partialOptions ??
      {}) as PartialHandlerContext<HandlerContext>;
    const callerOptions = scoped(partial);
    abortPendingStart(closedError());

    closing = collector.lifecycleScope(
      EmmettSpans.processor.close,
      { processorId, instanceId, type },
      async (closeScope) => {
        const closeOptions: ScopedOptions = {
          ...callerOptions,
          observabilityScope: closeScope,
        };
        const payload: LifecyclePayload = {
          partial,
          options: closeOptions,
          action: 'closed',
        };

        await runSteps(
          [
            () => lifecycle.send('stop', payload),
            () => lifecycle.send('close', payload),
          ],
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

  const whenProcessed = (
    target: ProcessorCheckpoint,
    waitOptions?: WaitOptions,
  ): Promise<void> => {
    if (hasProcessed(target)) return Promise.resolve();

    if (closing || lifecycle.status === 'closed') {
      return Promise.reject(checkpointStoppedError(target, 'closed'));
    }

    const awaiter = asyncAwaiter<void>();
    const waiter = {
      target,
      complete: awaiter.resolve,
      fail: awaiter.reject,
    };
    checkpointWaiters.add(waiter);

    return withTimeout(
      awaiter.wait,
      waitOptions?.timeout,
      () =>
        `Processor ${processorId} with instance id ${instanceId} did not process checkpoint ${target} within ${waitOptions?.timeout}ms (last processed checkpoint: ${position.current ?? 'none'})`,
      scheduler,
    ).finally(() => checkpointWaiters.delete(waiter));
  };

  const runBatchHandler = async (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    context: HandlerContext,
    attempt?: BatchAttempt,
  ): Promise<BatchMessageHandlerResult> => {
    if (isCustomBatch) return options.eachBatch(messages, context);

    let result: BatchMessageHandlerResult = undefined;

    for (let i = 0; i < messages.length; i++) {
      const message = messages[i]!;
      const messageResult = await collector
        .startMessageScope(
          {
            processorId,
            type,
            checkpoint: position.current,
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
                failureLog(
                  EmmettSpans.processor.message.handle.operation,
                  'message handling failed',
                  err,
                  messageFailureAttributes(
                    processorIds,
                    position.current,
                    message,
                  ),
                  attempt,
                ),
              );
              throw err;
            }
          },
        )
        .catch((err): SingleMessageHandlerResult => ({
          type: 'STOP',
          error: err as EmmettError,
          reason: 'Error during message processing',
        }));

      if (messageResult?.type === 'STOP') {
        return {
          ...messageResult,
          lastSuccessfulMessage: messageResult.error
            ? messages[i - 1]
            : message,
        };
      }

      if (stopAfter?.(message)) {
        return {
          type: 'STOP',
          reason: 'Stop condition reached',
          lastSuccessfulMessage: message,
        };
      }

      if (messageResult?.type === 'SKIP') {
        result = { ...messageResult, lastSuccessfulMessage: message };
      }
    }

    return result;
  };

  const attemptBatch = async (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    partialContext: PartialHandlerContext<HandlerContext>,
    scope: ObservabilityScope,
    attempt?: BatchAttempt,
  ): Promise<BatchMessageHandlerResult> => {
    let failedBatch:
      RecordedMessage<MessageType, MessageMetadataType>[] | undefined;

    try {
      const result = await processingScope(
        async (context): Promise<BatchMessageHandlerResult> => {
          const { aboveCheckpoint, unhandled, stopIndex } =
            selectMessagesForBatch(messages, {
              checkpoint: position.current,
              hasCheckpointer: checkpointer !== undefined,
              upcast,
              canHandle,
              stopAfter,
              isCustomBatch,
            });

          let batchResult: BatchMessageHandlerResult;
          try {
            batchResult = await runBatchHandler(
              unhandled,
              {
                ...withSessionStoreBehaviours(context, behaviours),
                ...(partialContext.messageSource
                  ? { messageSource: partialContext.messageSource }
                  : {}),
                ...(partialContext.signal
                  ? { signal: partialContext.signal }
                  : {}),
                observabilityScope: scope,
              },
              attempt,
            );
          } catch (err) {
            if (isCustomBatch) failedBatch = unhandled;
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

          const isStop = processingResult?.type === 'STOP';
          const checkpointMessage = (
            isStop
              ? processingResult.lastSuccessfulMessage
              : aboveCheckpoint[aboveCheckpoint.length - 1]
          ) as RecordedMessage<MessageType, MessageMetadataType> | undefined;

          const storeOutcome = await storeCheckpoint(
            checkpointMessage,
            context,
            scope,
          );

          if (storeOutcome === 'TAKEN_OVER' || storeOutcome === 'MISMATCH') {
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

          return isStop ? processingResult : undefined;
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
        position.current = null;
      }

      notifyCheckpointWaiters();
      return result;
    } catch (err) {
      scope.log(
        failedBatch
          ? failureLog(
              EmmettSpans.processor.handle.operation,
              'batch handling failed',
              err,
              batchFailureAttributes(
                processorIds,
                position.current,
                failedBatch,
              ),
              attempt,
            )
          : failureLog(
              EmmettSpans.processor.handle.operation,
              'processing failed',
              err,
              {
                ...processorIds,
                ...(position.current !== null
                  ? {
                      [EmmettAttributes.processor.checkpoint.before]:
                        position.current,
                    }
                  : {}),
              },
              attempt,
            ),
      );
      throw err;
    }
  };

  const attemptBatchWithRetries = async (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    partialContext: PartialHandlerContext<HandlerContext>,
    scope: ObservabilityScope,
  ): Promise<BatchMessageHandlerResult> => {
    let attemptNumber = 0;
    let lastAttempt: Promise<BatchMessageHandlerResult> =
      Promise.resolve(undefined);
    let latestAttempt: BatchAttempt | undefined;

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
        latestAttempt = attempt;
        lastAttempt = attemptBatch(messages, partialContext, scope, attempt);

        const result = await lastAttempt.catch(stoppedBy);
        if (!MessageProcessor.result.isError(result)) return;

        const decision = attempt.decision(result.error);

        if (decision === 'retry') {
          if (checkpointer) {
            await processingScope(
              async (context) => {
                const latest = await readCheckpoint(
                  scope,
                  context,
                  partialContext,
                  false,
                );
                position.current = latest;
                position.stored = latest;
              },
              { ...partialContext, observabilityScope: scope },
            );
          }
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
        shouldRetryError: (error) => latestAttempt?.willRetry(error) ?? false,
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
    stop: (partialOptions?) => stop(partialOptions),
    close,
    get isActive() {
      return isActive();
    },
    get lastHandledCheckpoint() {
      return lastHandled.checkpoint;
    },
    lastHandledMessageAge: () =>
      lastHandled.timestamp !== undefined
        ? (clock.now() - lastHandled.timestamp.getTime()) / 1000
        : undefined,
    whenProcessed,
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
            checkpoint: position.current,
            messageSource: partialContext.messageSource,
          },
          messages,
          (scope) =>
            retries > 0
              ? attemptBatchWithRetries(messages, partialContext, scope)
              : attemptBatch(messages, partialContext, scope),
        );

        if (result?.type === 'STOP') {
          handlingStopped = true;
          lockLease.clearRenewal();
        }

        return result;
      } catch (err) {
        handlingStopped = true;
        lockLease.clearRenewal();
        return stoppedBy(err);
      }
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
