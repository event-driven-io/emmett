import type { MessageSource } from '../consumers/messageSources/messageSource';
import {
  eventStoreSessionFactory,
  mapSessionEventStore,
  type EventStore,
} from './eventStore';
import type { Checkpointer } from '../processors/checkpoints';
import type {
  AnyMessage,
  AnyRecordedMessageMetadata,
  DefaultRecord,
  Message,
} from '../typing';

export type EventStoreBehaviour = {
  decorate?: <Store extends EventStore>(eventStore: Store) => Store;
  decorateSource?: <
    MessageType extends Message,
    MessageMetadataType extends AnyRecordedMessageMetadata,
  >(
    source: MessageSource<MessageType, MessageMetadataType>,
  ) => MessageSource<MessageType, MessageMetadataType>;
  decorateCheckpoints?: <
    MessageType extends AnyMessage,
    MessageMetadataType extends AnyRecordedMessageMetadata,
    HandlerContext extends DefaultRecord,
  >(
    checkpoints: Checkpointer<MessageType, MessageMetadataType, HandlerContext>,
  ) => Checkpointer<MessageType, MessageMetadataType, HandlerContext>;
};

export const withStoreBehaviours = <Store extends EventStore>(
  eventStore: Store,
  behaviours: EventStoreBehaviour[] = [],
): Store => {
  const decorated = behaviours.reduce(
    (store, { decorate }) => (decorate ? decorate(store) : store),
    eventStore,
  );

  return {
    ...decorated,
    ...mapSessionEventStore(eventStoreSessionFactory(eventStore), (store) =>
      withStoreBehaviours(store, behaviours),
    ),
  };
};

export const withSourceBehaviours = <
  MessageType extends Message,
  MessageMetadataType extends AnyRecordedMessageMetadata,
>(
  messageSource: MessageSource<MessageType, MessageMetadataType>,
  behaviours: EventStoreBehaviour[] = [],
): MessageSource<MessageType, MessageMetadataType> =>
  behaviours.reduce(
    (source, { decorateSource }) =>
      decorateSource ? decorateSource(source) : source,
    messageSource,
  );

export const withCheckpointBehaviours = <
  MessageType extends AnyMessage,
  MessageMetadataType extends AnyRecordedMessageMetadata,
  HandlerContext extends DefaultRecord,
>(
  checkpointer: Checkpointer<MessageType, MessageMetadataType, HandlerContext>,
  behaviours: EventStoreBehaviour[] = [],
): Checkpointer<MessageType, MessageMetadataType, HandlerContext> =>
  behaviours.reduce(
    (checkpoints, { decorateCheckpoints }) =>
      decorateCheckpoints ? decorateCheckpoints(checkpoints) : checkpoints,
    checkpointer,
  );
