import type { ConsumerHooks, ConsumerStatus } from '../consumers/consumers';
import type { MessageConsumerResilienceOptions } from '../consumers/consumerReadRetry';
import type { ConsumerObservabilityConfig } from '../consumers/observability';
import type { EventStore } from '../eventStore/eventStore';
import type {
  EmmettObservabilityConfig,
  OperationObservabilityOptions,
} from '../observability';
import type {
  BaseMessageProcessorOptions,
  MessageProcessor,
  ProcessorCheckpoint,
  WaitOptions,
} from '../processors';
import type { ProjectionDefinition } from '../projections';
import type { AsyncRetryOptions } from '../resiliency';
import type {
  AnyCommand,
  AnyEvent,
  AnyMessage,
  BatchMessageHandlerResult,
  ClaimedQueueMessage,
  DefaultRecord,
  Event,
  Message,
  MessageHandlerContext,
  QueueBatchMessageHandlerResult,
  QueueMessageMetadata,
  RecordedQueueMessage,
  SingleMessageHandlerResult,
} from '../typing';
import type { Clock } from '../utils/clock';
import type { Scheduler } from '../utils/scheduler';
import type {
  WorkflowProcessorContext,
  WorkflowProcessorOptions,
} from '../workflows/workflowProcessor';

/**
 * Delivery mode of a named queue: `'queue'` deletes acknowledged rows under
 * short leases; `'stream'` keeps rows for independent checkpointed consumers.
 */
export type QueueType = 'queue' | 'stream';

/**
 * Delivery ordering for competing-consumer (`type: 'queue'`) queues.
 * `'standard'` claims disjoint batches in parallel; `'fifo'` delivers only the
 * oldest remaining row per `stream_id` while different streams run in parallel.
 */
export type QueueOrdering = 'standard' | 'fifo';

/**
 * PostgreSQL claim locking strategy for `type: 'queue'` queues.
 */
export type PostgreSQLQueueClaimMode = 'competing' | 'exclusive' | 'none';

/**
 * Point-in-time depth and lag statistics for a `type: 'queue'` queue.
 */
export type QueueStats = {
  pendingCount: number;
  inFlightCount: number;
  lagDurationInSeconds: number;
};

/**
 * Exponential backoff options used when a `type: 'queue'` consumer nacks a
 * failed message.
 */
export type NackBackoffOptions = {
  /** Base delay in milliseconds on the first failure. Defaults to `1_000`. */
  initialDelayInMs?: number;
  /** Multiplier applied per subsequent attempt. Defaults to `2`. */
  factor?: number;
  /** Upper bound for the delay in milliseconds. Defaults to `60_000`. */
  maxDelayInMs?: number;
  /** When `true` (default), multiplies the computed delay by a uniform factor in `[0.5, 1.0]`. */
  randomize?: boolean;
};

/**
 * Options for {@link MessageQueue.enqueue}. `delayInMs` and `deliverAt` are
 * mutually exclusive and are forbidden when `type` is `'stream'`.
 */
export type EnqueueQueueMessagesOptions<Transaction = unknown> =
  | {
      type?: 'queue';
      /** Stream key used for FIFO ordering; defaults to `message.metadata.streamName`, then `queueName`. */
      streamId?: string;
      /** Relative delay in milliseconds before the message becomes visible. */
      delayInMs?: number;
      deliverAt?: never;
      transaction?: Transaction;
      observability?: OperationObservabilityOptions;
    }
  | {
      type?: 'queue';
      /** Stream key used for FIFO ordering; defaults to `message.metadata.streamName`, then `queueName`. */
      streamId?: string;
      delayInMs?: never;
      /** Absolute timestamp at which the message becomes visible. */
      deliverAt?: Date;
      transaction?: Transaction;
      observability?: OperationObservabilityOptions;
    }
  | {
      type: 'stream';
      /** Stream key recorded alongside the message; defaults to `message.metadata.streamName`, then `queueName`. */
      streamId?: string;
      delayInMs?: never;
      deliverAt?: never;
      transaction?: Transaction;
      observability?: OperationObservabilityOptions;
    };

/**
 * Options for {@link MessageQueue.move}. `positions` and `limit` are mutually
 * exclusive; when both are omitted, `limit` defaults to `100`.
 */
export type MoveQueueMessagesOptions<Transaction = unknown> =
  | {
      positions: string[];
      limit?: never;
      transaction?: Transaction;
      observability?: OperationObservabilityOptions;
    }
  | {
      positions?: never;
      limit?: number;
      transaction?: Transaction;
      observability?: OperationObservabilityOptions;
    };

/**
 * Observability configuration accepted by {@link MessageQueue} factories.
 */
export type QueueObservabilityConfig = Pick<
  EmmettObservabilityConfig,
  | 'tracer'
  | 'meter'
  | 'logger'
  | 'contextGenerator'
  | 'attributeTarget'
  | 'includeMessagePayloads'
  | 'messageAttributes'
  | 'spanPerAppendedMessage'
>;

/**
 * Options for {@link MessageQueue.claim}.
 */
export type ClaimQueueMessagesOptions<Transaction = unknown> = {
  /** Maximum number of messages to claim in one call. Defaults to `100`. */
  batchSize?: number;
  /** Lease visibility duration in milliseconds. Defaults to `30_000`. */
  leaseTimeoutInMs?: number;
  /** Ordering mode for the claim. Defaults to `'standard'`. */
  ordering?: QueueOrdering;
  /** Identifier of the claiming consumer, recorded on telemetry spans. */
  consumerId?: string;
  transaction?: Transaction;
  observability?: OperationObservabilityOptions;
};

/**
 * Durable message queue supporting competing-consumer enqueue, lease-fenced
 * claim/ack/nack/renew, inspection, deletion, movement, and depth statistics.
 */
export type MessageQueue<Transaction = unknown> = {
  /**
   * Enqueues one or more commands or events into `queueName`.
   *
   * @param queueName Logical name of the destination queue.
   * @param messages Messages to enqueue. Empty arrays return `{ positions: [] }`.
   * @param options Optional stream key, delay/schedule, mode, or transaction.
   * @returns Assigned padded queue positions in input order.
   */
  enqueue: (
    queueName: string,
    messages: AnyMessage[],
    options?: EnqueueQueueMessagesOptions<Transaction>,
  ) => Promise<{ positions: string[] }>;
  /**
   * Claims up to `batchSize` ready messages from `queueName` under a new lease
   * token.
   *
   * @param queueName Logical name of the queue to claim from.
   * @param options Optional batch size, lease timeout, ordering, consumer id, or transaction.
   * @returns Claimed messages paired with their fencing lease tokens.
   */
  claim: (
    queueName: string,
    options?: ClaimQueueMessagesOptions<Transaction>,
  ) => Promise<ClaimedQueueMessage[]>;
  /**
   * Acknowledges and deletes leased messages matching both `position` and
   * `leaseToken`.
   *
   * @param queueName Logical name of the queue.
   * @param items Claimed positions and fencing lease tokens to acknowledge.
   * @param options Optional consumer id or transaction.
   * @returns Actual number of deleted rows.
   */
  ack: (
    queueName: string,
    items: Array<{ position: string; leaseToken: string }>,
    options?: {
      consumerId?: string;
      transaction?: Transaction;
      observability?: OperationObservabilityOptions;
    },
  ) => Promise<number>;
  /**
   * Releases leases for messages matching both `position` and `leaseToken`,
   * making them visible again after `delayInMs` (default `0`).
   *
   * @param queueName Logical name of the queue.
   * @param items Claimed positions, fencing lease tokens, and optional delays.
   * @param options Optional consumer id or transaction.
   * @returns Actual number of updated rows.
   */
  nack: (
    queueName: string,
    items: Array<{ position: string; leaseToken: string; delayInMs?: number }>,
    options?: {
      consumerId?: string;
      transaction?: Transaction;
      observability?: OperationObservabilityOptions;
    },
  ) => Promise<number>;
  /**
   * Extends leases for messages matching both `position` and `leaseToken`.
   *
   * @param queueName Logical name of the queue.
   * @param items Claimed positions, fencing lease tokens, and optional `leaseTimeoutInMs` (default `30_000`).
   * @param options Optional transaction.
   * @returns Actual number of renewed rows.
   */
  renewLease: (
    queueName: string,
    items: Array<{
      position: string;
      leaseToken: string;
      leaseTimeoutInMs?: number;
    }>,
    options?: {
      transaction?: Transaction;
      observability?: OperationObservabilityOptions;
    },
  ) => Promise<number>;
  /**
   * Reads messages in ascending position order without claiming or modifying
   * leases.
   *
   * @param queueName Logical name of the queue.
   * @param options Optional cursor (`afterPosition`), `limit` (default `100`), or transaction.
   * @returns Recorded queue messages.
   */
  peek: (
    queueName: string,
    options?: {
      afterPosition?: string;
      limit?: number;
      transaction?: Transaction;
      observability?: OperationObservabilityOptions;
    },
  ) => Promise<RecordedQueueMessage[]>;
  /**
   * Deletes messages at the given queue positions regardless of lease state.
   *
   * @param queueName Logical name of the queue.
   * @param positions Padded queue positions to remove.
   * @param options Optional transaction.
   * @returns Number of deleted rows.
   */
  delete: (
    queueName: string,
    positions: string[],
    options?: {
      transaction?: Transaction;
      observability?: OperationObservabilityOptions;
    },
  ) => Promise<number>;
  /**
   * Atomically moves non-leased messages from `fromQueue` into `toQueue`,
   * resetting delivery counts and leases. Returns `{ movedCount: 0, positions: [] }`
   * when `fromQueue === toQueue`.
   *
   * @param fromQueue Source queue name.
   * @param toQueue Destination queue name.
   * @param options Optional explicit `positions` or `limit` (default `100`), or transaction.
   * @returns Count and newly assigned positions in `toQueue`.
   */
  move: (
    fromQueue: string,
    toQueue: string,
    options?: MoveQueueMessagesOptions<Transaction>,
  ) => Promise<{ movedCount: number; positions: string[] }>;
  /**
   * Returns current ready depth, in-flight count, and oldest ready message age
   * in seconds for `queueName`.
   *
   * @param queueName Logical name of the queue.
   * @returns Current queue statistics.
   */
  getStats: (queueName: string) => Promise<QueueStats>;
  /**
   * Releases resources owned by the queue (such as a pool it created). Never
   * closes resources passed in by the caller.
   */
  close: () => Promise<void>;
};

/**
 * Handler context delivered to processors registered on a {@link QueueConsumer}.
 * Exposes `context.session.queue`, optional `context.session.messageStore`, and
 * `context.signal`, and never exposes lease tokens or lease controls.
 */
export type QueueConsumerHandlerContext<
  Queue extends MessageQueue = MessageQueue,
> = MessageHandlerContext<
  Record<never, never>,
  {
    queue: Queue;
    messageStore?: EventStore;
  }
>;

/**
 * Batch handler return type for a {@link QueueConsumer}: allows `PARTIAL`
 * failures only on `type: 'queue'`, forbidding them at compile time on
 * `type: 'stream'`.
 */
export type QueueBatchResultFor<Type extends QueueType> = Type extends 'queue'
  ? QueueBatchMessageHandlerResult
  : BatchMessageHandlerResult;

/**
 * Handler options for a reactor registered on a {@link QueueConsumer}.
 */
export type QueueReactorHandlerOptions<
  MessageType extends AnyMessage = AnyMessage,
  Type extends QueueType = 'queue',
  HandlerContext extends DefaultRecord = QueueConsumerHandlerContext,
> =
  | {
      eachMessage: (
        message: RecordedQueueMessage<MessageType>,
        context: HandlerContext,
      ) => Promise<SingleMessageHandlerResult> | SingleMessageHandlerResult;
      eachBatch?: never;
    }
  | {
      eachMessage?: never;
      eachBatch: (
        messages: RecordedQueueMessage<MessageType>[],
        context: HandlerContext,
      ) => Promise<QueueBatchResultFor<Type>> | QueueBatchResultFor<Type>;
    };

/**
 * Options for registering a reactor on a {@link QueueConsumer}.
 */
export type QueueReactorOptions<
  MessageType extends AnyMessage = AnyMessage,
  Queue extends MessageQueue = MessageQueue,
  Type extends QueueType = 'queue',
  HandlerContext extends QueueConsumerHandlerContext<Queue> =
    QueueConsumerHandlerContext<Queue>,
  MessagePayloadType extends AnyMessage = MessageType,
> = Omit<
  BaseMessageProcessorOptions<
    MessageType,
    QueueMessageMetadata,
    HandlerContext
  >,
  'type'
> &
  QueueReactorHandlerOptions<MessageType, Type, HandlerContext> & {
    messageOptions?: {
      schema?: {
        versioning?: { upcast?: (event: MessagePayloadType) => MessageType };
      };
    };
  };

/**
 * Options for registering a projector on a {@link QueueConsumer}.
 */
export type QueueProjectorOptions<
  EventType extends AnyEvent = AnyEvent,
  Queue extends MessageQueue = MessageQueue,
  Type extends QueueType = 'queue',
  HandlerContext extends QueueConsumerHandlerContext<Queue> =
    QueueConsumerHandlerContext<Queue>,
  EventPayloadType extends Event = EventType,
> = Omit<
  BaseMessageProcessorOptions<EventType, QueueMessageMetadata, HandlerContext>,
  'type' | 'processorId'
> & {
  processorId?: string;
  truncateOnStart?: boolean;
  projection: Omit<
    ProjectionDefinition<
      EventType,
      QueueMessageMetadata,
      HandlerContext,
      EventPayloadType
    >,
    'handle'
  > & {
    handle: (
      events: RecordedQueueMessage<EventType>[],
      context: HandlerContext,
    ) => Promise<QueueBatchResultFor<Type>> | QueueBatchResultFor<Type>;
  };
};

/**
 * Options for registering a workflow processor on a {@link QueueConsumer}.
 */
export type QueueWorkflowProcessorOptions<
  Input extends AnyEvent | AnyCommand,
  State,
  Output extends AnyEvent | AnyCommand,
  Queue extends MessageQueue = MessageQueue,
  HandlerContext extends QueueConsumerHandlerContext<Queue> &
    WorkflowProcessorContext = QueueConsumerHandlerContext<Queue> &
    WorkflowProcessorContext,
  StoredMessage extends AnyEvent | AnyCommand = Output,
  HandledOutput extends Output = Output,
> = WorkflowProcessorOptions<
  Input,
  State,
  Output,
  QueueMessageMetadata,
  HandlerContext,
  StoredMessage,
  HandledOutput
>;

/**
 * Configuration options for creating a {@link QueueConsumer}.
 */
export type QueueConsumerOptions<
  Queue extends MessageQueue = MessageQueue,
  Type extends QueueType = 'queue',
> = {
  /** Queue instance to consume from. The consumer never closes it. */
  queue: Queue;
  /** Name of the queue to consume. */
  queueName: string;
  /** Queue delivery mode. Defaults to `'queue'`. */
  type?: Type;
  /** Claim ordering for `type: 'queue'`. Defaults to `'standard'`. */
  ordering?: QueueOrdering;
  /** Stops the run automatically once a claim returns no messages. */
  stopWhen?: { noMessagesLeft?: boolean };
  /** External abort signal; aborting it acts the same as calling `stop()`. */
  signal?: AbortSignal;
  /** Maximum messages claimed per batch. Defaults to `100`. */
  batchSize?: number;
  /** Lease visibility timeout in milliseconds. Defaults to `30_000`. */
  leaseTimeoutInMs?: number;
  /** Automatically renews batch leases while handlers run. Defaults to `false`. */
  autoRenewLease?: boolean;
  /** Maximum total lease duration in milliseconds when `autoRenewLease` is `true`. */
  maxLeaseDurationInMs?: number;
  /** Exponential backoff configuration used when nacking failed messages. */
  nackBackoff?: NackBackoffOptions;
  /** Initial empty-queue polling interval in milliseconds. Defaults to `50` (2x backoff up to `250`). */
  pullingFrequencyInMs?: number;
  /** Optional Event Store exposed on `context.session.messageStore` and required by `workflowProcessor`. */
  messageStore?: EventStore;
  /** Default retry options applied to registered processors. */
  processorDefaults?: {
    retry?: AsyncRetryOptions;
  };
  /** Retry policy for transient claim and settle failures. */
  resilience?: MessageConsumerResilienceOptions;
  /** Retry policy for transient background lease renewal failures. */
  renewRetry?: AsyncRetryOptions;
  /** Optional stable consumer identifier recorded on telemetry spans. */
  consumerId?: string;
  /** Optional injectable clock for deterministic tests. */
  clock?: Clock;
  /** Optional injectable scheduler for deterministic tests. */
  scheduler?: Scheduler;
  /** Consumer lifecycle hooks (`onInit`, `onStop`, `onClose`). */
  hooks?: ConsumerHooks;
  /** Consumer observability configuration. */
  observability?: ConsumerObservabilityConfig;
};

/**
 * Consumer bound to one named queue on a {@link MessageQueue}, sharing
 * Emmett's core consumer lifecycle (`status`, `isRunning`, `init`, `start`,
 * `stop`, `close`, `whenStarted`, `whenProcessed`, `whenCaughtUp`).
 */
export type QueueConsumer<
  Type extends QueueType = 'queue',
  Queue extends MessageQueue = MessageQueue,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ConsumerMessageType extends Message = any,
  HandlerContext extends QueueConsumerHandlerContext<Queue> =
    QueueConsumerHandlerContext<Queue>,
> = Readonly<{
  consumerId: string;
  status: ConsumerStatus;
  isRunning: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  processors: ReadonlyArray<MessageProcessor<ConsumerMessageType, any, any>>;
  reactor: <MessageType extends ConsumerMessageType = ConsumerMessageType>(
    options: QueueReactorOptions<MessageType, Queue, Type, HandlerContext>,
  ) => MessageProcessor<MessageType, QueueMessageMetadata, HandlerContext>;
  projector: <
    EventType extends ConsumerMessageType & AnyEvent = ConsumerMessageType &
      AnyEvent,
  >(
    options: QueueProjectorOptions<EventType, Queue, Type, HandlerContext>,
  ) => MessageProcessor<EventType, QueueMessageMetadata, HandlerContext>;
  workflowProcessor: <
    Input extends ConsumerMessageType,
    State,
    Output extends ConsumerMessageType,
    StoredMessage extends AnyEvent | AnyCommand = Output,
    HandledOutput extends Output = Output,
  >(
    options: QueueWorkflowProcessorOptions<
      Input,
      State,
      Output,
      Queue,
      HandlerContext & WorkflowProcessorContext,
      StoredMessage,
      HandledOutput
    >,
  ) => MessageProcessor<
    Input,
    QueueMessageMetadata,
    HandlerContext & WorkflowProcessorContext
  >;
  init: () => Promise<void>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  close: () => Promise<void>;
  whenStarted: () => Promise<void>;
  whenProcessed: (
    position: ProcessorCheckpoint,
    options?: WaitOptions,
  ) => Promise<void>;
  whenCaughtUp: (options?: WaitOptions) => Promise<void>;
}> &
  AsyncDisposable;
