import type { MessageSource } from '../consumers/messageSources/messageSource';
import type { EventStore } from './eventStore';
import type { Checkpointer } from '../processors/checkpoints';
import type {
  AnyMessage,
  AnyReadEventMetadata,
  DefaultRecord,
  Message,
} from '../typing';

export type EventStoreBehaviour = {
  decorate?: <Store extends EventStore>(eventStore: Store) => Store;
  decorateSource?: <
    MessageType extends Message,
    MessageMetadataType extends AnyReadEventMetadata,
  >(
    source: MessageSource<MessageType, MessageMetadataType>,
  ) => MessageSource<MessageType, MessageMetadataType>;
  decorateCheckpoints?: <
    MessageType extends AnyMessage,
    MessageMetadataType extends AnyReadEventMetadata,
    HandlerContext extends DefaultRecord,
  >(
    checkpoints: Checkpointer<MessageType, MessageMetadataType, HandlerContext>,
  ) => Checkpointer<MessageType, MessageMetadataType, HandlerContext>;
};

export const forwardingMissingMembers = <Decorated extends object>(
  decorated: Decorated,
  decoratedObject: object,
): Decorated =>
  new Proxy(decorated, {
    get: (target, property, receiver): unknown => {
      if (property in target) return Reflect.get(target, property, receiver);

      const member: unknown = Reflect.get(decoratedObject, property);
      return typeof member === 'function'
        ? member.bind(decoratedObject)
        : member;
    },
    has: (target, property) =>
      property in target || property in decoratedObject,
  });

export const withStoreBehaviours = <Store extends EventStore>(
  eventStore: Store,
  behaviours: EventStoreBehaviour[] = [],
): Store =>
  behaviours.reduce(
    (store, { decorate }) =>
      decorate ? forwardingMissingMembers(decorate(store), store) : store,
    eventStore,
  );

export const withSourceBehaviours = <
  MessageType extends Message,
  MessageMetadataType extends AnyReadEventMetadata,
>(
  messageSource: MessageSource<MessageType, MessageMetadataType>,
  behaviours: EventStoreBehaviour[] = [],
): MessageSource<MessageType, MessageMetadataType> =>
  behaviours.reduce(
    (source, { decorateSource }) =>
      decorateSource
        ? forwardingMissingMembers(decorateSource(source), source)
        : source,
    messageSource,
  );

export const withCheckpointBehaviours = <
  MessageType extends AnyMessage,
  MessageMetadataType extends AnyReadEventMetadata,
  HandlerContext extends DefaultRecord,
>(
  checkpointer: Checkpointer<MessageType, MessageMetadataType, HandlerContext>,
  behaviours: EventStoreBehaviour[] = [],
): Checkpointer<MessageType, MessageMetadataType, HandlerContext> =>
  behaviours.reduce(
    (checkpoints, { decorateCheckpoints }) =>
      decorateCheckpoints
        ? forwardingMissingMembers(
            decorateCheckpoints(checkpoints),
            checkpoints,
          )
        : checkpoints,
    checkpointer,
  );
