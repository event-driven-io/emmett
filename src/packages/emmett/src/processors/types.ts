import { v7 as uuid } from 'uuid';
import { EmmettError } from '../errors';
import type { EventStoreBehaviour } from '../eventStore/eventStoreBehaviour';
import type {
  EmmettObservabilityConfig,
  WithObservabilityScope,
} from '../observability';
import type { ProjectionDefinition } from '../projections';
import type { AsyncRetryOptions } from '../resiliency';
import type { JSONSerializationOptions } from '../serialization';
import {
  defaultTag,
  type AnyEvent,
  type AnyMessage,
  type AnyMessageHandlerContext,
  type AnyReadEventMetadata,
  type BatchRecordedMessageHandlerWithContext,
  type CanHandle,
  type Event,
  type Message,
  type PartialHandlerContext,
  type RecordedMessage,
  type SingleMessageHandlerResult,
  type SingleRecordedMessageHandlerWithContext,
} from '../typing';
import type { Clock } from '../utils/clock';
import type { Scheduler } from '../utils/scheduler';
import { ProcessorCheckpoint, type Checkpointer } from './checkpoints';
import type { ProcessorObservabilityConfig } from './observability';
import type { ProcessorLockOptions, ProcessorLockOwner } from './processorLock';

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

/**
 * Handles the messages a consumer passes to it and stores its checkpoint.
 * Create it with {@link reactor}, {@link projector} or a driver's factory, which
 * fill in the defaults. Stop a run with `stop()` (so it can start again), and
 * dispose it with `close()` or `await using`.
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
  /**
   * Stops the current run: clears lock renewal, aborts any in-progress start,
   * rejects pending `whenProcessed` waits, drops the cached checkpoint, and
   * releases the lock. A stopped processor can be started again.
   */
  stop: (stopOptions?: PartialHandlerContext<HandlerContext>) => Promise<void>;
  /**
   * Stops the processor if running and disposes resources it owns, running
   * `hooks.onClose`. Runs once; calling `start()` after `close()` rejects with
   * an {@link EmmettError}.
   */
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
   * {@link WaitOptions.timeout}.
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
    typeof candidate.stop === 'function' &&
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
    isConflict: (
      result: unknown,
    ): result is { type: 'STOP'; reason: 'TAKEN_OVER' | 'MISMATCH' } =>
      typeof result === 'object' &&
      result !== null &&
      'type' in result &&
      result.type === 'STOP' &&
      'reason' in result &&
      (result.reason === 'TAKEN_OVER' || result.reason === 'MISMATCH'),
    isSuccess: (result: unknown): boolean =>
      !MessageProcessor.result.isError(result) &&
      !MessageProcessor.result.isConflict(result),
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

export const defaultProcessorVersion = 1;

export const defaultProcessorPartition = defaultTag;

export const getProcessorInstanceId = (processorId: string): string =>
  `${processorId}:${uuid()}`;

export const getProjectorId = (options: { projectionName: string }): string =>
  `emt:processor:projector:${options.projectionName}`;

/**
 * Error code set on the {@link EmmettError} thrown when a processor's `start()`
 * is cancelled by `stop()`, `close()`, or an aborted caller signal.
 */
export const ProcessorStartCancelledErrorCode =
  'EMT_ERR_PROCESSOR_START_CANCELLED';

/**
 * Checks whether an error indicates that a processor's `start()` was cancelled.
 *
 * @param error Unknown error value to inspect.
 * @returns `true` when `error` is an {@link EmmettError} with
 * {@link ProcessorStartCancelledErrorCode}.
 */
export const isProcessorStartCancelledError = (
  error: unknown,
): error is EmmettError =>
  error instanceof EmmettError &&
  error.code === ProcessorStartCancelledErrorCode;

/**
 * Builds an {@link EmmettError} representing a cancelled processor start.
 *
 * @param processorId Identifier of the processor whose start was cancelled.
 * @param reason Optional abort reason supplied by the caller.
 * @returns An {@link EmmettError} marked with
 * {@link ProcessorStartCancelledErrorCode}.
 */
export const processorStartCancelledError = (
  processorId: string,
  reason?: unknown,
): EmmettError => {
  if (isProcessorStartCancelledError(reason)) return reason;

  const customMessage =
    reason instanceof Error && reason.name !== 'AbortError'
      ? reason.message
      : typeof reason === 'string' && reason.length > 0
        ? reason
        : undefined;

  return new EmmettError({
    status: EmmettError.Codes.InternalServerError,
    code: ProcessorStartCancelledErrorCode,
    message:
      customMessage ??
      `Processor '${processorId}' was stopped before it started`,
  });
};
