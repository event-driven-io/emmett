import type {
  AnyMessageHandlerContext,
  MessageHandlerContext,
  OnReactorCloseHook,
  MessageProcessor,
  ProcessorHooks,
} from '@event-driven-io/emmett';
import {
  defaultProcessorPartition,
  defaultProcessorVersion,
  type AnyEvent,
  type AnyMessage,
  type AnyCommand,
  type AnyRecordedMessageMetadata,
  type Checkpointer,
  type Event,
  type Message,
  type MessageProcessingScope,
  type PartialHandlerContext,
  type ProjectorOptions,
  type ReactorOptions,
  type SingleMessageHandlerResult,
  type WorkflowProcessorContext,
  type WorkflowProcessorOptions,
  deepEquals,
  EmmettError,
  getProcessorInstanceId,
  getWorkflowId,
  noopScope,
  inMemoryCheckpointer,
  projector,
  reactor,
  workflowProcessor,
} from '@event-driven-io/emmett';
import type { MongoClient } from 'mongodb';
import {
  getMongoDBEventStore,
  type MongoDBEventStore,
  type MongoDBEventStoreConnectionOptions,
} from '../mongoDBEventStore';
import { mongoDBClient } from '../mongoDBClient';
import type { MongoDBEventStoreStorageOptions } from '../storage';
import { mongoDBCheckpointer } from './mongoDBCheckpointer';
import type { MongoDBChangeStreamMessageMetadata } from './mongoDBEventStoreConsumer';

type MongoDBConnectionOptions = {
  connectionOptions?: MongoDBEventStoreConnectionOptions;
  storage?: MongoDBEventStoreStorageOptions;
};

export type MongoDBProcessorHandlerContext = MessageHandlerContext<
  { storage?: MongoDBEventStoreStorageOptions },
  {
    client: MongoClient;
    messageStore: MongoDBEventStore;
    connectionOptions?: MongoDBEventStoreConnectionOptions;
  }
>;

export type MongoDBProcessor<MessageType extends Message = AnyMessage> =
  MessageProcessor<
    MessageType,
    MongoDBChangeStreamMessageMetadata,
    MongoDBProcessorHandlerContext
  >;

export type MongoDBProcessorOptions<MessageType extends Message = Message> =
  ReactorOptions<
    MessageType,
    MongoDBChangeStreamMessageMetadata,
    MongoDBProcessorHandlerContext
  > &
    MongoDBConnectionOptions;

export type MongoDBCheckpointer<MessageType extends AnyMessage = AnyMessage> =
  Checkpointer<
    MessageType,
    MongoDBChangeStreamMessageMetadata,
    MongoDBProcessorHandlerContext
  >;

export type MongoDBProjectorOptions<EventType extends AnyEvent = AnyEvent> =
  ProjectorOptions<
    EventType,
    MongoDBChangeStreamMessageMetadata,
    MongoDBProcessorHandlerContext
  > &
    MongoDBConnectionOptions;

export type MongoDBWorkflowProcessorHandlerContext =
  MongoDBProcessorHandlerContext & WorkflowProcessorContext;

export type MongoDBWorkflowProcessorOptions<
  Input extends AnyEvent | AnyCommand,
  State,
  Output extends AnyEvent | AnyCommand,
  MetaDataType extends AnyRecordedMessageMetadata = AnyRecordedMessageMetadata,
  HandlerContext extends MongoDBWorkflowProcessorHandlerContext =
    MongoDBWorkflowProcessorHandlerContext,
  StoredMessage extends AnyEvent | AnyCommand = Output,
> = WorkflowProcessorOptions<
  Input,
  State,
  Output,
  MetaDataType,
  HandlerContext,
  StoredMessage
> &
  MongoDBConnectionOptions;

const isSameConnection = (
  processorConnection: MongoDBEventStoreConnectionOptions | undefined,
  consumerSession:
    Partial<MongoDBProcessorHandlerContext['session']> | undefined,
): boolean => {
  if (!processorConnection) return true;

  if (processorConnection.client)
    return processorConnection.client === consumerSession?.client;

  const consumerConnection = consumerSession?.connectionOptions;

  return (
    consumerConnection?.connectionString ===
      processorConnection.connectionString &&
    deepEquals(
      consumerConnection.clientOptions,
      processorConnection.clientOptions,
    )
  );
};

const mongoDBProcessorConnection = (options: {
  processorId: string;
  connectionOptions: MongoDBEventStoreConnectionOptions | undefined;
  storage: MongoDBEventStoreStorageOptions | undefined;
}) => {
  const { connectionOptions } = options;
  const processorClient = connectionOptions
    ? mongoDBClient(connectionOptions)
    : undefined;
  let ownMessageStore: MongoDBEventStore | undefined;

  const session = (
    partialContext: PartialHandlerContext<MongoDBProcessorHandlerContext>,
  ): MongoDBProcessorHandlerContext['session'] => {
    const consumerSession = partialContext.session;
    const sameConnection = isSameConnection(connectionOptions, consumerSession);
    const client = sameConnection
      ? consumerSession?.client
      : processorClient?.client;

    if (!client)
      throw new EmmettError(
        `MongoDB processor '${options.processorId}' is missing a client. Pass connectionOptions or register it in a consumer`,
      );

    const sameStorage =
      options.storage === undefined ||
      deepEquals(options.storage, partialContext.storage);

    const messageStore =
      sameConnection && sameStorage && consumerSession?.messageStore
        ? consumerSession.messageStore
        : (ownMessageStore ??= getMongoDBEventStore({
            client,
            storage: options.storage ?? partialContext.storage,
          }));

    return {
      client,
      messageStore,
      connectionOptions: sameConnection
        ? consumerSession?.connectionOptions
        : connectionOptions,
    };
  };

  const onClose = <Context extends AnyMessageHandlerContext>(
    hook: OnReactorCloseHook<Context> | undefined,
  ): OnReactorCloseHook<Context> | undefined =>
    processorClient
      ? async (context) => {
          try {
            if (hook) await hook(context);
          } finally {
            await processorClient.close();
          }
        }
      : hook;

  return { session, onClose };
};

type MongoDBProcessorConnection = ReturnType<typeof mongoDBProcessorConnection>;

const mongoDBProcessingScope = (options: {
  connection: MongoDBProcessorConnection;
  storage: MongoDBEventStoreStorageOptions | undefined;
}): MessageProcessingScope<MongoDBProcessorHandlerContext> => {
  const processingScope: MessageProcessingScope<
    MongoDBProcessorHandlerContext
  > = async <Result = SingleMessageHandlerResult>(
    handler: (
      context: MongoDBProcessorHandlerContext,
    ) => Result | Promise<Result>,
    partialContext: PartialHandlerContext<MongoDBProcessorHandlerContext>,
  ) => {
    return handler({
      ...partialContext,
      session: {
        ...partialContext.session,
        ...options.connection.session(partialContext),
      },
      storage: options.storage ?? partialContext.storage,
      observabilityScope: partialContext?.observabilityScope ?? noopScope,
    });
  };

  return processingScope;
};

const mongoDBWorkflowProcessingScope = (options: {
  connection: MongoDBProcessorConnection;
  storage: MongoDBEventStoreStorageOptions | undefined;
}): MessageProcessingScope<MongoDBWorkflowProcessorHandlerContext> => {
  const processingScope: MessageProcessingScope<
    MongoDBWorkflowProcessorHandlerContext
  > = async <Result = SingleMessageHandlerResult>(
    handler: (
      context: MongoDBWorkflowProcessorHandlerContext,
    ) => Result | Promise<Result>,
    partialContext: PartialHandlerContext<MongoDBWorkflowProcessorHandlerContext>,
  ) => {
    return handler({
      ...partialContext,
      session: {
        ...partialContext.session,
        ...options.connection.session(partialContext),
      },
      storage: options.storage ?? partialContext.storage,
      observabilityScope: partialContext?.observabilityScope ?? noopScope,
    });
  };

  return processingScope;
};

export const mongoDBWorkflowProcessor = <
  Input extends AnyEvent | AnyCommand,
  State,
  Output extends AnyEvent | AnyCommand,
  MetaDataType extends AnyRecordedMessageMetadata = AnyRecordedMessageMetadata,
  HandlerContext extends MongoDBWorkflowProcessorHandlerContext =
    MongoDBWorkflowProcessorHandlerContext,
  StoredMessage extends AnyEvent | AnyCommand = Output,
>(
  options: MongoDBWorkflowProcessorOptions<
    Input,
    State,
    Output,
    MetaDataType,
    HandlerContext,
    StoredMessage
  >,
): MongoDBProcessor<Input | Output> => {
  const {
    processorId = getWorkflowId({
      workflowName: options.workflow.name ?? 'unknown',
    }),
    processorInstanceId = getProcessorInstanceId(processorId),
    version = defaultProcessorVersion,
    partition = defaultProcessorPartition,
  } = options;

  const connection = mongoDBProcessorConnection({
    processorId,
    connectionOptions: options.connectionOptions,
    storage: options.storage,
  });

  const hooks: ProcessorHooks<HandlerContext> = {
    ...(options.hooks ?? {}),
    onClose: connection.onClose(options.hooks?.onClose),
    onLockRenewed: options.hooks?.onLockRenewed,
    onLockTakenOver: options.hooks?.onLockTakenOver,
  };

  return workflowProcessor({
    ...options,
    processorId,
    processorInstanceId,
    version,
    partition,
    hooks,
    processingScope: mongoDBWorkflowProcessingScope({
      connection,
      storage: options.storage,
    }) as unknown as MessageProcessingScope<HandlerContext>,
    checkpoints:
      options.checkpoints === 'DISABLED'
        ? inMemoryCheckpointer<Input | Output, MetaDataType, HandlerContext>()
        : (mongoDBCheckpointer<Input | Output>() as Checkpointer<
            Input | Output,
            MetaDataType,
            HandlerContext
          >),
  }) as MongoDBProcessor<Input | Output>;
};

export const mongoDBProjector = <EventType extends Event = Event>(
  options: MongoDBProjectorOptions<EventType>,
): MongoDBProcessor<EventType> => {
  const connection = mongoDBProcessorConnection({
    processorId: options.processorId ?? `projection:${options.projection.name}`,
    connectionOptions: options.connectionOptions,
    storage: options.storage,
  });
  const hooks = {
    onInit: options.hooks?.onInit,
    onStart: options.hooks?.onStart,
    onClose: connection.onClose(options.hooks?.onClose),
    onLockRenewed: options.hooks?.onLockRenewed,
    onLockTakenOver: options.hooks?.onLockTakenOver,
  };

  return projector<
    EventType,
    MongoDBChangeStreamMessageMetadata,
    MongoDBProcessorHandlerContext
  >({
    ...options,
    hooks,
    processingScope: mongoDBProcessingScope({
      connection,
      storage: options.storage,
    }),

    checkpoints:
      options.checkpoints === 'DISABLED'
        ? inMemoryCheckpointer<EventType>()
        : mongoDBCheckpointer<EventType>(),
  });
};

/**
 * Creates a MongoDB reactor processor that handles messages from a change
 * stream and stores checkpoints in MongoDB.
 *
 * @param options Handler, connection, checkpoint and lifecycle hook options.
 * @returns A {@link MongoDBProcessor} for the reactor.
 */
export const changeStreamReactor = <
  MessageType extends AnyMessage = AnyMessage,
>(
  options: MongoDBProcessorOptions<MessageType>,
): MongoDBProcessor<MessageType> => {
  const connection = mongoDBProcessorConnection({
    processorId: options.processorId,
    connectionOptions: options.connectionOptions,
    storage: options.storage,
  });

  const hooks: ProcessorHooks<MongoDBProcessorHandlerContext> = {
    ...(options.hooks ?? {}),
    onClose: connection.onClose(options.hooks?.onClose),
  };

  return reactor({
    ...options,
    hooks,
    processingScope: mongoDBProcessingScope({
      connection,
      storage: options.storage,
    }),
    checkpoints:
      options.checkpoints === 'DISABLED'
        ? inMemoryCheckpointer<MessageType>()
        : mongoDBCheckpointer<MessageType>(),
  });
};
