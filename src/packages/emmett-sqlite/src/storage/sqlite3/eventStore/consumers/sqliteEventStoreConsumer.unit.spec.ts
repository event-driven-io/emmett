import { InMemorySQLiteDatabase } from '@event-driven-io/dumbo/sqlite3';
import {
  assertDeepEqual,
  assertEqual,
  inMemoryMessageSource,
  ProcessorCheckpoint,
  reactor,
  type Event,
  type MessageSource,
  type ReadEventMetadataWithGlobalPosition,
  type RecordedMessage,
  Scheduler,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import { describe, it } from 'vitest';
import { sqlite3EventStoreDriver } from '../../../../sqlite3';
import { getSQLiteEventStore } from '../../../../eventStore/SQLiteEventStore';
import {
  sqliteEventStoreConsumer,
  type SQLiteEventStoreConsumer,
} from '../../../../eventStore/consumers/sqliteEventStoreConsumer';

type GuestCheckedIn = Event<'GuestCheckedIn', { guestId: string }>;
type GuestCheckedOut = Event<'GuestCheckedOut', { guestId: string }>;

type GuestStayEvent = GuestCheckedIn | GuestCheckedOut;

const recorded = (
  event: GuestStayEvent,
  globalPosition: bigint,
): RecordedMessage<GuestStayEvent, ReadEventMetadataWithGlobalPosition> =>
  ({
    ...event,
    kind: 'Event',
    metadata: {
      checkpoint: ProcessorCheckpoint(globalPosition.toString()),
      globalPosition,
      streamName: `guestStay-${event.data.guestId}`,
      streamPosition: globalPosition,
      messageId: uuid(),
    },
  }) as unknown as RecordedMessage<
    GuestStayEvent,
    ReadEventMetadataWithGlobalPosition
  >;

void describe('SQLite event store consumer with injected message source', () => {
  const guestId = uuid();
  const events: GuestStayEvent[] = [
    { type: 'GuestCheckedIn', data: { guestId } },
    { type: 'GuestCheckedOut', data: { guestId } },
  ];

  const injectedSource = (): {
    source: MessageSource<GuestStayEvent, ReadEventMetadataWithGlobalPosition>;
    closes: () => number;
    messages: RecordedMessage<
      GuestStayEvent,
      ReadEventMetadataWithGlobalPosition
    >[];
  } => {
    let closes = 0;
    const messages = events.map((event, index) =>
      recorded(event, BigInt(index + 1)),
    );
    const source = inMemoryMessageSource<
      GuestStayEvent,
      ReadEventMetadataWithGlobalPosition
    >({ messages });

    return {
      source: {
        ...source,
        close: () => {
          closes++;
          return Promise.resolve();
        },
      },
      closes: () => closes,
      messages,
    };
  };

  void it('handles messages read from the injected source', async () => {
    const scheduler = Scheduler.fixed();
    const { source, messages } = injectedSource();
    const result: GuestStayEvent[] = [];

    await using consumer = sqliteEventStoreConsumer<
      GuestStayEvent,
      typeof sqlite3EventStoreDriver
    >({
      scheduler,
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      source,
    });
    consumer.reactor<GuestStayEvent>({
      processorId: uuid(),
      checkpoints: 'DISABLED',
      eachMessage: (event) => {
        result.push(event);
      },
    });

    void consumer.start();
    await scheduler.advanceUntil(consumer.whenCaughtUp());

    assertDeepEqual(messages, result);
  });

  void it('does NOT close the injected source when consumer is closed', async () => {
    const scheduler = Scheduler.fixed();
    const { source, closes } = injectedSource();

    await using consumer = sqliteEventStoreConsumer<
      GuestStayEvent,
      typeof sqlite3EventStoreDriver
    >({
      scheduler,
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      source,
    });
    consumer.reactor<GuestStayEvent>({
      processorId: uuid(),
      checkpoints: 'DISABLED',
      eachMessage: () => {},
    });

    void consumer.start();
    await scheduler.advanceUntil(consumer.whenCaughtUp());
    await consumer.close();

    assertEqual(0, closes());
  });

  void it('registers an existing processor through reactor', async () => {
    const { source } = injectedSource();
    const processor = reactor<GuestStayEvent>({
      processorId: uuid(),
      checkpoints: 'DISABLED',
      eachMessage: () => {},
    });
    await using consumer = sqliteEventStoreConsumer<
      GuestStayEvent,
      typeof sqlite3EventStoreDriver
    >({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      source,
    });

    const registered = consumer.reactor(processor);

    assertEqual(processor, registered);
    assertEqual(processor, consumer.processors[0]);
    await consumer.close();
  });

  void it('event store returns the strongly typed SQLite consumer', async () => {
    await using eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
    });

    const consumer: SQLiteEventStoreConsumer = eventStore.consumer();

    assertEqual('function', typeof consumer.projector);
    assertEqual('function', typeof consumer.reactor);
    assertEqual('function', typeof consumer.workflowProcessor);
  });
});
