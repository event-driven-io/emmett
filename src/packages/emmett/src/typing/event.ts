import type { DefaultRecord } from './';
import type {
  CombinedMessageMetadata,
  CommonRecordedMessageMetadata,
  RecordedMessage,
  WithGlobalPosition,
} from './message';
import {
  splitMetadataAndSchemaVersion,
  type SchemaVersionProperty,
  type WithSchemaVersionArgument,
} from './messageSchemaVersion';

export type StreamPosition = bigint;
export type GlobalPosition = string;

export type Event<
  EventType extends string = string,
  EventData extends DefaultRecord = DefaultRecord,
  EventMetaData extends DefaultRecord | undefined = undefined,
  SchemaVersion extends number = string extends EventType ? number : 1,
> = Readonly<
  EventMetaData extends undefined
    ? {
        type: EventType;
        data: EventData;
      }
    : {
        type: EventType;
        data: EventData;
        metadata: EventMetaData;
      }
> & { readonly kind?: 'Event' } & SchemaVersionProperty<SchemaVersion>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyEvent = Event<any, any, any, any>;

export type EventTypeOf<T extends Event> = T['type'];
export type EventDataOf<T extends Event> = T['data'];
export type EventMetaDataOf<T extends Event> = T extends { metadata: infer M }
  ? M
  : undefined;

export type CreateEventType<
  EventType extends string,
  EventData extends DefaultRecord,
  EventMetaData extends DefaultRecord | undefined = undefined,
  SchemaVersion extends number = string extends EventType ? number : 1,
> = Readonly<
  EventMetaData extends undefined
    ? {
        type: EventType;
        data: EventData;
      }
    : {
        type: EventType;
        data: EventData;
        metadata: EventMetaData;
      }
> & { readonly kind?: 'Event' } & SchemaVersionProperty<SchemaVersion>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const event = <EventType extends Event<string, any, any, any>>(
  ...args: EventMetaDataOf<EventType> extends undefined
    ? WithSchemaVersionArgument<
        EventType,
        [type: EventTypeOf<EventType>, data: EventDataOf<EventType>]
      >
    : WithSchemaVersionArgument<
        EventType,
        [
          type: EventTypeOf<EventType>,
          data: EventDataOf<EventType>,
          metadata: EventMetaDataOf<EventType>,
        ]
      >
): EventType => {
  const [type, data, ...optionalArguments] = args;

  return {
    type,
    data,
    kind: 'Event',
    ...splitMetadataAndSchemaVersion(optionalArguments),
  } as EventType;
};

/**
 * Combines custom event metadata with Event Store read metadata.
 */
export type CombinedReadEventMetadata<
  EventType extends Event = Event,
  EventMetaDataType extends AnyReadEventMetadata = AnyReadEventMetadata,
> = CombinedMessageMetadata<EventType, EventMetaDataType>;

/**
 * An event read back from an Event Store, carrying required `streamPosition`
 * metadata via {@link AnyReadEventMetadata}.
 */
export type ReadEvent<
  EventType extends Event = Event,
  EventMetaDataType extends AnyReadEventMetadata = AnyReadEventMetadata,
> = RecordedMessage<EventType, EventMetaDataType>;

export type AnyReadEvent<
  EventMetaDataType extends AnyReadEventMetadata = AnyReadEventMetadata,
> = ReadEvent<AnyEvent, EventMetaDataType>;

/**
 * Common metadata carried by every event read from an Event Store, keeping
 * `streamPosition` strictly required.
 */
export type CommonReadEventMetadata = CommonRecordedMessageMetadata &
  Readonly<{
    streamPosition: StreamPosition;
  }>;

/**
 * Event Store read metadata, optionally including a required `globalPosition`
 * when `HasGlobalPosition` is not `undefined`.
 */
export type ReadEventMetadata<HasGlobalPosition = undefined> =
  CommonReadEventMetadata &
    // eslint-disable-next-line @typescript-eslint/no-empty-object-type
    (HasGlobalPosition extends undefined ? {} : WithGlobalPosition);

/**
 * Structural supertype for any Event Store read metadata variant.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyReadEventMetadata = ReadEventMetadata<any>;

/**
 * Event Store read metadata with a required {@link GlobalPosition}.
 */
export type ReadEventMetadataWithGlobalPosition = ReadEventMetadata<true>;

/**
 * Event Store read metadata without a required {@link GlobalPosition}.
 */
export type ReadEventMetadataWithoutGlobalPosition =
  ReadEventMetadata<undefined>;
