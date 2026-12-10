import {
  getCheckpoint,
  MessageSourceCaughtUp,
  parseBigIntProcessorCheckpoint,
  ProcessorCheckpoint,
  subscriptionMessageSource,
  type AnyMessage,
  type Message,
  TransientError,
  type MessageSource,
  type SubscribeOptions,
} from '@event-driven-io/emmett';
import type { EventStoreDBClient, ResolvedEvent } from '@eventstore/db-client';
import {
  mapFromESDBEvent,
  type EventStoreDBReadEventMetadata,
} from '../../eventstoreDBEventStore';
import {
  $all,
  type EventStoreDBEventStoreConsumerType,
} from '../eventStoreDBEventStoreConsumer';
import { observeSubscriptionEvents as observeSubscriptionNotifications } from './esdbSubscriptiEvents';
import {
  DefaultEventStoreDBEventStoreProcessorBatchSize,
  readLastCommittedMessageCheckpoint,
  subscribe,
  toEventStoreDBReadError,
} from './esdbSubscription';

export type EventStoreDBMessageSourceOptions = {
  client: EventStoreDBClient;
  from?: EventStoreDBEventStoreConsumerType;
  batchSize?: number;
};

export const eventStoreDBMessageSource = <
  MessageType extends Message = AnyMessage,
>({
  client,
  from,
  batchSize,
}: EventStoreDBMessageSourceOptions): MessageSource<
  MessageType,
  EventStoreDBReadEventMetadata
> => {
  const source = subscriptionMessageSource<
    MessageType,
    EventStoreDBReadEventMetadata
  >({
    subscribe: async function* (options) {
      try {
        yield* readSubscription(options);
      } catch (error) {
        throw toEventStoreDBReadError(error);
      }
    },

    readLastMessageCheckpoint: async (): Promise<ProcessorCheckpoint | null> =>
      (await readLastCommittedMessageCheckpoint(client, from)) ?? null,

    batchSize: batchSize ?? DefaultEventStoreDBEventStoreProcessorBatchSize,
  });

  const stream = from?.stream ?? $all;

  return stream === $all
    ? { ...source, name: stream }
    : {
        ...source,
        name: stream,
        countMessagesBetween: (after, upTo) =>
          Number(
            parseBigIntProcessorCheckpoint(upTo) -
              (after !== null ? parseBigIntProcessorCheckpoint(after) : -1n),
          ),
      };

  async function* readSubscription({
    from: startFrom,
    signal,
  }: SubscribeOptions) {
    const subscription = subscribe(client, from, startFrom);
    const notifications = observeSubscriptionNotifications(
      subscription,
      signal,
    );

    let lastCheckpoint: ProcessorCheckpoint | null = null;

    try {
      while (
        !notifications.confirmed &&
        !notifications.ended &&
        !notifications.failure &&
        !signal.aborted
      ) {
        await notifications.waitForNotification();
      }

      while (!signal.aborted) {
        const resolvedEvent =
          subscription.read() as ResolvedEvent<MessageType> | null;

        if (resolvedEvent) {
          if (!resolvedEvent.event) {
            continue;
          }

          const message = mapFromESDBEvent<MessageType>(resolvedEvent, from);

          lastCheckpoint = getCheckpoint(message);
          yield message;
          continue;
        }

        const failure = notifications.failure;

        if (failure) {
          throw failure;
        }

        if (notifications.ended) {
          throw new TransientError(
            'The subscription ended while the consumer was still reading',
          );
        }

        if (notifications.takeCaughtUp()) {
          yield MessageSourceCaughtUp(
            lastCheckpoint ?? ProcessorCheckpoint('0'),
          );
          continue;
        }

        await notifications.waitForNotification();
      }
    } finally {
      await notifications.dispose();
    }
  }
};
