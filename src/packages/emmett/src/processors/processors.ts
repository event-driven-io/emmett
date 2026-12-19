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
import { Aborted, asyncAwaiter, orAborted } from '../utils/promises';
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

type StoppedWait = {
  readonly action: 'stopped' | 'closed';
  readonly last: ProcessorCheckpoint | null;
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
    readonly action?: 'stopped' | 'closed';
    readonly signal?: AbortSignal;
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
  let handlingStopped = false;
  let closing: Promise<void> | undefined;
  let startAbort: AbortController | undefined;

  const checkpoint = {
    current: null as ProcessorCheckpoint | null,
    stored: null as ProcessorCheckpoint | null,
    lastHandled: null as ProcessorCheckpoint | null,
    lastHandledAt: undefined as Date | undefined,
  };
  let progressGate = asyncAwaiter<void>();

  const isActive = (): boolean =>
    lifecycle.status === 'running' && !handlingStopped;

  const closedError = () =>
    new EmmettError(
      `Processor '${processorId}' is closed and cannot be started again`,
    );

  const stoppedWhileStartingError = () =>
    new EmmettError(`Processor '${processorId}' was stopped while starting`);

  const checkpointStoppedError = (
    target: ProcessorCheckpoint,
    action: 'stopped' | 'closed',
    last: ProcessorCheckpoint | null,
  ) =>
    new EmmettError(
      `Processor ${processorId} with instance id ${instanceId} was ${action} before reaching checkpoint ${target} (last processed checkpoint: ${last ?? 'none'})`,
    );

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
    checkpoint.current !== null &&
    ProcessorCheckpoint.compare(checkpoint.current, target) >= 0;

  const wakeWaiters = (stopped?: 'stopped' | 'closed') => {
    const gate = progressGate;
    progressGate = asyncAwaiter<void>();
    if (stopped) {
      gate.reject({ action: stopped, last: checkpoint.current });
    } else {
      gate.resolve();
    }
  };

  const resetCheckpoints = () => {
    checkpoint.current = null;
    checkpoint.stored = null;
    checkpoint.lastHandled = null;
    checkpoint.lastHandledAt = undefined;
  };

  const readCheckpoint = async (
    scope: ObservabilityScope,
    context: HandlerContext,
    partialContext: PartialHandlerContext<HandlerContext>,
    recordLastAttribute: boolean,
  ): Promise<ProcessorCheckpoint | null> => {
    if (!checkpointer) return checkpoint.stored;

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

  const storeCheckpoint = async (
    message: RecordedMessage<MessageType, MessageMetadataType> | undefined,
    context: HandlerContext,
    scope: ObservabilityScope,
  ): Promise<'stored' | 'unchanged' | 'TAKEN_OVER' | 'MISMATCH'> => {
    if (!message) return 'unchanged';

    const recordHandled = () => {
      checkpoint.lastHandled = getCheckpoint(message) ?? checkpoint.lastHandled;
      checkpoint.lastHandledAt = message.metadata.timestamp;
    };

    if (!checkpointer) {
      recordHandled();
      return 'unchanged';
    }

    const result: StoreProcessorCheckpointResult = await checkpointer.store(
      {
        processorId,
        version,
        message,
        lastCheckpoint: checkpoint.stored,
        partition,
        processorInstanceId: lockOptions.lock?.processorInstanceId,
      },
      context,
    );

    if (result.success) {
      checkpoint.current = result.newCheckpoint;
      checkpoint.stored = result.newCheckpoint;
      recordHandled();
      if (lockLease.isAcquired) lockLease.scheduleRenewal();
      scope.setAttributes({
        [EmmettAttributes.processor.checkpoint.after]:
          result.newCheckpoint ?? undefined,
      });
      return 'stored';
    }

    if (result.reason === 'TAKEN_OVER' || result.reason === 'MISMATCH') {
      checkpoint.current = null;
      checkpoint.stored = null;
      if (result.reason === 'TAKEN_OVER') lockLease.markLost();
      else lockLease.clearRenewal();
      return result.reason;
    }

    recordHandled();
    return 'unchanged';
  };

  const whenProcessed = async (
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
        if (closing || lifecycle.status === 'closed') {
          throw checkpointStoppedError(target, 'closed', checkpoint.current);
        }

        const outcome = await orAborted(
          progressGate.wait,
          timeoutController?.signal,
        );
        if (outcome === Aborted) {
          throw new EmmettError(
            `Processor ${processorId} with instance id ${instanceId} did not process checkpoint ${target} within ${timeout}ms (last processed checkpoint: ${checkpoint.current ?? 'none'})`,
          );
        }
      }
    } catch (error) {
      if (isStoppedWait(error)) {
        throw checkpointStoppedError(target, error.action, error.last);
      }
      throw error;
    } finally {
      timer?.cancel();
    }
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
      checkpoint.current = null;
    },
  });

  const throwIfAborted = (signal?: AbortSignal) => {
    if (!signal?.aborted) return;
    throw signal.reason instanceof Error
      ? signal.reason
      : stoppedWhileStartingError();
  };

  const startProcessor = async ({
    partial,
    options: callerOptions,
    signal,
  }: LifecyclePayload): Promise<
    CurrentMessageProcessorPosition | undefined
  > => {
    try {
      throwIfAborted(signal);
      handlingStopped = false;

      return await collector.lifecycleScope(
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
          throwIfAborted(signal);

          lockLease.setRenewContext(renewHandlerContext);
          await lockLease.acquire(
            startScope,
            startOptions,
            renewHandlerContext,
            signal,
          );
          throwIfAborted(signal);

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
            throwIfAborted(signal);

            const initialPos = startPositionFrom(stored, startFrom);
            checkpoint.stored = stored;
            checkpoint.current = initialPos.checkpoint;
            checkpoint.lastHandled = initialPos.checkpoint;
            checkpoint.lastHandledAt = undefined;
            return initialPos;
          }, startOptions);

          logStarted(
            startScope,
            processorIds,
            initial.kind,
            initial.checkpoint,
          );
          return initial.position;
        },
        callerOptions.observabilityScope,
      );
    } finally {
      if (startAbort?.signal === signal) startAbort = undefined;
    }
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
        wakeWaiters(action);
        resetCheckpoints();
        await lockLease.release(stopScope, stopOptions);
      },
      stopOptions.observabilityScope,
    );

  const closeProcessor = async ({
    options: closeOptions,
  }: LifecyclePayload): Promise<void> => {
    wakeWaiters('closed');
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
          start: {
            to: 'running',
            run: ({ options: callerOptions, signal }) => {
              if (startAbort?.signal === signal) startAbort = undefined;
              return collector.lifecycleScope(
                EmmettSpans.processor.start,
                { processorId, instanceId, type },
                (startScope) => {
                  startScope.setAttributes(
                    {
                      ...processorIds,
                      [EmmettAttributes.processor.start.result]:
                        'already_active',
                    },
                    { target: 'currentSpan' },
                  );
                  return Promise.resolve(undefined);
                },
                callerOptions.observabilityScope,
              );
            },
          },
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

  const start = (
    partialOptions?: PartialHandlerContext<HandlerContext>,
  ): Promise<CurrentMessageProcessorPosition | undefined> => {
    if (closing) return Promise.reject(closedError());

    const partial = (partialOptions ??
      {}) as PartialHandlerContext<HandlerContext>;
    const options = scoped(partial);

    if (handlingStopped) {
      void lifecycle.send('stop', { partial, options }).catch(() => undefined);
    }

    startAbort ??= new AbortController();
    return lifecycle.send<CurrentMessageProcessorPosition | undefined>(
      'start',
      { partial, options, signal: startAbort.signal },
    );
  };

  const stop = (
    partialOptions?: PartialHandlerContext<HandlerContext>,
  ): Promise<void> => {
    const partial = (partialOptions ??
      {}) as PartialHandlerContext<HandlerContext>;
    startAbort?.abort(stoppedWhileStartingError());
    startAbort = undefined;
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
    startAbort?.abort(closedError());
    startAbort = undefined;

    closing = collector.lifecycleScope(
      EmmettSpans.processor.close,
      { processorId, instanceId, type },
      async (closeScope) => {
        const payload: LifecyclePayload = {
          partial,
          options: { ...callerOptions, observabilityScope: closeScope },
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
            checkpoint: checkpoint.current,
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
                    checkpoint.current,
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
    let failedBatch:
      RecordedMessage<MessageType, MessageMetadataType>[] | undefined;

    try {
      const result = await processingScope(
        async (context): Promise<BatchMessageHandlerResult> => {
          const { aboveCheckpoint, unhandled, stopIndex } = selectBatch(
            messages,
            {
              checkpoint: checkpoint.current,
              hasCheckpointer: checkpointer !== undefined,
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
        checkpoint.current = null;
      }

      wakeWaiters();
      return result;
    } catch (err) {
      scope.log(
        failureLog(
          EmmettSpans.processor.handle.operation,
          failedBatch ? 'batch handling failed' : 'processing failed',
          err,
          failedBatch
            ? batchFailureAttributes(
                processorIds,
                checkpoint.current,
                failedBatch,
              )
            : {
                ...processorIds,
                ...(checkpoint.current !== null
                  ? {
                      [EmmettAttributes.processor.checkpoint.before]:
                        checkpoint.current,
                    }
                  : {}),
              },
          attempt,
        ),
      );
      throw err;
    }
  };

  const afterFailedAttempt = async (
    decision: RetryDecision,
    attempt: BatchAttempt,
    partialContext: PartialHandlerContext<HandlerContext>,
    scope: ObservabilityScope,
  ): Promise<void> => {
    if (decision !== 'retry') {
      scope.setAttributes(
        {
          [EmmettAttributes.processor.retry.attempt]: attempt.number,
          [EmmettAttributes.processor.retry.decision]: decision,
        },
        { target: 'currentSpan' },
      );
      return;
    }

    if (!checkpointer) return;

    await processingScope(
      async (context) => {
        const latest = await readCheckpoint(
          scope,
          context,
          partialContext,
          false,
        );
        checkpoint.current = latest;
        checkpoint.stored = latest;
      },
      { ...partialContext, observabilityScope: scope },
    );
  };

  const handleWithRetries = async (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    partialContext: PartialHandlerContext<HandlerContext>,
    scope: ObservabilityScope,
  ): Promise<BatchMessageHandlerResult> => {
    let attemptNumber = 0;
    const last: {
      result: BatchMessageHandlerResult;
      error?: Error;
    } = { result: undefined };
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
        last.error = undefined;

        try {
          last.result = await runAttempt(
            messages,
            partialContext,
            scope,
            attempt,
          );
        } catch (error) {
          last.error =
            error instanceof Error ? error : new Error(String(error));
          decision = attempt.decision(error);
          await afterFailedAttempt(decision, attempt, partialContext, scope);
          throw error;
        }

        if (!MessageProcessor.result.isError(last.result)) return;

        decision = attempt.decision(last.result.error);
        await afterFailedAttempt(decision, attempt, partialContext, scope);
        throw last.result.error;
      },
      {
        ...retryOptions,
        retries,
        shouldRetryError: () => decision === 'retry',
      },
      { clock, scheduler, signal: partialContext.signal },
    ).catch(() => undefined);

    if (last.error !== undefined) throw last.error;
    return last.result;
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
      return checkpoint.lastHandled;
    },
    lastHandledMessageAge: () =>
      checkpoint.lastHandledAt !== undefined
        ? (clock.now() - checkpoint.lastHandledAt.getTime()) / 1000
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
            checkpoint: checkpoint.current,
            messageSource: partialContext.messageSource,
          },
          messages,
          (scope) =>
            retries > 0
              ? handleWithRetries(messages, partialContext, scope)
              : runAttempt(messages, partialContext, scope),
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

const isStoppedWait = (value: unknown): value is StoppedWait =>
  typeof value === 'object' &&
  value !== null &&
  'action' in value &&
  ((value as StoppedWait).action === 'stopped' ||
    (value as StoppedWait).action === 'closed');

const stoppedBy = (error: unknown): BatchMessageHandlerResult => ({
  type: 'STOP',
  error: error as EmmettError,
  reason: 'Error during message processing',
});

const selectBatch = <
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

const startPositionFrom = (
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
