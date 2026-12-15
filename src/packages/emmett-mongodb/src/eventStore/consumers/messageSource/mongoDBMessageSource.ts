import {
  delayOrAbort,
  MessageSourceCaughtUp,
  ProcessorCheckpoint,
  resolveSchemaVersion,
  subscriptionMessageSource,
  withoutSchemaVersion,
  type AnyMessage,
  type Message,
  type MessageSource,
  type RecordedMessage,
  type Scheduler,
  type SubscribeOptions,
} from '@event-driven-io/emmett';
import type { MongoClient } from 'mongodb';
import type { MongoDBChangeStreamMessageMetadata } from '../mongoDBEventStoreConsumer';
import {
  getDatabaseVersionPolicies,
  oplogChangeToMessages,
  readLastCommittedMessageCheckpoint,
  subscribe,
  toMongoDBCheckpoint,
  toMongoDBReadError,
  type MongoDBCheckpoint,
} from './mongoDBSubscription';

export const DefaultMongoDBEventStoreProcessorBatchSize = 100;
export const DefaultMongoDBEventStoreProcessorPullingFrequencyInMs = 50;

export type MongoDBMessageSourceOptions = {
  client: MongoClient;
  dbName?: string;
  collectionName?: string;
  batchSize?: number;
  pullingFrequencyInMs?: number;
  scheduler?: Scheduler;
};

export const mongoDBMessageSource = <MessageType extends Message = AnyMessage>({
  client,
  dbName,
  collectionName,
  batchSize,
  pullingFrequencyInMs,
  scheduler,
}: MongoDBMessageSourceOptions): MessageSource<
  MessageType,
  MongoDBChangeStreamMessageMetadata
> => {
  const db = () => client.db(dbName);

  const idleWaitInMs =
    pullingFrequencyInMs ??
    DefaultMongoDBEventStoreProcessorPullingFrequencyInMs;

  const source = subscriptionMessageSource<
    MessageType,
    MongoDBChangeStreamMessageMetadata
  >({
    subscribe: async function* (options) {
      try {
        yield* readChangeStream(options);
      } catch (error) {
        throw toMongoDBReadError(error);
      }
    },
    readLastMessageCheckpoint: async (): Promise<ProcessorCheckpoint | null> =>
      (await readLastCommittedMessageCheckpoint(db())) ?? null,
    batchSize: batchSize ?? DefaultMongoDBEventStoreProcessorBatchSize,
  });

  return { ...source, name: collectionName };

  async function* readChangeStream({ from, signal }: SubscribeOptions) {
    await client.connect();

    const { changeStreamFullDocumentValuePolicy } =
      await getDatabaseVersionPolicies(db());

    const changeStream = subscribe(
      changeStreamFullDocumentValuePolicy,
      db(),
    )<MessageType>(from);

    // A change stream has no non-blocking read, so an abort has to reach it
    // by closing it. `tryNext` then rejects, which the source treats as a
    // torn-down subscription rather than a failure worth resubscribing to.
    const onAbort = () => void changeStream.close();
    signal.addEventListener('abort', onAbort, { once: true });

    let lastCheckpoint: MongoDBCheckpoint | null = null;

    try {
      while (!signal.aborted) {
        const change = await changeStream.tryNext();

        if (!change) {
          yield MessageSourceCaughtUp(
            lastCheckpoint ?? ProcessorCheckpoint('0'),
          );

          await delayOrAbort(idleWaitInMs, signal, { scheduler });
          continue;
        }

        for (const [index, message] of oplogChangeToMessages(
          change,
        ).entries()) {
          lastCheckpoint = toMongoDBCheckpoint(change._id, index);

          yield {
            kind: message.kind ?? 'Event',
            type: message.type,
            data: message.data,
            schemaVersion: resolveSchemaVersion(message.schemaVersion),
            metadata: {
              ...withoutSchemaVersion(message.metadata),
              checkpoint: lastCheckpoint,
              globalPosition: lastCheckpoint,
            },
          } as unknown as RecordedMessage<
            MessageType,
            MongoDBChangeStreamMessageMetadata
          >;
        }
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      await changeStream.close();
    }
  }
};
