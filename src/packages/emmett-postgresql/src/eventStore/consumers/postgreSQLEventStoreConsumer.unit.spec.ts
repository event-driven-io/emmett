import {
  assertDeepEqual,
  assertEqual,
  inMemoryMessageSource,
  ProcessorCheckpoint,
  reactor,
  Scheduler,
  type Event,
  type MessageSource,
  type RecordedMessage,
  type RecordedMessageMetadataWithGlobalPosition,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import { describe, expectTypeOf, it } from 'vitest';
import type { AnyPostgreSQLEventStoreDriver } from '..';
import { getPostgreSQLEventStore } from '../postgreSQLEventStore';
import {
  postgreSQLEventStoreConsumer,
  type PostgreSQLEventStoreConsumer,
} from './postgreSQLEventStoreConsumer';
import { pgEventStoreDriver } from '../../pg';

type Tested = Event<'Tested', { index: number }>;

type TestedMessageSource = MessageSource<
  Tested,
  RecordedMessageMetadataWithGlobalPosition
>;

const connectionString =
  'postgresql://postgres:postgres@not-existing-database:5432/postgres';

const messageAt = (
  index: number,
): RecordedMessage<Tested, RecordedMessageMetadataWithGlobalPosition> =>
  ({
    type: 'Tested',
    data: { index },
    kind: 'Event',
    metadata: {
      checkpoint: ProcessorCheckpoint(`${index}`),
      globalPosition: BigInt(index),
    },
  }) as unknown as RecordedMessage<
    Tested,
    RecordedMessageMetadataWithGlobalPosition
  >;

const collectingReactor = (handled: number[]) =>
  reactor<Tested>({
    processorId: uuid(),
    checkpoints: 'DISABLED',
    eachMessage: (message) => {
      handled.push(message.data.index);
    },
  });

void describe('PostgreSQL event store consumer', () => {
  void describe('with injected message source', () => {
    void it('handles messages read from the injected source', async () => {
      const source = inMemoryMessageSource<
        Tested,
        RecordedMessageMetadataWithGlobalPosition
      >({
        messages: [messageAt(1), messageAt(2)],
      });
      const scheduler = Scheduler.fixed();
      const handled: number[] = [];

      await using consumer = postgreSQLEventStoreConsumer<Tested>({
        connectionString,
        source,
        scheduler,
        processors: [collectingReactor(handled)],
        stopWhen: { noMessagesLeft: true },
        schema: { autoMigration: 'None' },
      });

      await scheduler.advanceUntil(consumer.start());

      assertDeepEqual([1, 2], handled);
    });

    void it('does not close the injected source', async () => {
      const source = inMemoryMessageSource<
        Tested,
        RecordedMessageMetadataWithGlobalPosition
      >({
        messages: [messageAt(1)],
      });
      let closeCount = 0;
      const trackedSource: TestedMessageSource = {
        ...source,
        close: () => {
          closeCount++;
          return Promise.resolve();
        },
      };

      const scheduler = Scheduler.fixed();

      await using consumer = postgreSQLEventStoreConsumer<Tested>({
        connectionString,
        source: trackedSource,
        scheduler,
        processors: [collectingReactor([])],
        stopWhen: { noMessagesLeft: true },
        schema: { autoMigration: 'None' },
      });

      await scheduler.advanceUntil(consumer.start());
      await consumer.close();

      assertEqual(0, closeCount);
      assertEqual(
        ProcessorCheckpoint('1'),
        await source.readLastMessageCheckpoint(),
      );
    });

    void it('registers an existing processor through reactor', async () => {
      const source = inMemoryMessageSource<
        Tested,
        RecordedMessageMetadataWithGlobalPosition
      >({ messages: [] });
      const processor = collectingReactor([]);
      await using consumer = postgreSQLEventStoreConsumer<Tested>({
        connectionString,
        source,
      });

      const registered = consumer.reactor(processor);

      assertEqual(processor, registered);
      assertEqual(processor, consumer.processors[0]);
      await consumer.close();
    });
  });

  void describe('created by the event store', () => {
    void it('is the strongly typed PostgreSQL consumer', async () => {
      await using eventStore = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
      });
      const storeConsumer: PostgreSQLEventStoreConsumer = eventStore.consumer();

      assertEqual('function', typeof storeConsumer.projector);
      assertEqual('function', typeof storeConsumer.reactor);
      assertEqual('function', typeof storeConsumer.workflowProcessor);
    });
  });

  void describe('created without a driver', () => {
    void it('has a type that libraries can export without annotation', async () => {
      await using consumer = postgreSQLEventStoreConsumer<Tested>({
        connectionString,
      });

      expectTypeOf(consumer).toEqualTypeOf<
        PostgreSQLEventStoreConsumer<Tested, AnyPostgreSQLEventStoreDriver>
      >();
    });
  });
});
