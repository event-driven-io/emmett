import type {
  AnyCommand,
  AnyEvent,
  Command,
  DefaultRecord,
  Event,
  GlobalPosition,
  StreamPosition,
} from '.';
import type { ProcessorCheckpoint } from '../processors';
import {
  splitMetadataAndSchemaVersion,
  type MessageSchemaVersionOf,
  type WithSchemaVersionArgument,
} from './messageSchemaVersion';

export type Message<
  Type extends string = string,
  Data extends DefaultRecord = DefaultRecord,
  MetaData extends DefaultRecord | undefined = undefined,
  SchemaVersion extends number = string extends Type ? number : 1,
> =
  | Command<Type, Data, MetaData, SchemaVersion>
  | Event<Type, Data, MetaData, SchemaVersion>;

export type AnyMessage = AnyEvent | AnyCommand;

export type MessageKindOf<T extends Message> = T['kind'];
export type MessageTypeOf<T extends Message> = T['type'];
export type MessageDataOf<T extends Message> = T['data'];
export type MessageMetaDataOf<T extends Message> = T extends {
  metadata: infer M;
}
  ? M
  : undefined;

export type CanHandle<T extends Message> = MessageTypeOf<T>[];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const message = <MessageType extends Message<string, any, any, any>>(
  ...args: MessageMetaDataOf<MessageType> extends undefined
    ? WithSchemaVersionArgument<
        MessageType,
        [
          kind: MessageKindOf<MessageType>,
          type: MessageTypeOf<MessageType>,
          data: MessageDataOf<MessageType>,
        ]
      >
    : WithSchemaVersionArgument<
        MessageType,
        [
          kind: MessageKindOf<MessageType>,
          type: MessageTypeOf<MessageType>,
          data: MessageDataOf<MessageType>,
          metadata: MessageMetaDataOf<MessageType>,
        ]
      >
): MessageType => {
  const [kind, type, data, ...optionalArguments] = args;

  return {
    type,
    data,
    kind,
    ...splitMetadataAndSchemaVersion(optionalArguments),
  } as MessageType;
};

export type CombinedMessageMetadata<
  MessageType extends Message = Message,
  MessageMetaDataType extends DefaultRecord = DefaultRecord,
> =
  MessageMetaDataOf<MessageType> extends undefined
    ? MessageMetaDataType
    : MessageMetaDataOf<MessageType> & MessageMetaDataType;

export type CombineMetadata<
  MessageType extends Message = Message,
  MessageMetaDataType extends DefaultRecord = DefaultRecord,
> = MessageType & {
  metadata: CombinedMessageMetadata<MessageType, MessageMetaDataType>;
};

export type RecordedMessage<
  MessageType extends Message = Message,
  MessageMetaDataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
> = CombineMetadata<MessageType, MessageMetaDataType> & {
  kind: NonNullable<MessageKindOf<Message>>;
  schemaVersion: MessageSchemaVersionOf<MessageType>;
};

export const DefaultMessageSchemaVersion = 1;

/**
 * Shared metadata carried by every recorded message (events from an event
 * store as well as standalone commands or events stored in a message queue).
 * `streamPosition` and `globalPosition` are optional so standalone queue
 * messages without an Event Store stream satisfy this contract.
 */
export type CommonRecordedMessageMetadata = Readonly<{
  messageId: string;
  streamName: string;
  streamPosition?: StreamPosition;
  globalPosition?: GlobalPosition;
  checkpoint?: ProcessorCheckpoint | null;
  correlationId?: string;
  causationId?: string;
  traceId?: string;
  spanId?: string;
  timestamp?: Date;
}>;

/**
 * Common channel metadata attached to messages delivered through a message
 * queue or broker channel.
 */
export type CommonChannelMetadata = Readonly<{
  name: string;
  routingKey?: string;
  attempt?: number;
  enqueuedAt?: Date;
}>;

/**
 * Channel metadata for SQL and in-memory message queues, adding the
 * queue-scoped padded position string.
 */
export type SQLChannelMetadata = CommonChannelMetadata &
  Readonly<{
    position: string;
  }>;

/**
 * Metadata recorded when a message is moved into a dead-letter queue.
 */
export type DeadLetterMetadata = Readonly<{
  sourceType: 'event_store' | 'queue' | 'stream';
  sourceName: string;
  processorId?: string;
  reason: string;
  errorDetails?: { name: string; message: string; code?: string };
  originalPosition?: string;
  deadLetteredAt: Date;
}>;

/**
 * Metadata attached to a message stored in or read from a {@link MessageQueue}.
 * Never contains a lease token.
 */
export type QueueMessageMetadata<
  ChannelMetadata extends CommonChannelMetadata = SQLChannelMetadata,
> = Omit<CommonRecordedMessageMetadata, 'streamPosition' | 'globalPosition'> &
  Readonly<{
    streamPosition?: StreamPosition;
    globalPosition?: GlobalPosition;
    channel: ChannelMetadata;
    deadLetter?: DeadLetterMetadata;
  }>;

/**
 * A message recorded in a message queue with typed {@link QueueMessageMetadata}.
 */
export type RecordedQueueMessage<
  MessageType extends AnyMessage = Message,
  ChannelMetadata extends CommonChannelMetadata = SQLChannelMetadata,
> = RecordedMessage<MessageType, QueueMessageMetadata<ChannelMetadata>>;

/**
 * A queue message leased to a worker together with the fencing `leaseToken`
 * used by `ack`, `nack`, and `renewLease`.
 */
export type ClaimedQueueMessage<
  MessageType extends AnyMessage = Message,
  ChannelMetadata extends CommonChannelMetadata = SQLChannelMetadata,
> = {
  message: RecordedQueueMessage<MessageType, ChannelMetadata>;
  leaseToken: string;
};

export type WithGlobalPosition = Readonly<{
  globalPosition: GlobalPosition;
}>;

export type RecordedMessageMetadata<HasGlobalPosition = undefined> =
  CommonRecordedMessageMetadata &
    // eslint-disable-next-line @typescript-eslint/no-empty-object-type
    (HasGlobalPosition extends undefined ? {} : WithGlobalPosition);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyRecordedMessage = Message<any, any, any>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyRecordedMessageMetadata = RecordedMessageMetadata<any>;

export type RecordedMessageMetadataWithGlobalPosition =
  RecordedMessageMetadata<true>;

export type RecordedMessageMetadataWithoutGlobalPosition =
  RecordedMessageMetadata<undefined>;
