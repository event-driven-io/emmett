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
import { asyncRetry } from '../resiliency';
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
  type SingleMessageHandlerResult,
} from '../typing';
import { systemClock } from '../utils/clock';
import {
  asyncDisposable,
  runSteps,
  type OrderedStep,
} from '../utils/lifecycle/closeable';
import { asyncAwaiter } from '../utils/promises';
import { Scheduler } from '../utils/scheduler';
import { stateMachine } from '../utils/stateMachine';
import {
  checkpointWaiters,
  getCheckpoint,
  skipHandledMessages,
  wasMessageHandled,
  type ProcessorCheckpoint,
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
  type ProjectorOptions,
  type ReactorOptions,
  type WaitOptions,
} from './types';

export * from './types';
export { wasMessageHandled } from './checkpoints';
export { defaultProcessingMessageProcessingScope } from './sessionScope';

const defaultProcessorRetries = 10;

type ProcessorState =
  | { readonly status: 'idle' }
  | {
      readonly status: 'starting';
      readonly promise: Promise<CurrentMessageProcessorPosition | undefined>;
      readonly abortController: AbortController;
    }
  | { readonly status: 'active' }
  | { readonly status: 'deactivated' }
  | { readonly status: 'stopping'; readonly promise: Promise<void> }
  | {
      readonly status: 'closing';
      readonly promise: Promise<void>;
      readonly stopPromise: Promise<void>;
    }
  | { readonly status: 'closed'; readonly promise: Promise<void> };

type RetryDecision =
  'retry' | 'closed' | 'not_retryable' | 'attempts_exhausted';

type BatchAttempt = {
  number: number;
  willRetry: (error: unknown) => boolean;
  decision: (error: unknown) => RetryDecision;
};

const settle = (promise: Promise<unknown>): Promise<void> =>
  promise.then(
    () => undefined,
    () => undefined,
  );

const stoppedBy = (error: unknown): BatchMessageHandlerResult => ({
  type: 'STOP',
  error: error as EmmettError,
  reason: 'Error during message processing',
});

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

  const checkpoint = {
    active: null as ProcessorCheckpoint | null,
    stored: null as ProcessorCheckpoint | null,
    lastHandled: null as ProcessorCheckpoint | null,
    lastHandledTimestamp: undefined as Date | undefined,
  };

  const waiters = checkpointWaiters({ processorId, instanceId, scheduler });

  const lifecycle = stateMachine<ProcessorState>({
    initial: { status: 'idle' },
    transitions: {
      idle: ['starting', 'stopping', 'closing'],
      starting: ['active', 'idle', 'stopping', 'closing'],
      active: ['deactivated', 'stopping', 'closing'],
      deactivated: ['starting', 'stopping', 'closing'],
      stopping: ['idle', 'closing'],
      closing: ['closed'],
      closed: [],
    },
  });

  let pendingStart:
    | {
        readonly promise: Promise<CurrentMessageProcessorPosition | undefined>;
        readonly cancel: (error: Error) => void;
      }
    | undefined;

  const isActive = (): boolean => lifecycle.status === 'active';

  const deactivate = () => {
    if (lifecycle.status === 'active') {
      lifecycle.transition({ status: 'deactivated' });
    }
  };

  const closedError = () =>
    new EmmettError(
      `Processor '${processorId}' is closed and cannot be started again`,
    );

  const stoppedWhileStartingError = () =>
    new EmmettError(`Processor '${processorId}' was stopped while starting`);

  const cancelPendingStart = (error: Error) => {
    if (!pendingStart) return;
    const waiting = pendingStart;
    pendingStart = undefined;
    waiting.cancel(error);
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
      deactivate();
      checkpoint.active = null;
    },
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

  const readStoredCheckpoint = async (
    scope: ObservabilityScope,
    context: HandlerContext,
    partialContext: PartialHandlerContext<HandlerContext>,
    recordLastAttribute: boolean,
  ): Promise<ProcessorCheckpoint | null> => {
    if (!checkpointer) return checkpoint.stored;

    return scope.scope(
      EmmettSpans.processor.checkpoint.read,
      async (readScope) => {
        const { lastCheckpoint } = await checkpointer.read(
          { processorId, partition, version },
          { ...partialContext, ...context, observabilityScope: readScope },
        );
        if (recordLastAttribute && lastCheckpoint !== null) {
          readScope.setAttributes(
            { [EmmettAttributes.processor.checkpoint.last]: lastCheckpoint },
            { target: 'currentSpan' },
          );
        }
        return lastCheckpoint;
      },
    );
  };

  const reloadCheckpoint = async (
    partialContext: PartialHandlerContext<HandlerContext>,
    scope: ObservabilityScope,
  ): Promise<void> => {
    if (!checkpointer) return;

    await processingScope(
      async (context) => {
        const latest = await readStoredCheckpoint(
          scope,
          context,
          partialContext,
          false,
        );
        checkpoint.active = latest;
        checkpoint.stored = latest;
      },
      { ...partialContext, observabilityScope: scope },
    );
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
          if (signal.aborted) throw stoppedWhileStartingError();
        };

        const runGuarded = async <T>(step: () => Promise<T>): Promise<T> => {
          ensureNotAborted();
          const value = await step();
          ensureNotAborted();
          return value;
        };

        const recordStarted = (
          startFromKind: 'BEGINNING' | 'END' | 'checkpoint' | 'explicit',
          value: ProcessorCheckpoint | null,
        ) => {
          const attributes = {
            ...processorIds,
            [EmmettAttributes.processor.start.from]: startFromKind,
            ...(value !== null
              ? { [EmmettAttributes.processor.checkpoint.last]: value }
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

        await runGuarded(() => init(startOptions));

        const {
          observabilityScope: _ignored,
          signal: _ignoredSignal,
          ...renewContext
        } = partialOptions;
        const renewHandlerContext =
          renewContext as PartialHandlerContext<HandlerContext>;
        lockLease.setRenewContext(renewHandlerContext);

        if (
          checkpoint.active !== null &&
          (!lockOptions.lock || lockLease.isAcquired)
        ) {
          recordStarted('checkpoint', checkpoint.active);
          return { lastCheckpoint: checkpoint.active };
        }

        await runGuarded(() =>
          lockLease.acquire(
            startScope,
            startOptions,
            renewHandlerContext,
            signal,
          ),
        );

        const initial = await runGuarded(() =>
          Promise.resolve(
            processingScope(async (context) => {
              if (hooks.onStart) {
                await runGuarded(() =>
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

              const stored = await readStoredCheckpoint(
                context.observabilityScope,
                context,
                startOptions,
                true,
              );
              ensureNotAborted();

              checkpoint.stored = stored;
              checkpoint.active = stored;
              checkpoint.lastHandled = stored;
              checkpoint.lastHandledTimestamp = undefined;

              if (stored !== null) {
                return {
                  position: { lastCheckpoint: stored } as const,
                  kind: 'checkpoint' as const,
                  value: stored,
                };
              }

              if (startFrom !== undefined && typeof startFrom !== 'string') {
                checkpoint.active = startFrom.lastCheckpoint;
                checkpoint.lastHandled = startFrom.lastCheckpoint;
                return {
                  position: startFrom,
                  kind: 'explicit' as const,
                  value: startFrom.lastCheckpoint,
                };
              }

              const kind: 'BEGINNING' | 'END' =
                startFrom === 'END' ? 'END' : 'BEGINNING';
              return { position: kind, kind, value: null };
            }, startOptions),
          ),
        );

        recordStarted(initial.kind, initial.value);
        return initial.position;
      },
      callerOptions.observabilityScope,
    );

  const beginStart = (
    partialOptions: PartialHandlerContext<HandlerContext>,
    callerOptions: ScopedOptions,
  ): Promise<CurrentMessageProcessorPosition | undefined> => {
    const startRun = asyncAwaiter<
      CurrentMessageProcessorPosition | undefined
    >();
    const abortController = new AbortController();

    lifecycle.transition({
      status: 'starting',
      promise: startRun.wait,
      abortController,
    });

    startProcessor(partialOptions, callerOptions, abortController.signal).then(
      (position) => {
        if (lifecycle.status === 'starting') {
          lifecycle.transition({ status: 'active' });
          lockLease.scheduleRenewal();
        }
        startRun.resolve(position);
      },
      (error: unknown) => {
        if (lifecycle.status === 'starting') {
          lifecycle.transition({ status: 'idle' });
        }
        startRun.reject(error);
      },
    );

    return startRun.wait;
  };

  const stopProcessor = (
    stopOptions: ScopedOptions,
    action: 'stopped' | 'closed',
    inFlightStart?: Promise<unknown>,
  ): Promise<void> =>
    collector.lifecycleScope(
      EmmettSpans.processor.stop,
      { processorId, instanceId, type },
      async (stopScope) => {
        lockLease.clearRenewal();
        if (inFlightStart) await settle(inFlightStart);

        waiters.rejectAll(
          lifecycle.status === 'closing' ? 'closed' : action,
          checkpoint.active,
        );
        checkpoint.active = null;
        checkpoint.stored = null;
        checkpoint.lastHandled = null;
        checkpoint.lastHandledTimestamp = undefined;

        await lockLease.release(stopScope, stopOptions);
      },
      stopOptions.observabilityScope,
    );

  const start = (
    partialOptions?: PartialHandlerContext<HandlerContext>,
  ): Promise<CurrentMessageProcessorPosition | undefined> => {
    const { partialOptions: normalized, scopedOptions } =
      normalizeOptions(partialOptions);
    const current = lifecycle.state;

    if (current.status === 'closing' || current.status === 'closed') {
      return Promise.reject(closedError());
    }

    if (current.status === 'starting') return current.promise;

    if (current.status === 'active') {
      return collector.lifecycleScope(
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
        scopedOptions.observabilityScope,
      );
    }

    if (current.status === 'stopping') {
      if (pendingStart) return pendingStart.promise;

      let cancelledWith: Error | undefined;
      const promise = lifecycle
        .when((state) => state.status !== 'stopping')
        .catch(() => lifecycle.state)
        .then((next) => {
          if (pendingStart?.promise === promise) pendingStart = undefined;
          if (cancelledWith) throw cancelledWith;
          if (next.status === 'closing' || next.status === 'closed') {
            throw closedError();
          }
          return beginStart(normalized, scopedOptions);
        });

      pendingStart = {
        promise,
        cancel: (error) => {
          cancelledWith = error;
        },
      };
      return promise;
    }

    return beginStart(normalized, scopedOptions);
  };

  const stop = (
    partialOptions?: PartialHandlerContext<HandlerContext>,
  ): Promise<void> => {
    cancelPendingStart(stoppedWhileStartingError());

    const current = lifecycle.state;
    if (current.status === 'closed') return Promise.resolve();
    if (current.status === 'idle' && !lockLease.isAcquired) {
      return Promise.resolve();
    }
    if (current.status === 'closing') return current.stopPromise;
    if (current.status === 'stopping') return current.promise;

    const inFlightStart = current.status === 'starting' ? current : undefined;
    inFlightStart?.abortController.abort();

    const stopRun = asyncAwaiter<void>();
    lifecycle.transition({ status: 'stopping', promise: stopRun.wait });

    const { scopedOptions } = normalizeOptions(partialOptions);
    stopProcessor(scopedOptions, 'stopped', inFlightStart?.promise)
      .finally(() => {
        if (lifecycle.status === 'stopping') {
          lifecycle.transition({ status: 'idle' });
        }
      })
      .then(stopRun.resolve, stopRun.reject);

    return stopRun.wait;
  };

  const close = (
    partialOptions?: PartialHandlerContext<HandlerContext>,
  ): Promise<void> => {
    cancelPendingStart(closedError());

    const previous = lifecycle.state;
    if (previous.status === 'closing' || previous.status === 'closed') {
      return previous.promise;
    }

    const inFlightStart = previous.status === 'starting' ? previous : undefined;
    inFlightStart?.abortController.abort();

    const needsStop =
      previous.status !== 'stopping' &&
      (previous.status !== 'idle' || lockLease.isAcquired);

    const closeRun = asyncAwaiter<void>();
    const stopPhase = needsStop ? asyncAwaiter<void>() : undefined;
    const stopPromise =
      previous.status === 'stopping'
        ? previous.promise
        : (stopPhase?.wait ?? Promise.resolve());

    lifecycle.transition({
      status: 'closing',
      promise: closeRun.wait,
      stopPromise,
    });

    const markClosed = () => {
      if (lifecycle.status === 'closing') {
        lifecycle.transition({ status: 'closed', promise: closeRun.wait });
      }
    };

    const { scopedOptions } = normalizeOptions(partialOptions);

    collector
      .lifecycleScope(
        EmmettSpans.processor.close,
        { processorId, instanceId, type },
        async (closeScope) => {
          const steps: OrderedStep[] = [];

          if (previous.status === 'stopping') {
            steps.push(() => previous.promise);
          } else if (stopPhase) {
            steps.push(() => {
              const stopping = stopProcessor(
                { ...scopedOptions, observabilityScope: closeScope },
                'closed',
                inFlightStart?.promise,
              );
              stopping.then(stopPhase.resolve, stopPhase.reject);
              return stopping;
            });
          }

          steps.push(() => waiters.rejectAll('closed', checkpoint.active));

          if (hooks.onClose) {
            steps.push(async () => {
              try {
                await processingScope((context) => hooks.onClose!(context), {
                  ...scopedOptions,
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
        scopedOptions.observabilityScope,
      )
      .finally(markClosed)
      .then(closeRun.resolve, closeRun.reject);

    return closeRun.wait;
  };

  const checkpointBefore = () =>
    checkpoint.active !== null
      ? { [EmmettAttributes.processor.checkpoint.before]: checkpoint.active }
      : {};

  const batchAttempt = (number: number, signal?: AbortSignal): BatchAttempt => {
    let cached: RetryDecision | undefined;

    const decision = (error: unknown): RetryDecision =>
      (cached ??=
        !isActive() || signal?.aborted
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

  const batchHandlingFailed = (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    err: unknown,
    attempt?: BatchAttempt,
  ): LogEvent => {
    const first = messages[0] ? getCheckpoint(messages[0]) : null;
    const last = messages[messages.length - 1]
      ? getCheckpoint(messages[messages.length - 1]!)
      : null;

    return failureLog(
      EmmettSpans.processor.handle.operation,
      'batch handling failed',
      err,
      {
        ...processorIds,
        [EmmettAttributes.processor.batch.message.count]: messages.length,
        ...(first !== null
          ? { [EmmettAttributes.processor.batch.checkpoint.first]: first }
          : {}),
        ...(last !== null
          ? { [EmmettAttributes.processor.batch.checkpoint.last]: last }
          : {}),
        ...checkpointBefore(),
      },
      attempt,
    );
  };

  const messageHandlingFailed = (
    message: RecordedMessage<MessageType, MessageMetadataType>,
    err: unknown,
    attempt?: BatchAttempt,
  ): LogEvent => {
    const meta = message.metadata as Record<string, unknown>;
    return failureLog(
      EmmettSpans.processor.message.handle.operation,
      'message handling failed',
      err,
      {
        ...processorIds,
        [EmmettAttributes.message.type]: message.type,
        ...(meta.messageId !== undefined
          ? { [EmmettAttributes.message.id]: meta.messageId }
          : {}),
        ...(meta.streamName !== undefined
          ? { [EmmettAttributes.stream.name]: meta.streamName }
          : {}),
        ...(meta.streamPosition !== undefined
          ? {
              [EmmettAttributes.stream.position]: Number(meta.streamPosition),
            }
          : {}),
        ...checkpointBefore(),
      },
      attempt,
    );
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
            checkpoint: checkpoint.active,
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
              messageScope.log(messageHandlingFailed(message, err, attempt));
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
          const messagesAboveCheckpoint = checkpointer
            ? skipHandledMessages(messages, checkpoint.active)
            : messages.filter(
                (message) => !wasMessageHandled(message, checkpoint.active),
              );

          const upcastedMessages = messagesAboveCheckpoint
            .map((message) =>
              upcastRecordedMessage(
                message as unknown as RecordedMessage<
                  MessagePayloadType,
                  MessageMetadataType
                >,
                upcast ? { upcast } : undefined,
              ),
            )
            .filter(
              (upcasted) => !canHandle || canHandle.includes(upcasted.type),
            );

          const stopIndex =
            isCustomBatch && stopAfter
              ? upcastedMessages.findIndex(stopAfter)
              : -1;
          const unhandledMessages =
            stopIndex !== -1
              ? upcastedMessages.slice(0, stopIndex + 1)
              : upcastedMessages;

          let batchResult: BatchMessageHandlerResult;
          try {
            batchResult = await runBatchHandler(
              unhandledMessages,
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
            if (isCustomBatch) failedBatch = unhandledMessages;
            throw err;
          }

          const processingResult: BatchMessageHandlerResult =
            batchResult?.type === 'STOP'
              ? batchResult
              : stopIndex !== -1
                ? {
                    type: 'STOP',
                    reason: 'Stop condition reached',
                    lastSuccessfulMessage: unhandledMessages[stopIndex],
                  }
                : batchResult;

          const isStop = processingResult?.type === 'STOP';
          const checkpointMessage = (
            isStop
              ? processingResult.lastSuccessfulMessage
              : messagesAboveCheckpoint[messagesAboveCheckpoint.length - 1]
          ) as RecordedMessage<MessageType, MessageMetadataType> | undefined;

          if (checkpointMessage) {
            if (checkpointer) {
              const storeResult: StoreProcessorCheckpointResult =
                await checkpointer.store(
                  {
                    processorId,
                    version,
                    message: checkpointMessage,
                    lastCheckpoint: checkpoint.stored,
                    partition,
                    processorInstanceId: lockOptions.lock?.processorInstanceId,
                  },
                  context,
                );

              if (storeResult.success) {
                checkpoint.active = storeResult.newCheckpoint;
                checkpoint.stored = storeResult.newCheckpoint;
                checkpoint.lastHandled =
                  getCheckpoint(checkpointMessage) ?? checkpoint.lastHandled;
                checkpoint.lastHandledTimestamp =
                  checkpointMessage.metadata.timestamp;

                if (lockLease.isAcquired) lockLease.scheduleRenewal();
                scope.setAttributes({
                  [EmmettAttributes.processor.checkpoint.after]:
                    storeResult.newCheckpoint ?? undefined,
                });
              } else if (
                storeResult.reason === 'TAKEN_OVER' ||
                storeResult.reason === 'MISMATCH'
              ) {
                checkpoint.active = null;
                checkpoint.stored = null;
                deactivate();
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
              } else {
                checkpoint.lastHandled =
                  getCheckpoint(checkpointMessage) ?? checkpoint.lastHandled;
                checkpoint.lastHandledTimestamp =
                  checkpointMessage.metadata.timestamp;
              }
            } else {
              checkpoint.lastHandled =
                getCheckpoint(checkpointMessage) ?? checkpoint.lastHandled;
              checkpoint.lastHandledTimestamp =
                checkpointMessage.metadata.timestamp;
            }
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
        checkpoint.active = null;
      }

      waiters.notify(checkpoint.active);
      return result;
    } catch (err) {
      scope.log(
        failedBatch
          ? batchHandlingFailed(failedBatch, err, attempt)
          : failureLog(
              EmmettSpans.processor.handle.operation,
              'processing failed',
              err,
              {
                ...processorIds,
                ...checkpointBefore(),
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

        const attempt = batchAttempt(++attemptNumber, partialContext.signal);
        latestAttempt = attempt;
        lastAttempt = attemptBatch(messages, partialContext, scope, attempt);

        const result = await lastAttempt.catch(stoppedBy);
        if (!MessageProcessor.result.isError(result)) return;

        const decision = attempt.decision(result.error);

        if (decision === 'retry') {
          await reloadCheckpoint(partialContext, scope);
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
    init: (partialOptions) =>
      init(normalizeOptions(partialOptions).scopedOptions),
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
      checkpoint.lastHandledTimestamp !== undefined
        ? (clock.now() - checkpoint.lastHandledTimestamp.getTime()) / 1000
        : undefined,
    whenProcessed: (target: ProcessorCheckpoint, waitOptions?: WaitOptions) =>
      waiters.waitUntil(
        target,
        {
          current: checkpoint.active,
          isClosed:
            lifecycle.status === 'closing' || lifecycle.status === 'closed',
        },
        waitOptions?.timeout,
      ),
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
            checkpoint: checkpoint.active,
            messageSource: partialContext.messageSource,
          },
          messages,
          (scope) =>
            retries > 0
              ? attemptBatchWithRetries(messages, partialContext, scope)
              : attemptBatch(messages, partialContext, scope),
        );

        if (result?.type === 'STOP') {
          deactivate();
          lockLease.clearRenewal();
        }

        return result;
      } catch (err) {
        deactivate();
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
