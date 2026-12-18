import {
  LogEvent,
  noopScope,
  type ObservabilityScope,
  type TelemetryName,
} from '@event-driven-io/almanac';
import { v7 as uuid } from 'uuid';
import type { ProcessorObservabilityConfig } from '.';
import { EmmettError, isTransientError } from '../errors';
import { upcastRecordedMessage } from '../eventStore';
import type {
  EmmettObservabilityConfig,
  OperationObservabilityOptions,
  WithObservabilityScope,
} from '../observability';
import {
  EmmettAttributes,
  EmmettSpans,
  withOperationScope,
} from '../observability';
import type { ProjectionDefinition } from '../projections';
import type { EventStore } from '../eventStore/eventStore';
import type { JSONSerializationOptions } from '../serialization';
import {
  withCheckpointBehaviours,
  withStoreBehaviours,
  type EventStoreBehaviour,
} from '../eventStore/eventStoreBehaviour';
import {
  defaultTag,
  type AnyEvent,
  type AnyMessage,
  type AnyMessageHandlerContext,
  type AnyReadEventMetadata,
  type AnyRecordedMessageMetadata,
  type BatchMessageHandlerResult,
  type BatchRecordedMessageHandlerWithContext,
  type CanHandle,
  type Event,
  type Message,
  type MessageHandlerContext,
  type PartialHandlerContext,
  type RecordedMessage,
  type SingleMessageHandlerResult,
  type SingleRecordedMessageHandlerWithContext,
} from '../typing';
import { systemClock, type Clock } from '../utils/clock';
import { Scheduler, type ScheduledTask } from '../utils/scheduler';
import { asyncDisposable } from '../utils/closeable';
import { onShutdown } from '../utils/lifecycle';
import { asyncAwaiter } from '../utils/promises';
import { asyncRetry, type AsyncRetryOptions } from '../resiliency';
import { DefaultMessageHandlerRetryOptions } from '../typing';
import {
  getCheckpoint,
  ProcessorCheckpoint,
  type Checkpointer,
  type StoreProcessorCheckpointResult,
} from './checkpoints';
import { inMemoryCheckpointer } from './inMemoryProcessors';
import { processorCollector, processorObservability } from './observability';
import {
  DefaultProcessorLockPolicy,
  DefaultProcessorLockRenewIntervalInMs,
  DefaultProcessorLockRenewRetryOptions,
  type LockAcquisitionPolicy,
  type ProcessorLock,
  type ProcessorLockOptions,
  type ProcessorLockOwner,
} from './processorLock';

export type CurrentMessageProcessorPosition =
  { lastCheckpoint: ProcessorCheckpoint } | 'BEGINNING' | 'END';

export const CurrentMessageProcessorPosition = {
  compare: (
    a: CurrentMessageProcessorPosition,
    b: CurrentMessageProcessorPosition,
  ) => {
    if (a === b) return 0;

    if (a === 'BEGINNING') return -1;
    if (b === 'BEGINNING') return 1;

    if (a === 'END') return 1;
    if (b === 'END') return -1;

    return ProcessorCheckpoint.compare(a.lastCheckpoint, b.lastCheckpoint);
  },
  zip: (
    checkpoints: (CurrentMessageProcessorPosition | undefined)[],
  ): CurrentMessageProcessorPosition => {
    if (checkpoints.length === 0) return 'BEGINNING';

    return (
      checkpoints
        .map((pos) => (pos === undefined ? 'BEGINNING' : pos))
        .sort((a, b) => CurrentMessageProcessorPosition.compare(a, b))[0] ??
      'BEGINNING'
    );
  },
};

export const wasMessageHandled = <
  MessageType extends AnyMessage = AnyMessage,
  MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
>(
  message: RecordedMessage<MessageType, MessageMetadataType>,
  checkpoint: ProcessorCheckpoint | null,
): boolean => {
  //TODO Make it smarter
  const messageCheckpoint = getCheckpoint(message);

  return (
    messageCheckpoint !== null &&
    messageCheckpoint !== undefined &&
    checkpoint !== null &&
    checkpoint !== undefined &&
    ProcessorCheckpoint.compare(messageCheckpoint, checkpoint) <= 0
  );
};

const skippingHandledMessages = <
  MessageType extends AnyMessage,
  MessageMetadataType extends AnyReadEventMetadata,
>(
  messages: RecordedMessage<MessageType, MessageMetadataType>[],
  checkpoint: ProcessorCheckpoint | null,
): RecordedMessage<MessageType, MessageMetadataType>[] => {
  let lastHandled = checkpoint;

  return messages.filter((message) => {
    if (wasMessageHandled(message, lastHandled)) return false;

    lastHandled = getCheckpoint(message) ?? lastHandled;
    return true;
  });
};

export type MessageProcessorStartFrom =
  | CurrentMessageProcessorPosition
  /** @deprecated omit `startFrom` instead */
  | 'CURRENT';

export type MessageProcessorType = 'projector' | 'reactor';
export const MessageProcessorType = {
  PROJECTOR: 'projector' as MessageProcessorType,
  REACTOR: 'reactor' as MessageProcessorType,
};

export type WaitOptions = {
  /**
   * Maximum time to wait, in milliseconds. When it elapses before the
   * awaited point is reached, the returned promise rejects with a descriptive
   * {@link EmmettError} instead of hanging. Omit to wait indefinitely.
   */
  timeout?: number;
};

const raceWithTimeout = (
  wait: Promise<void>,
  timeout: number | undefined,
  timeoutMessage: () => string,
  scheduler: Scheduler,
): Promise<void> => {
  if (timeout === undefined) return wait;

  let timer: ScheduledTask | undefined;
  const timeoutPromise = new Promise<void>((_resolve, reject) => {
    timer = scheduler.schedule(
      () => reject(new EmmettError(timeoutMessage())),
      timeout,
    );
  });

  return Promise.race([wait, timeoutPromise]).finally(() => timer?.cancel());
};

/**
 * Handles the messages a consumer passes to it and stores its checkpoint.
 * Create it with {@link reactor}, {@link projector} or a driver's factory, which
 * fill in the defaults. Close it with `close()` or `await using`.
 */
export type MessageProcessor<
  MessageType extends AnyMessage = AnyMessage,
  MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
> = {
  id: string;
  instanceId: string;
  type: string;
  canHandle?: string[];
  init: (options?: PartialHandlerContext<HandlerContext>) => Promise<void>;
  start: (
    options?: PartialHandlerContext<HandlerContext>,
  ) => Promise<CurrentMessageProcessorPosition | undefined>;
  close: (
    closeOptions?: PartialHandlerContext<HandlerContext>,
  ) => Promise<void>;
  isActive: boolean;
  lastHandledCheckpoint: ProcessorCheckpoint | null;
  /**
   * Seconds between the `timestamp` of the last message the processor handled
   * and now, by the processor's clock. `undefined` when that message has no
   * `timestamp`.
   */
  lastHandledMessageAge?: () => number | undefined;
  /**
   * Resolves once the processor has stored a checkpoint at or past the given
   * one. Resolves immediately when that point was already reached, so it never
   * races an append that has already been processed. Rejects on
   * {@link WaitOptions.timeout}. On `Scheduler.fixed` the wait moves the
   * scheduler's clock until it settles.
   */
  whenProcessed: (
    checkpoint: ProcessorCheckpoint,
    options?: WaitOptions,
  ) => Promise<void>;
  handle: BatchRecordedMessageHandlerWithContext<
    MessageType,
    MessageMetadataType,
    PartialHandlerContext<HandlerContext>
  >;
} & AsyncDisposable;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyMessageProcessor<MessageType extends AnyMessage = any> =
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  MessageProcessor<MessageType, any, any>;

const isMessageProcessor = (value: unknown): value is AnyMessageProcessor => {
  if (typeof value !== 'object' || value === null) return false;

  const candidate = value as Partial<AnyMessageProcessor>;

  return (
    typeof candidate.id === 'string' &&
    typeof candidate.instanceId === 'string' &&
    typeof candidate.init === 'function' &&
    typeof candidate.start === 'function' &&
    typeof candidate.close === 'function' &&
    typeof candidate.whenProcessed === 'function' &&
    typeof candidate.handle === 'function'
  );
};

export type ProcessorMessageType<ProcessorType> =
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ProcessorType extends MessageProcessor<infer MessageType, any, any>
    ? MessageType
    : never;

export type EnsureCompatibleProcessor<
  ProcessorType,
  ConsumerMessageType extends Message,
> = [ProcessorType] extends [
  MessageProcessor<
    infer _ProcessorMessageType extends ConsumerMessageType,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    any
  >,
]
  ? unknown
  : never;

export type CompatibleProcessor<
  ConsumerMessageType extends AnyMessage,
  ProcessorType extends AnyMessageProcessor,
> = ProcessorType &
  EnsureCompatibleProcessor<ProcessorType, ConsumerMessageType>;

export type RegisterMessageProcessor<ConsumerMessageType extends Message> = <
  ProcessorType extends AnyMessageProcessor,
>(
  processor: CompatibleProcessor<ConsumerMessageType, ProcessorType>,
) => ProcessorType;

export type MessageProcessorFactory<
  ConsumerMessageType extends AnyMessage,
  OptionsType,
  ProcessorType extends AnyMessageProcessor,
> = (
  options: OptionsType,
) => CompatibleProcessor<ConsumerMessageType, ProcessorType>;

export type AnyMessageProcessorFactory<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ConsumerMessageType extends AnyMessage = any,
> = MessageProcessorFactory<
  ConsumerMessageType,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  any,
  AnyMessageProcessor
>;

export type ProcessorFactoryDefaults = {
  observability?: EmmettObservabilityConfig;
  retry?: AsyncRetryOptions;
  behaviours?: EventStoreBehaviour[];
  clock?: Clock;
  scheduler?: Scheduler;
};

export const withMessageProcessorFactory = <
  ConsumerMessageType extends Message,
  ProcessorFactory extends AnyMessageProcessorFactory<ConsumerMessageType>,
>(
  register: RegisterMessageProcessor<ConsumerMessageType>,
  factory: ProcessorFactory,
  withDefaults: (
    options: ProcessorFactoryDefaults,
  ) => ProcessorFactoryDefaults = (options) => options,
): RegisterMessageProcessor<ConsumerMessageType> & ProcessorFactory => {
  const registerOrCreate = (
    processorOrOptions: AnyMessageProcessor | ProcessorFactoryDefaults,
  ): AnyMessageProcessor => {
    const processor = isMessageProcessor(processorOrOptions)
      ? processorOrOptions
      : factory(withDefaults(processorOrOptions));

    return register(processor);
  };

  return registerOrCreate as RegisterMessageProcessor<ConsumerMessageType> &
    ProcessorFactory;
};

export const MessageProcessor = {
  result: {
    skip: (options?: { reason?: string }): SingleMessageHandlerResult => ({
      type: 'SKIP',
      ...(options ?? {}),
    }),
    stop: (options?: {
      reason?: string;
      error?: EmmettError;
    }): SingleMessageHandlerResult => ({
      type: 'STOP',
      ...(options ?? {}),
    }),
    isError: (
      result: unknown,
    ): result is { type: 'STOP'; error: EmmettError } =>
      typeof result === 'object' &&
      result !== null &&
      'type' in result &&
      result.type === 'STOP' &&
      'error' in result &&
      result.error !== undefined,
  },
};

export type MessageProcessingScope<
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
> = <Result = SingleMessageHandlerResult>(
  handler: (context: HandlerContext) => Result | Promise<Result>,
  partialContext: WithObservabilityScope<PartialHandlerContext<HandlerContext>>,
) => Result | Promise<Result>;

export type ProcessorHooks<
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
> = {
  onInit?: OnReactorInitHook<HandlerContext>;
  onStart?: OnReactorStartHook<HandlerContext>;
  onClose?: OnReactorCloseHook<HandlerContext>;
  onLockRenewed?: OnReactorLockRenewedHook;
  onLockTakenOver?: OnReactorLockTakenOverHook;
};

export type BaseMessageProcessorOptions<
  MessageType extends AnyMessage = AnyMessage,
  MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
> = {
  type?: string;
  processorId: string;
  processorInstanceId?: string;
  version?: number;
  partition?: string;
  startFrom?: MessageProcessorStartFrom;
  stopAfter?: (
    message: RecordedMessage<MessageType, MessageMetadataType>,
  ) => boolean;
  processingScope?: MessageProcessingScope<HandlerContext>;
  checkpoints?:
    Checkpointer<MessageType, MessageMetadataType, HandlerContext> | 'DISABLED';
  canHandle?: CanHandle<MessageType>;
  hooks?: ProcessorHooks<HandlerContext>;
  lock?: ProcessorLockOptions<HandlerContext>;
  retry?: AsyncRetryOptions;
  behaviours?: EventStoreBehaviour[];
  clock?: Clock;
  scheduler?: Scheduler;
} & JSONSerializationOptions & {
    observability?: ProcessorObservabilityConfig;
  };

export type HandlerOptions<
  MessageType extends AnyMessage = AnyMessage,
  MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
> =
  | {
      eachMessage: SingleRecordedMessageHandlerWithContext<
        MessageType,
        MessageMetadataType,
        HandlerContext
      >;
      eachBatch?: never;
    }
  | {
      eachMessage?: never;
      eachBatch: BatchRecordedMessageHandlerWithContext<
        MessageType,
        MessageMetadataType,
        HandlerContext
      >;
    };

export type OnReactorInitHook<
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
> = (context: HandlerContext) => Promise<void>;

export type OnReactorStartHook<
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
> = (context: HandlerContext) => Promise<void>;

export type OnReactorCloseHook<
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
> = (context: HandlerContext) => Promise<void>;

export type OnReactorLockRenewedHook = (
  owner: ProcessorLockOwner,
) => Promise<void>;

export type OnReactorLockTakenOverHook = (
  owner: ProcessorLockOwner,
) => Promise<void>;

export type ReactorOptions<
  MessageType extends AnyMessage = AnyMessage,
  MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
  MessagePayloadType extends AnyMessage = MessageType,
> = BaseMessageProcessorOptions<
  MessageType,
  MessageMetadataType,
  HandlerContext
> &
  HandlerOptions<MessageType, MessageMetadataType, HandlerContext> & {
    messageOptions?: {
      schema?: {
        versioning?: { upcast?: (event: MessagePayloadType) => MessageType };
      };
    };
  };

export type ProjectorOptions<
  EventType extends AnyEvent = AnyEvent,
  MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
  EventPayloadType extends Event = EventType,
> = Omit<
  BaseMessageProcessorOptions<EventType, MessageMetadataType, HandlerContext>,
  'type' | 'processorId'
> & { processorId?: string } & {
  truncateOnStart?: boolean;
  projection: ProjectionDefinition<
    EventType,
    MessageMetadataType,
    HandlerContext,
    EventPayloadType
  >;
};

export const defaultProcessingMessageProcessingScope = <
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
  Result = SingleMessageHandlerResult,
>(
  handler: (
    context: WithObservabilityScope<HandlerContext>,
  ) => Result | Promise<Result>,
  partialContext: WithObservabilityScope<PartialHandlerContext<HandlerContext>>,
) =>
  handler({
    ...partialContext,
    observabilityScope: partialContext.observabilityScope ?? noopScope,
  } as WithObservabilityScope<HandlerContext>);

type AppendingMessageStore = {
  appendToStream: (
    streamName: string,
    messages: unknown[],
    options?: { observability?: OperationObservabilityOptions },
  ) => unknown;
};

const isAppendingMessageStore = (
  store: unknown,
): store is AppendingMessageStore =>
  typeof (store as AppendingMessageStore | undefined)?.appendToStream ===
  'function';

const appendsThroughItsSession = (
  context: unknown,
): context is MessageHandlerContext<
  Record<never, never>,
  { messageStore: AppendingMessageStore }
> =>
  isAppendingMessageStore(
    (context as { session?: { messageStore?: unknown } } | undefined)?.session
      ?.messageStore,
  );

/**
 * Binds the message store handed to the handler to the scope of the message
 * being handled, so what a handler appends continues the triggering message's
 * flow without threading the scope by hand. A handler passing its own scope or
 * parent still wins.
 */
const withScopedMessageStore = <HandlerContext>(
  context: HandlerContext,
  scope: ObservabilityScope,
): HandlerContext => {
  if (!appendsThroughItsSession(context)) return context;

  const { session } = context;

  const messageStore = new Proxy(session.messageStore, {
    get: (target, property, receiver): unknown => {
      if (property !== 'appendToStream')
        return Reflect.get(target, property, receiver);

      return (
        streamName: string,
        messages: unknown[],
        options?: { observability?: OperationObservabilityOptions },
      ) =>
        target.appendToStream(streamName, messages, {
          ...options,
          observability:
            (options?.observability?.scope ?? options?.observability?.parent)
              ? options.observability
              : withOperationScope(scope, options?.observability),
        });
    },
  });

  return {
    ...context,
    session: { ...session, messageStore },
  };
};

const isEventStore = (
  store: AppendingMessageStore,
): store is AppendingMessageStore & EventStore =>
  'aggregateStream' in store &&
  'readStream' in store &&
  'streamExists' in store &&
  'consumer' in store;

const withSessionStoreBehaviours = <HandlerContext>(
  context: HandlerContext,
  behaviours: EventStoreBehaviour[] | undefined,
): HandlerContext => {
  if (!behaviours?.length || !appendsThroughItsSession(context)) return context;

  const { session } = context;
  if (!isEventStore(session.messageStore)) return context;

  return {
    ...context,
    session: {
      ...session,
      messageStore: withStoreBehaviours(session.messageStore, behaviours),
    },
  };
};

export const defaultProcessorVersion = 1;

const defaultProcessorRetries = 10;

const retriesOf = (retryOptions: AsyncRetryOptions): number =>
  retryOptions.retries ?? defaultProcessorRetries;
export const defaultProcessorPartition = defaultTag;

export const getProcessorInstanceId = (processorId: string): string =>
  `${processorId}:${uuid()}`;

export const getProjectorId = (options: { projectionName: string }): string =>
  `emt:processor:projector:${options.projectionName}`;

const acquireProcessorLock = async <
  HandlerContext extends AnyMessageHandlerContext,
>(
  options: {
    processorId: string;
    lock: ProcessorLock<HandlerContext>;
    acquisitionPolicy?: LockAcquisitionPolicy;
    scheduler: Scheduler;
    processingScope: MessageProcessingScope<HandlerContext>;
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
      { scheduler: options.scheduler },
    );
    return true;
  }

  const acquired = await tryAcquire();

  if (!acquired && policy.type !== 'skip') throw failedToAcquire();

  return acquired;
};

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
    checkpoints,
    processorId,
    processorInstanceId: instanceId = getProcessorInstanceId(processorId),
    type = MessageProcessorType.REACTOR,
    version = defaultProcessorVersion,
    partition = defaultProcessorPartition,
    hooks = {},
    lock: lockOptions = {},
    processingScope = defaultProcessingMessageProcessingScope,
    startFrom,
    canHandle,
    stopAfter,
    retry,
    behaviours,
    clock = systemClock,
    scheduler = Scheduler.system,
  } = options;

  const retryOptions = retry ?? DefaultMessageHandlerRetryOptions;
  const retries = retriesOf(retryOptions);

  const checkpointer =
    checkpoints === undefined
      ? undefined
      : withCheckpointBehaviours(
          checkpoints === 'DISABLED'
            ? inMemoryCheckpointer<
                MessageType,
                MessageMetadataType,
                HandlerContext
              >()
            : checkpoints,
          behaviours,
        );

  const collector = processorCollector(processorObservability(options));
  const processorIds = {
    [EmmettAttributes.processor.id]: processorId,
    [EmmettAttributes.processor.instanceId]: instanceId,
    [EmmettAttributes.processor.type]: type,
  };

  const isCustomBatch = 'eachBatch' in options && !!options.eachBatch;

  const checkpointBefore = () =>
    lastCheckpoint !== null
      ? { [EmmettAttributes.processor.checkpoint.before]: lastCheckpoint }
      : {};

  type RetryDecision =
    'retry' | 'closed' | 'not_retryable' | 'attempts_exhausted';

  type BatchAttempt = {
    number: number;
    willRetry: (error: unknown) => boolean;
    decision: (error: unknown) => RetryDecision;
  };

  let currentAttempt: BatchAttempt | undefined;

  const batchAttempt = (
    number: number,
    retryOptions: AsyncRetryOptions,
  ): BatchAttempt => {
    let decided: RetryDecision | undefined;

    const decision = (error: unknown): RetryDecision =>
      (decided ??= isClosed
        ? 'closed'
        : !(retryOptions.shouldRetryError?.(error) ?? true)
          ? 'not_retryable'
          : number > retriesOf(retryOptions)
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
  ): LogEvent => {
    const retryAttempt = currentAttempt?.willRetry(err)
      ? currentAttempt.number
      : undefined;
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
    );
  };

  const messageHandlingFailed = (
    message: RecordedMessage<MessageType, MessageMetadataType>,
    err: unknown,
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
    );
  };

  const eachBatch: BatchRecordedMessageHandlerWithContext<
    MessageType,
    MessageMetadataType,
    HandlerContext
  > = isCustomBatch
    ? options.eachBatch
    : async (
        messages: RecordedMessage<MessageType, MessageMetadataType>[],
        context: HandlerContext,
      ): Promise<BatchMessageHandlerResult> => {
        let result: BatchMessageHandlerResult = undefined;
        for (let i = 0; i < messages.length; i++) {
          const message = messages[i]!;
          const messageProcessingResult = await collector
            .startMessageScope(
              {
                processorId,
                type,
                checkpoint: lastCheckpoint,
                messageSource: context.messageSource,
              },
              message,
              context.observabilityScope,
              async (messageScope) => {
                if (currentAttempt)
                  messageScope.setAttributes(
                    {
                      [EmmettAttributes.processor.retry.attempt]:
                        currentAttempt.number,
                    },
                    { target: 'currentSpan' },
                  );
                try {
                  return await options.eachMessage(
                    message,
                    withScopedMessageStore(
                      { ...context, observabilityScope: messageScope },
                      messageScope,
                    ),
                  );
                } catch (err) {
                  messageScope.log(messageHandlingFailed(message, err));
                  throw err;
                }
              },
            )
            .catch((err): SingleMessageHandlerResult => ({
              type: 'STOP',
              error: err as EmmettError,
              reason: 'Error during message processing',
            }));

          if (
            messageProcessingResult &&
            messageProcessingResult.type === 'STOP'
          ) {
            result = {
              ...messageProcessingResult,
              lastSuccessfulMessage: messageProcessingResult.error
                ? messages[i - 1]
                : message,
            };
            break;
          }

          if (stopAfter && stopAfter(message)) {
            result = {
              type: 'STOP',
              reason: 'Stop condition reached',
              lastSuccessfulMessage: message,
            };
            break;
          }

          if (
            messageProcessingResult &&
            messageProcessingResult.type === 'SKIP'
          ) {
            result = {
              ...messageProcessingResult,
              lastSuccessfulMessage: message,
            };
            continue;
          }
        }
        return result;
      };

  let isInitiated = false;
  let isActive = false;
  let isClosed = false;
  let isLockAcquired = false;
  let lockRenewTimer: ScheduledTask | null = null;
  let lockRenewContext: PartialHandlerContext<HandlerContext> = {};

  const clearLockRenewTimer = () => {
    if (lockRenewTimer !== null) {
      lockRenewTimer.cancel();
      lockRenewTimer = null;
    }
  };

  const lockRenewIntervalMs = (): number =>
    lockOptions.lock?.renewIntervalInMs ??
    DefaultProcessorLockRenewIntervalInMs;

  const renewRetryEventName: TelemetryName = `${EmmettSpans.processor.lock.renew.operation}.retry`;
  const renewExceptionEventName: TelemetryName = `${EmmettSpans.processor.lock.renew.operation}.exception`;

  const scheduleLockRenew = () => {
    clearLockRenewTimer();
    if (!isActive || isClosed || !isLockAcquired || !lockOptions.lock?.renew)
      return;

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

  const lockOwner: ProcessorLockOwner = {
    processorId,
    processorInstanceId: instanceId,
  };

  const stopHoldingLock = () => {
    isActive = false;
    isLockAcquired = false;
    lastCheckpoint = null;
    clearLockRenewTimer();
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

  const runLockRenew = async (): Promise<void> => {
    const lock = lockOptions.lock;
    if (!isActive || isClosed || !isLockAcquired || !lock?.renew) return;

    const renewRetry =
      lockOptions.renewRetry ?? DefaultProcessorLockRenewRetryOptions;
    const shouldRetry = renewRetry.shouldRetryError ?? isTransientError;

    try {
      await collector.lifecycleScope(
        EmmettSpans.processor.lock.renew,
        { processorId, instanceId, type },
        async (renewScope) => {
          let renewed: boolean;
          try {
            renewed = await asyncRetry(
              async () => {
                if (!isActive || isClosed || !isLockAcquired) return false;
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
                  isActive && !isClosed && isLockAcquired && shouldRetry(error),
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

          if (!isActive || isClosed || !isLockAcquired) return;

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

      if (!isActive || isClosed || !isLockAcquired) return;

      scheduleLockRenew();
    } catch (err) {
      if (!isActive || isClosed || !isLockAcquired) return;

      if (!shouldRetry(err)) {
        stopHoldingLock();
        return;
      }

      scheduleLockRenew();
    }
  };

  let lastCheckpoint: ProcessorCheckpoint | null = null;
  let lastStoredCheckpoint: ProcessorCheckpoint | null = null;
  let lastHandledCheckpoint: ProcessorCheckpoint | null = null;
  let lastHandledTimestamp: Date | undefined = undefined;
  let closeSignal: (() => void) | null = null;
  let closing: Promise<void> | undefined;

  const checkpointWaiters = new Set<{
    target: ProcessorCheckpoint;
    resolve: () => void;
    reject: (error: EmmettError) => void;
  }>();

  const hasProcessed = (target: ProcessorCheckpoint): boolean =>
    lastCheckpoint !== null &&
    ProcessorCheckpoint.compare(lastCheckpoint, target) >= 0;

  const notifyCheckpointWaiters = () => {
    for (const waiter of checkpointWaiters) {
      if (hasProcessed(waiter.target)) {
        checkpointWaiters.delete(waiter);
        waiter.resolve();
      }
    }
  };

  const closedBeforeCheckpointError = (checkpoint: ProcessorCheckpoint) =>
    new EmmettError(
      `Processor ${processorId} with instance id ${instanceId} was closed before reaching checkpoint ${checkpoint} (last processed checkpoint: ${lastCheckpoint ?? 'none'})`,
    );

  const rejectCheckpointWaiters = () => {
    for (const waiter of checkpointWaiters) {
      checkpointWaiters.delete(waiter);
      waiter.reject(closedBeforeCheckpointError(waiter.target));
    }
  };

  const whenProcessed = (
    checkpoint: ProcessorCheckpoint,
    options?: WaitOptions,
  ): Promise<void> => {
    if (hasProcessed(checkpoint)) return Promise.resolve();

    if (isClosed)
      return Promise.reject(closedBeforeCheckpointError(checkpoint));

    const awaiter = asyncAwaiter<void>();
    const waiter = {
      target: checkpoint,
      resolve: awaiter.resolve,
      reject: awaiter.reject,
    };
    checkpointWaiters.add(waiter);

    return scheduler.waitFor(
      raceWithTimeout(
        awaiter.wait,
        options?.timeout,
        () =>
          `Processor ${processorId} with instance id ${instanceId} did not process checkpoint ${checkpoint} within ${options!.timeout}ms (last processed checkpoint: ${lastCheckpoint ?? 'none'})`,
        scheduler,
      ).finally(() => checkpointWaiters.delete(waiter)),
    );
  };

  const init = async (
    initOptions: WithObservabilityScope<PartialHandlerContext<HandlerContext>>,
  ): Promise<void> => {
    if (isInitiated) return;

    if (hooks.onInit === undefined) {
      isInitiated = true;
      return;
    }

    return await processingScope(async (context) => {
      await hooks.onInit!(context);
      isInitiated = true;
    }, initOptions);
  };

  const close = (
    closeOptions: WithObservabilityScope<PartialHandlerContext<HandlerContext>>,
  ): Promise<void> =>
    (closing ??= collector.lifecycleScope(
      EmmettSpans.processor.close,
      { processorId, instanceId, type },
      async (closeScope) => {
        // TODO: Align when active is set to false
        // if (!isActive) return;

        isActive = false;
        isClosed = true;
        clearLockRenewTimer();

        if (closeSignal) {
          closeSignal();
          closeSignal = null;
        }

        rejectCheckpointWaiters();

        if (isLockAcquired || hooks.onClose) {
          await processingScope(
            async (context) => {
              // released before the close hooks, as those may tear down the
              // connection the lock is held on
              const { lock } = lockOptions;
              if (isLockAcquired && lock) {
                await context.observabilityScope.scope(
                  EmmettSpans.processor.lock.release,
                  (lockScope) =>
                    lock.release({ ...context, observabilityScope: lockScope }),
                );
                isLockAcquired = false;
              }

              if (hooks.onClose) await hooks.onClose(context);
            },
            { ...closeOptions, observabilityScope: closeScope },
          );
        }

        closeScope.log(
          LogEvent.info(`${EmmettSpans.processor.close.operation}.completed`, {
            body: 'Processor stopped',
            attributes: { ...processorIds },
          }),
        );
      },
      closeOptions.observabilityScope,
    ));

  const attemptBatch = async (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    partialContext: PartialHandlerContext<HandlerContext>,
    scope: ObservabilityScope,
  ): Promise<BatchMessageHandlerResult> => {
    let failedBatch:
      RecordedMessage<MessageType, MessageMetadataType>[] | undefined;
    let checkpointStopReason: 'TAKEN_OVER' | 'MISMATCH' | null = null;

    try {
      const result = await processingScope(
        async (context) => {
          const messagesAboveCheckpoint = checkpointer
            ? skippingHandledMessages(messages, lastCheckpoint)
            : messages.filter(
                (message) => !wasMessageHandled(message, lastCheckpoint),
              );

          const upcastedMessages = messagesAboveCheckpoint
            .map((message) =>
              upcastRecordedMessage(
                // TODO: Make it smarter
                message as unknown as RecordedMessage<
                  MessagePayloadType,
                  MessageMetadataType
                >,
                options.messageOptions?.schema?.versioning,
              ),
            )
            .filter(
              (upcasted) => !canHandle || canHandle.includes(upcasted.type),
            );

          const stopMessageIndex =
            isCustomBatch && stopAfter
              ? upcastedMessages.findIndex(stopAfter)
              : -1;

          const unhandledMessages =
            stopMessageIndex !== -1
              ? upcastedMessages.slice(0, stopMessageIndex + 1)
              : upcastedMessages;

          let batchResult: BatchMessageHandlerResult;
          try {
            batchResult = await eachBatch(unhandledMessages, {
              ...withSessionStoreBehaviours(context, behaviours),
              ...(partialContext.messageSource
                ? { messageSource: partialContext.messageSource }
                : {}),
              observabilityScope: scope,
            });
          } catch (err) {
            if (isCustomBatch) failedBatch = unhandledMessages;
            throw err;
          }

          const messageProcessingResult: BatchMessageHandlerResult =
            batchResult?.type === 'STOP'
              ? batchResult
              : stopMessageIndex !== -1
                ? {
                    type: 'STOP',
                    reason: 'Stop condition reached',
                    lastSuccessfulMessage: unhandledMessages[stopMessageIndex],
                  }
                : batchResult;

          const isStop =
            messageProcessingResult && messageProcessingResult.type === 'STOP';

          const checkpointMessage =
            messageProcessingResult?.type === 'STOP'
              ? messageProcessingResult.lastSuccessfulMessage
              : messagesAboveCheckpoint[messagesAboveCheckpoint.length - 1];

          const previousHandledCheckpoint = lastHandledCheckpoint;
          const previousHandledTimestamp = lastHandledTimestamp;

          if (checkpointMessage) {
            lastHandledCheckpoint =
              getCheckpoint(
                checkpointMessage as RecordedMessage<
                  MessageType,
                  MessageMetadataType
                >,
              ) ?? lastHandledCheckpoint;
            lastHandledTimestamp = (
              checkpointMessage as RecordedMessage<
                MessageType,
                MessageMetadataType
              >
            ).metadata.timestamp;
          }

          if (checkpointMessage && checkpointer) {
            const storeCheckpointResult: StoreProcessorCheckpointResult =
              await checkpointer.store(
                {
                  processorId,
                  version,
                  message: checkpointMessage as RecordedMessage<
                    MessageType,
                    MessageMetadataType
                  >,
                  lastCheckpoint: lastStoredCheckpoint,
                  partition,
                  processorInstanceId: lockOptions.lock?.processorInstanceId,
                },
                context,
              );

            if (storeCheckpointResult.success) {
              lastCheckpoint = storeCheckpointResult.newCheckpoint;
              lastStoredCheckpoint = storeCheckpointResult.newCheckpoint;
              if (lockRenewTimer !== null) scheduleLockRenew();
              scope.setAttributes({
                [EmmettAttributes.processor.checkpoint.after]:
                  storeCheckpointResult.newCheckpoint ?? undefined,
              });
            } else if (
              storeCheckpointResult.reason === 'TAKEN_OVER' ||
              storeCheckpointResult.reason === 'MISMATCH'
            ) {
              checkpointStopReason = storeCheckpointResult.reason;
              isActive = false;
              if (storeCheckpointResult.reason === 'TAKEN_OVER') {
                isLockAcquired = false;
              }
              clearLockRenewTimer();
              lastHandledCheckpoint = previousHandledCheckpoint;
              lastHandledTimestamp = previousHandledTimestamp;
              scope.setAttributes({
                [EmmettAttributes.processor.result]: 'stop',
              });
              return {
                type: 'STOP' as const,
                reason: storeCheckpointResult.reason,
                error: new EmmettError(
                  storeCheckpointResult.reason === 'TAKEN_OVER'
                    ? `Processor '${processorId}' lock was taken over by another instance`
                    : `Processor '${processorId}' checkpoint did not match stored checkpoint`,
                ),
              };
            }
          }

          scope.setAttributes({
            [EmmettAttributes.processor.result]:
              messageProcessingResult?.type.toLowerCase() ?? 'ack',
          });

          if (isStop) {
            isActive = false;
            clearLockRenewTimer();
            return messageProcessingResult;
          }

          return undefined;
        },
        { ...partialContext, observabilityScope: scope },
      );

      if (checkpointStopReason !== null) {
        lastCheckpoint = null;
        lastStoredCheckpoint = null;
        if (checkpointStopReason === 'TAKEN_OVER')
          await runLockHook(
            scope,
            EmmettSpans.processor.hooks.onLockTakenOver,
            hooks.onLockTakenOver,
          );
        return { type: 'STOP', reason: checkpointStopReason };
      }

      if (MessageProcessor.result.isError(result)) lastCheckpoint = null;

      notifyCheckpointWaiters();

      return result;
    } catch (err) {
      scope.log(
        failedBatch
          ? batchHandlingFailed(failedBatch, err)
          : failureLog(
              EmmettSpans.processor.handle.operation,
              'processing failed',
              err,
              {
                ...processorIds,
                ...checkpointBefore(),
              },
            ),
      );
      throw err;
    }
  };

  const reloadCheckpoint = (
    partialContext: PartialHandlerContext<HandlerContext>,
    scope: ObservabilityScope,
  ) =>
    processingScope(
      async (context) => {
        if (!checkpointer) return;

        const { lastCheckpoint: stored } = await scope.scope(
          EmmettSpans.processor.checkpoint.read,
          (readScope) =>
            checkpointer.read(
              { processorId, partition, version },
              { ...partialContext, ...context, observabilityScope: readScope },
            ),
        );
        lastCheckpoint = stored;
        lastStoredCheckpoint = stored;
      },
      { ...partialContext, observabilityScope: scope },
    );

  const stoppedBy = (error: unknown): BatchMessageHandlerResult => ({
    type: 'STOP',
    error: error as EmmettError,
    reason: 'Error during message processing',
  });

  const attemptBatchWithRetries = async (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    partialContext: PartialHandlerContext<HandlerContext>,
    scope: ObservabilityScope,
  ): Promise<BatchMessageHandlerResult> => {
    let attemptNumber = 0;
    let lastAttempt: Promise<BatchMessageHandlerResult> =
      Promise.resolve(undefined);

    await asyncRetry(
      async () => {
        if (isClosed) return;

        isActive = true;
        currentAttempt = batchAttempt(++attemptNumber, retryOptions);
        lastAttempt = attemptBatch(messages, partialContext, scope);

        const result = await lastAttempt.catch(stoppedBy);
        if (!MessageProcessor.result.isError(result)) return;

        const decision = currentAttempt.decision(result.error);

        if (decision === 'retry') await reloadCheckpoint(partialContext, scope);
        else
          scope.setAttributes(
            {
              [EmmettAttributes.processor.retry.attempt]: currentAttempt.number,
              [EmmettAttributes.processor.retry.decision]: decision,
            },
            { target: 'currentSpan' },
          );
        throw result.error;
      },
      {
        ...retryOptions,
        retries,
        shouldRetryError: (error) => currentAttempt?.willRetry(error) ?? false,
      },
      { clock, scheduler },
    )
      .catch(() => undefined)
      .finally(() => {
        currentAttempt = undefined;
      });

    return lastAttempt;
  };

  const handleBatch = (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    partialContext: PartialHandlerContext<HandlerContext>,
  ): Promise<BatchMessageHandlerResult> =>
    collector
      .startScope(
        {
          processorId,
          type,
          checkpoint: lastCheckpoint,
          messageSource: partialContext.messageSource,
        },
        messages,
        (scope) =>
          retries > 0
            ? attemptBatchWithRetries(messages, partialContext, scope)
            : attemptBatch(messages, partialContext, scope),
      )
      .catch((err): BatchMessageHandlerResult => {
        isActive = false;
        clearLockRenewTimer();
        return stoppedBy(err);
      });

  return asyncDisposable({
    // TODO: Consider whether not make it optional or add URN prefix
    id: processorId,
    instanceId,
    type,
    canHandle,
    init: async (partialOptions) => {
      partialOptions ??= {};
      const options: WithObservabilityScope<
        PartialHandlerContext<HandlerContext>
      > = {
        ...partialOptions,
        // TODO: Consider adding explicit init scope
        observabilityScope:
          ('observabilityScope' in partialOptions
            ? (partialOptions.observabilityScope ?? noopScope)
            : noopScope) ?? noopScope,
      };

      await init(options);
    },
    start: async (
      partialOptions?: PartialHandlerContext<HandlerContext>,
    ): Promise<CurrentMessageProcessorPosition | undefined> => {
      partialOptions ??= {};

      const callerOptions: WithObservabilityScope<
        PartialHandlerContext<HandlerContext>
      > = {
        ...partialOptions,
        observabilityScope: partialOptions.observabilityScope ?? noopScope,
      };

      return collector.lifecycleScope(
        EmmettSpans.processor.start,
        { processorId, instanceId, type },
        async (startScope) => {
          const startOptions: WithObservabilityScope<
            PartialHandlerContext<HandlerContext>
          > = { ...partialOptions, observabilityScope: startScope };
          const startResult = EmmettAttributes.processor.start.result;

          if (isActive) {
            startScope.setAttributes(
              { ...processorIds, [startResult]: 'already_active' },
              { target: 'currentSpan' },
            );
            return;
          }

          await init(startOptions);

          isActive = true;
          isClosed = false;
          closing = undefined;

          if (closeSignal) closeSignal();
          closeSignal = onShutdown(() => close(callerOptions));

          const started = (
            startFrom: 'BEGINNING' | 'END' | 'checkpoint' | 'explicit',
            checkpoint: ProcessorCheckpoint | null,
          ) => {
            const attributes = {
              ...processorIds,
              [EmmettAttributes.processor.start.from]: startFrom,
              ...(checkpoint !== null
                ? { [EmmettAttributes.processor.checkpoint.last]: checkpoint }
                : {}),
            };
            startScope.setAttributes(
              { ...attributes, [startResult]: 'started' },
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

          const { observabilityScope: _ignored, ...renewContext } =
            partialOptions;
          lockRenewContext =
            renewContext as PartialHandlerContext<HandlerContext>;

          if (
            lastCheckpoint !== null &&
            (!lockOptions.lock || isLockAcquired)
          ) {
            if (isLockAcquired) scheduleLockRenew();
            started('checkpoint', lastCheckpoint);
            return {
              lastCheckpoint,
            };
          }

          const { lock } = lockOptions;
          if (lock) {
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
                  },
                  { ...startOptions, observabilityScope: lockScope },
                ),
            );
          }

          const startPosition = await processingScope(async (context) => {
            const { onStart } = hooks;
            if (onStart) {
              await context.observabilityScope.scope(
                EmmettSpans.processor.hooks.onStart,
                (hookScope) =>
                  onStart({ ...context, observabilityScope: hookScope }),
              );
            }

            if (checkpointer) {
              lastStoredCheckpoint = await context.observabilityScope.scope(
                EmmettSpans.processor.checkpoint.read,
                async (readScope) => {
                  const { lastCheckpoint } = await checkpointer.read(
                    {
                      processorId: processorId,
                      partition,
                      version,
                    },
                    {
                      ...startOptions,
                      ...context,
                      observabilityScope: readScope,
                    },
                  );
                  if (lastCheckpoint !== null)
                    readScope.setAttributes(
                      {
                        [EmmettAttributes.processor.checkpoint.last]:
                          lastCheckpoint,
                      },
                      { target: 'currentSpan' },
                    );
                  return lastCheckpoint;
                },
              );
            }

            lastCheckpoint = lastStoredCheckpoint;
            lastHandledCheckpoint = lastStoredCheckpoint;
            lastHandledTimestamp = undefined;

            if (lastCheckpoint !== null) {
              started('checkpoint', lastCheckpoint);
              return { lastCheckpoint };
            }

            if (startFrom !== undefined && typeof startFrom !== 'string') {
              lastCheckpoint = startFrom.lastCheckpoint;
              lastHandledCheckpoint = startFrom.lastCheckpoint;
              started('explicit', startFrom.lastCheckpoint);
              return startFrom;
            }

            if (startFrom === 'BEGINNING' || startFrom === 'END') {
              started(startFrom, null);
              return startFrom;
            }

            started('BEGINNING', null);
            return 'BEGINNING';
          }, startOptions);

          if (isLockAcquired) scheduleLockRenew();
          return startPosition;
        },
        callerOptions.observabilityScope,
      );
    },
    close: async (partialOptions?) => {
      partialOptions ??= {};
      await close({
        ...partialOptions,
        observabilityScope: partialOptions.observabilityScope ?? noopScope,
      });
    },
    get isActive() {
      return isActive;
    },
    get lastHandledCheckpoint() {
      return lastHandledCheckpoint;
    },
    lastHandledMessageAge: () =>
      lastHandledTimestamp !== undefined
        ? (clock.now() - lastHandledTimestamp.getTime()) / 1000
        : undefined,
    whenProcessed,
    handle: async (
      messages: RecordedMessage<MessageType, MessageMetadataType>[],
      partialContext: PartialHandlerContext<HandlerContext>,
    ): Promise<BatchMessageHandlerResult> => {
      if (!isActive) return Promise.resolve();

      return handleBatch(messages, partialContext);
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
