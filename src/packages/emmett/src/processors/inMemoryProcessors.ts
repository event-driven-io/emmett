import { getInMemoryDatabase, type InMemoryDatabase } from '../database';
import { EmmettError } from '../errors';
import type { EventStore } from '../eventStore/eventStore';
import type { WithObservabilityScope } from '../observability';
import {
  getWorkflowId,
  workflowProcessor,
  type WorkflowProcessorContext,
  type WorkflowProcessorOptions,
} from '../workflows/workflowProcessor';
import type {
  AnyCommand,
  AnyEvent,
  AnyMessage,
  AnyRecordedMessageMetadata,
  BatchRecordedMessageHandlerWithContext,
  DefaultRecord,
  MessageHandlerContext,
  PartialHandlerContext,
  ReadEventMetadataWithGlobalPosition,
  SingleMessageHandlerResult,
  SingleRecordedMessageHandlerWithContext,
} from '../typing';
import type { ProcessorCheckpoint } from './checkpoints';
import { getCheckpoint, type Checkpointer } from './checkpoints';
import type { MessageProcessor } from './processors';
import {
  defaultProcessorPartition,
  defaultProcessorVersion,
  projector,
  reactor,
  type MessageProcessingScope,
  type ProjectorOptions,
  type ReactorOptions,
} from './processors';

export type InMemoryProcessorHandlerContext = MessageHandlerContext<
  {
    database: InMemoryDatabase;
  },
  {
    messageStore: EventStore;
  }
>;

export type InMemoryProcessor<MessageType extends AnyMessage = AnyMessage> =
  MessageProcessor<
    MessageType,
    // TODO: generalize this to support other metadata types
    ReadEventMetadataWithGlobalPosition,
    InMemoryProcessorHandlerContext
  > & { database: InMemoryDatabase };

export type InMemoryProcessorEachMessageHandler<
  MessageType extends AnyMessage = AnyMessage,
> = SingleRecordedMessageHandlerWithContext<
  MessageType,
  ReadEventMetadataWithGlobalPosition,
  InMemoryProcessorHandlerContext
>;

export type InMemoryProcessorEachBatchHandler<
  MessageType extends AnyMessage = AnyMessage,
> = BatchRecordedMessageHandlerWithContext<
  MessageType,
  ReadEventMetadataWithGlobalPosition,
  InMemoryProcessorHandlerContext
>;

export type InMemoryProcessorConnectionOptions = {
  database?: InMemoryDatabase;
};

type CheckpointDocument = {
  _id: string;
  lastCheckpoint: ProcessorCheckpoint | null;
};

export type InMemoryCheckpointer<
  MessageType extends AnyMessage = AnyMessage,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
  HandlerContext extends DefaultRecord = DefaultRecord,
> = Checkpointer<MessageType, MessageMetadataType, HandlerContext>;

const toInMemoryCheckpointKey = ({
  processorId,
  partition,
  version,
}: {
  processorId: string;
  partition?: string;
  version?: number;
}): string => {
  const normalizedPartition =
    partition && partition !== defaultProcessorPartition
      ? partition
      : undefined;
  const normalizedVersion =
    version !== undefined && version !== defaultProcessorVersion
      ? version
      : undefined;

  if (!normalizedPartition && normalizedVersion === undefined) {
    return processorId;
  }

  return `${normalizedPartition ?? defaultProcessorPartition}:${processorId}:${normalizedVersion ?? defaultProcessorVersion}`;
};

export const inMemoryCheckpointer = <
  MessageType extends AnyMessage = AnyMessage,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
  HandlerContext extends DefaultRecord = DefaultRecord,
>(options?: {
  database?: InMemoryDatabase;
}): InMemoryCheckpointer<MessageType, MessageMetadataType, HandlerContext> => {
  let fallbackDatabase: InMemoryDatabase | undefined;
  const resolveDatabase = (context: HandlerContext): InMemoryDatabase =>
    options?.database ??
    (context as { database?: InMemoryDatabase })?.database ??
    (fallbackDatabase ??= getInMemoryDatabase());

  const readCheckpoint = async (
    checkpointKey: string,
    context: HandlerContext,
  ): Promise<ProcessorCheckpoint | null> => {
    const checkpoint = await resolveDatabase(context)
      .collection<CheckpointDocument>('emt_processor_checkpoints')
      .findOne((d) => d._id === checkpointKey);

    return checkpoint?.lastCheckpoint ?? null;
  };

  const storeCheckpoint = async (
    checkpointKey: string,
    newCheckpoint: ProcessorCheckpoint | null,
    expectedCheckpoint: ProcessorCheckpoint | null,
    allowRewind: boolean,
    context: HandlerContext,
  ) => {
    const checkpoints = resolveDatabase(context).collection<CheckpointDocument>(
      'emt_processor_checkpoints',
    );

    const checkpoint = await checkpoints.findOne(
      (d) => d._id === checkpointKey,
    );
    const currentPosition = checkpoint?.lastCheckpoint ?? null;

    if (currentPosition === null && expectedCheckpoint !== null) {
      return {
        success: false as const,
        reason: 'MISMATCH' as const,
      };
    }

    if (
      currentPosition !== null &&
      (currentPosition !== expectedCheckpoint ||
        (!allowRewind && currentPosition === newCheckpoint))
    ) {
      return {
        success: false as const,
        reason: allowRewind
          ? ('MISMATCH' as const)
          : currentPosition === newCheckpoint
            ? ('IGNORED' as const)
            : newCheckpoint !== null && currentPosition > newCheckpoint
              ? ('CURRENT_AHEAD' as const)
              : ('MISMATCH' as const),
      };
    }

    if (checkpoint === null && newCheckpoint === null) {
      return { success: true as const, newCheckpoint: null };
    }

    let matched = true;
    await checkpoints.handle(checkpointKey, (existing) => {
      if ((existing?.lastCheckpoint ?? null) !== expectedCheckpoint) {
        matched = false;
        return existing;
      }

      return {
        ...(existing ?? {}),
        _id: checkpointKey,
        lastCheckpoint: newCheckpoint,
      };
    });

    if (!matched) {
      return { success: false as const, reason: 'MISMATCH' as const };
    }

    return { success: true as const, newCheckpoint };
  };

  return {
    read: async ({ processorId, partition, version }, context) => ({
      lastCheckpoint: await readCheckpoint(
        toInMemoryCheckpointKey({ processorId, partition, version }),
        context,
      ),
    }),
    store: (
      { message, processorId, partition, version, lastCheckpoint },
      context,
    ) =>
      storeCheckpoint(
        toInMemoryCheckpointKey({ processorId, partition, version }),
        getCheckpoint(message),
        lastCheckpoint,
        false,
        context,
      ),
    reset: async (
      { processorId, partition, version, toPosition, expectedCheckpoint },
      context,
    ) => {
      const checkpointKey = toInMemoryCheckpointKey({
        processorId,
        partition,
        version,
      });
      const nextCheckpoint =
        toPosition === undefined || toPosition === 'BEGINNING'
          ? null
          : toPosition;
      const expected =
        expectedCheckpoint !== undefined
          ? expectedCheckpoint
          : await readCheckpoint(checkpointKey, context);

      const result = await storeCheckpoint(
        checkpointKey,
        nextCheckpoint,
        expected,
        true,
        context,
      );

      return result.success
        ? { success: true, newCheckpoint: result.newCheckpoint }
        : { success: false, reason: 'MISMATCH' };
    },
  };
};

type InMemoryConnectionOptions = {
  connectionOptions?: InMemoryProcessorConnectionOptions;
};

export type InMemoryReactorOptions<
  MessageType extends AnyMessage = AnyMessage,
> = ReactorOptions<
  MessageType,
  ReadEventMetadataWithGlobalPosition,
  InMemoryProcessorHandlerContext
> &
  InMemoryConnectionOptions;

export type InMemoryProjectorOptions<EventType extends AnyEvent = AnyEvent> =
  ProjectorOptions<
    EventType,
    ReadEventMetadataWithGlobalPosition,
    InMemoryProcessorHandlerContext
  > &
    InMemoryConnectionOptions;

export type InMemoryProcessorOptions<
  MessageType extends AnyMessage = AnyMessage,
> =
  | InMemoryReactorOptions<MessageType>
  | InMemoryProjectorOptions<MessageType & AnyEvent>;

const inMemoryProcessingScope = (options: {
  database: InMemoryDatabase | null;
  processorId: string;
}): MessageProcessingScope<InMemoryProcessorHandlerContext> => {
  const processorDatabase = options.database;

  const processingScope: MessageProcessingScope<
    InMemoryProcessorHandlerContext
  > = <Result = SingleMessageHandlerResult>(
    handler: (
      context: InMemoryProcessorHandlerContext,
    ) => Result | Promise<Result>,
    partialContext: WithObservabilityScope<
      PartialHandlerContext<InMemoryProcessorHandlerContext>
    >,
  ) => {
    const database = processorDatabase ?? partialContext?.database;

    if (!database)
      throw new EmmettError(
        `InMemory processor '${options.processorId}' is missing database. Ensure that you passed it through options`,
      );

    const messageStore = partialContext?.session?.messageStore;

    if (!messageStore)
      throw new EmmettError(
        `InMemory processor '${options.processorId}' is missing message store. Ensure that you run it on a consumer that passes session.messageStore through its scope`,
      );

    return handler({
      ...partialContext,
      database,
      session: { ...partialContext.session, messageStore },
    });
  };

  return processingScope;
};

export const inMemoryProjector = <EventType extends AnyEvent = AnyEvent>(
  options: InMemoryProjectorOptions<EventType>,
): InMemoryProcessor<EventType> => {
  const database = options.connectionOptions?.database ?? getInMemoryDatabase();

  const hooks = {
    onInit: options.hooks?.onInit,
    onStart: options.hooks?.onStart,
    onClose: options.hooks?.onClose
      ? async (context: InMemoryProcessorHandlerContext) => {
          if (options.hooks?.onClose) await options.hooks?.onClose(context);
        }
      : undefined,
    onLockRenewed: options.hooks?.onLockRenewed,
    onLockTakenOver: options.hooks?.onLockTakenOver,
  };

  const processor = projector<
    EventType,
    ReadEventMetadataWithGlobalPosition,
    InMemoryProcessorHandlerContext
  >({
    ...options,
    hooks,
    processingScope: inMemoryProcessingScope({
      database,
      processorId:
        options.processorId ?? `projection:${options.projection.name}`,
    }),
    checkpoints:
      options.checkpoints === 'DISABLED'
        ? inMemoryCheckpointer<EventType>({ database: getInMemoryDatabase() })
        : inMemoryCheckpointer<EventType>(),
  });

  return Object.assign(processor, { database });
};

export const inMemoryReactor = <MessageType extends AnyMessage = AnyMessage>(
  options: InMemoryReactorOptions<MessageType>,
): InMemoryProcessor<MessageType> => {
  const database = options.connectionOptions?.database ?? getInMemoryDatabase();

  const hooks = {
    onInit: options.hooks?.onInit,
    onStart: options.hooks?.onStart,
    onClose: options.hooks?.onClose,
    onLockRenewed: options.hooks?.onLockRenewed,
    onLockTakenOver: options.hooks?.onLockTakenOver,
  };

  const processor = reactor({
    ...options,
    hooks,
    processingScope: inMemoryProcessingScope({
      database,
      processorId: options.processorId,
    }),
    checkpoints:
      options.checkpoints === 'DISABLED'
        ? inMemoryCheckpointer<MessageType>({ database: getInMemoryDatabase() })
        : inMemoryCheckpointer<MessageType>(),
  });

  return Object.assign(processor, { database });
};

export type InMemoryWorkflowProcessorOptions<
  Input extends AnyEvent | AnyCommand,
  State,
  Output extends AnyEvent | AnyCommand,
  MetaDataType extends AnyRecordedMessageMetadata = AnyRecordedMessageMetadata,
  HandlerContext extends InMemoryProcessorHandlerContext &
    WorkflowProcessorContext = InMemoryProcessorHandlerContext &
    WorkflowProcessorContext,
  StoredMessage extends AnyEvent | AnyCommand = Output,
> = WorkflowProcessorOptions<
  Input,
  State,
  Output,
  MetaDataType,
  HandlerContext,
  StoredMessage
> & {
  connectionOptions?: InMemoryProcessorConnectionOptions;
};

export const inMemoryWorkflowProcessor = <
  Input extends AnyEvent | AnyCommand,
  State,
  Output extends AnyEvent | AnyCommand,
  MetaDataType extends AnyRecordedMessageMetadata = AnyRecordedMessageMetadata,
  HandlerContext extends InMemoryProcessorHandlerContext &
    WorkflowProcessorContext = InMemoryProcessorHandlerContext &
    WorkflowProcessorContext,
  StoredMessage extends AnyEvent | AnyCommand = Output,
>(
  options: InMemoryWorkflowProcessorOptions<
    Input,
    State,
    Output,
    MetaDataType,
    HandlerContext,
    StoredMessage
  >,
): InMemoryProcessor<Input | Output> => {
  const database = options.connectionOptions?.database ?? getInMemoryDatabase();
  const processorId =
    options.processorId ??
    getWorkflowId({ workflowName: options.workflow.name ?? 'unknown' });

  const processor = workflowProcessor({
    ...options,
    processorId,
    processingScope: inMemoryProcessingScope({
      database,
      processorId,
    }) as unknown as MessageProcessingScope<HandlerContext>,
    checkpoints: inMemoryCheckpointer<
      Input | Output,
      MetaDataType,
      HandlerContext
    >(
      options.checkpoints === 'DISABLED'
        ? { database: getInMemoryDatabase() }
        : undefined,
    ),
  });

  return Object.assign(processor, { database }) as InMemoryProcessor<
    Input | Output
  >;
};
