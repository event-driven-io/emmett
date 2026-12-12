import { v4 as uuid } from 'uuid';
import type {
  AnyRecordedMessageMetadata,
  CombineMetadata,
  Message,
  MessageKindOf,
} from '../typing';
import { systemClock, type Clock } from '../utils/clock';
import { toTimestamp } from '../validation';
import {
  downcastRecordedMessage,
  schemaVersionToAppend,
  withoutSchemaVersion,
  type MessageDowncast,
} from './versioning';

export type MessageIdGenerator = (input: {
  streamName: string;
  message: Message;
}) => string;

export type PreparedMessageMetadata = {
  messageId: string;
  timestamp: Date;
  [key: string]: unknown;
};

export type PreparedMessageToAppend<
  MessagePayloadType extends Message = Message,
> = CombineMetadata<MessagePayloadType, PreparedMessageMetadata> & {
  kind: NonNullable<MessageKindOf<Message>>;
  schemaVersion: number;
};

export type PrepareMessagesToAppendOptions<
  MessageType extends Message,
  MessagePayloadType extends Message = MessageType,
  RecordedMessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
> = {
  clock?: Clock;
  timestamp?: Date;
  generateMessageId?: MessageIdGenerator;
  versioning?: {
    downcast?: MessageDowncast<
      MessageType,
      MessagePayloadType,
      RecordedMessageMetadataType
    >;
  };
};

const defaultMessageIdGenerator: MessageIdGenerator = () => uuid();

export const prepareMessageToAppend = <
  MessageType extends Message,
  MessagePayloadType extends Message = MessageType,
  RecordedMessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
>(
  streamName: string,
  event: MessageType,
  options?: PrepareMessagesToAppendOptions<
    MessageType,
    MessagePayloadType,
    RecordedMessageMetadataType
  >,
): PreparedMessageToAppend<MessagePayloadType> => {
  const inputMetadata =
    'metadata' in event && event.metadata
      ? (event.metadata as Record<string, unknown>)
      : undefined;
  const generatedBeforeDowncast =
    typeof inputMetadata?.messageId === 'string'
      ? undefined
      : options?.versioning?.downcast
        ? (options.generateMessageId ?? defaultMessageIdGenerator)({
            streamName,
            message: event,
          })
        : undefined;
  const storedEvent = downcastRecordedMessage(event, options?.versioning);
  const rawMetadata =
    'metadata' in storedEvent && storedEvent.metadata
      ? (storedEvent.metadata as Record<string, unknown>)
      : {};
  const existingMetadata = withoutSchemaVersion(rawMetadata);
  const messageId =
    typeof existingMetadata.messageId === 'string'
      ? existingMetadata.messageId
      : (generatedBeforeDowncast ??
        (options?.generateMessageId ?? defaultMessageIdGenerator)({
          streamName,
          message: event,
        }));
  const timestamp =
    toTimestamp(existingMetadata.timestamp) ??
    options?.timestamp ??
    new Date((options?.clock ?? systemClock).now());

  return {
    ...storedEvent,
    kind: storedEvent.kind ?? 'Event',
    schemaVersion: schemaVersionToAppend(
      storedEvent.schemaVersion,
      rawMetadata,
    ),
    metadata: {
      ...existingMetadata,
      messageId,
      timestamp,
    },
  } as unknown as PreparedMessageToAppend<MessagePayloadType>;
};

export const prepareMessagesToAppend = <
  MessageType extends Message,
  MessagePayloadType extends Message = MessageType,
  RecordedMessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
>(
  streamName: string,
  events: MessageType[],
  options?: PrepareMessagesToAppendOptions<
    MessageType,
    MessagePayloadType,
    RecordedMessageMetadataType
  >,
): PreparedMessageToAppend<MessagePayloadType>[] => {
  if (events.length === 0) return [];
  const timestamp =
    options?.timestamp ?? new Date((options?.clock ?? systemClock).now());
  return events.map((event) =>
    prepareMessageToAppend(streamName, event, { ...options, timestamp }),
  );
};
