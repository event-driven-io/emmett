import { EmmettTelemetryNaming, Scheduler } from '@event-driven-io/emmett';
import { JSONSerializer } from '@event-driven-io/dumbo';
import {
  sqlite3Pool,
  type SQLite3Connection,
  type SQLitePool,
} from '@event-driven-io/dumbo/sqlite3';
import { ObservabilitySpec } from '@event-driven-io/almanac';
import {
  assertDeepEqual,
  assertEqual,
  assertNotEqual,
  assertThatArray,
  assertThrowsAsync,
  asyncAwaiter,
  bigIntProcessorCheckpoint,
  EmmettAttributes,
  EmmettMetrics,
  EmmettSpans,
  MessagingAttributes,
  type Event,
  type RecordedMessage,
} from '@event-driven-io/emmett';
import path from 'path';
import { fileURLToPath } from 'url';
import { v4 as uuid } from 'uuid';
import { beforeEach, describe, it, vi, onTestFinished } from 'vitest';
import { sqliteEventStoreConsumer } from '../../../../eventStore/consumers/sqliteEventStoreConsumer';
import type {
  SQLiteProjectorOptions,
  SQLiteReactorOptions,
} from '../../../../eventStore/consumers/sqliteProcessor';
import { createEventStoreSchema } from '../../../../eventStore/schema';
import {
  getSQLiteEventStore,
  type SQLiteEventStore,
  type SQLiteReadEventMetadata,
} from '../../../../eventStore/SQLiteEventStore';
import {
  sqlite3EventStoreDriver,
  type SQLite3EventStoreDriver,
  type SQLite3EventStoreOptions,
} from '../../../../sqlite3';
import { deleteSQLiteDatabaseFiles } from '../../testing/sqliteTestDatabase';

const withDeadline = { timeout: 30000 };

void describe('SQLite event store started consumer', () => {
  const testDatabasePath = path.dirname(fileURLToPath(import.meta.url));
  const fileName = path.resolve(testDatabasePath, `test.db`);

  let pool: SQLitePool<SQLite3Connection>;

  const config: SQLite3EventStoreOptions = {
    driver: sqlite3EventStoreDriver,
    schema: {
      autoMigration: 'None',
    },
    fileName,
  };

  let eventStore: SQLiteEventStore;

  const collectingProjection = (
    collected: GuestStayEvent[],
    projectionName: string,
  ): SQLiteProjectorOptions<GuestStayEvent>['projection'] => ({
    name: projectionName,
    canHandle: ['GuestCheckedIn', 'GuestCheckedOut'],
    handle: (events) => {
      collected.push(...events);
    },
  });

  beforeEach(() => {
    pool = sqlite3Pool({
      fileName,
      transactionOptions: {
        allowNestedTransactions: true,
      },
    });

    eventStore = getSQLiteEventStore({ ...config, pool });
    onTestFinished(async () => {
      await eventStore.close();
      await pool.close();
      deleteSQLiteDatabaseFiles(fileName);
    });
    return createEventStoreSchema({
      pool: sqlite3Pool({ fileName, serializer: JSONSerializer }),
    });
  });

  void describe('starting and closing resilience', () => {
    void it(
      'handles close being called while start is initializing without race condition',
      withDeadline,
      async () => {
        const iterations = 10;

        await eventStore.appendToStream(`testStream-${uuid()}`, [
          { type: 'TestEvent', data: {} },
        ]);

        await Promise.all(
          Array.from({ length: iterations }, async () => {
            const consumer = sqliteEventStoreConsumer({
              driver: sqlite3EventStoreDriver,
              fileName,
              pool,
            });

            consumer.reactor<GuestStayEvent>({
              processorId: uuid(),
              eachMessage: () => {},
            });

            void consumer.start();
            await consumer.close();
          }),
        );
      },
    );
  });

  void describe('consumer created by the event store', () => {
    void it(
      'catches up with events appended before it was created',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const streamName = `guestStay-${guestId}`;
        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];
        await eventStore.appendToStream(streamName, events);

        const projected: GuestStayEvent[] = [];

        // When
        await using consumer = eventStore.consumer({ scheduler });
        consumer.projector<GuestStayEvent>({
          processorId: uuid(),
          projection: collectingProjection(projected, `guestStays-${uuid()}`),
        });

        void consumer.start();
        await scheduler.advanceUntil(consumer.whenCaughtUp());

        // Then
        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored, projected);
      },
    );

    void it(
      'leaves the event store usable after the consumer was closed',
      withDeadline,
      async () => {
        // Given
        await using ownedStore = getSQLiteEventStore({
          driver: sqlite3EventStoreDriver,
          schema: { autoMigration: 'None' },
          fileName,
        });

        const guestId = uuid();
        const streamName = `guestStay-${guestId}`;

        const consumer = ownedStore.consumer({ scheduler: Scheduler.fixed() });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          eachMessage: () => {},
        });

        void consumer.start();
        await consumer.whenStarted();

        // When
        await ownedStore.appendToStream(streamName, [
          { type: 'GuestCheckedIn', data: { guestId } },
        ]);

        // Then
        const { events: read } =
          await ownedStore.readStream<GuestStayEvent>(streamName);
        assertThatArray(read).hasSize(1);

        // And closing the event store tears its own pool down
        await ownedStore.close();

        await assertThrowsAsync(() =>
          ownedStore.appendToStream(streamName, [
            { type: 'GuestCheckedOut', data: { guestId } },
          ]),
        );
      },
    );

    void it(
      'returns distinct consumers with separate checkpoints',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const first = eventStore.consumer({ scheduler });
        const second = eventStore.consumer({ scheduler });

        assertNotEqual(first.consumerId, second.consumerId);

        const firstResult: GuestStayEvent[] = [];
        const secondResult: GuestStayEvent[] = [];

        first.reactor<GuestStayEvent>({
          processorId: uuid(),
          eachMessage: (event) => {
            firstResult.push(event);
          },
        });
        second.reactor<GuestStayEvent>({
          processorId: uuid(),
          eachMessage: (event) => {
            secondResult.push(event);
          },
        });

        const guestId = uuid();
        const streamName = `guestStay-${guestId}`;
        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];

        let firstPromise: Promise<void> | undefined;
        onTestFinished(async () => {
          await first.close();
          await firstPromise;
          await second.close();
        });

        // When
        firstPromise = first.start();
        void second.start();
        await scheduler.advanceUntil(
          Promise.all([first.whenStarted(), second.whenStarted()]),
        );

        await eventStore.appendToStream(streamName, events);

        await scheduler.advanceUntil(
          Promise.all([first.whenCaughtUp(), second.whenCaughtUp()]),
        );

        // Then
        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored, firstResult);
        assertDeepEqual(stored, secondResult);

        // And closing the first one keeps the second one consuming
        await first.close();
        await firstPromise;
        firstPromise = undefined;

        const otherGuestId = uuid();
        const newEvents: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
        ];
        await eventStore.appendToStream(`guestStay-${otherGuestId}`, newEvents);

        await scheduler.advanceUntil(second.whenCaughtUp());

        const { events: newStored } =
          await eventStore.readStream<GuestStayEvent>(
            `guestStay-${otherGuestId}`,
          );
        assertDeepEqual([...stored, ...newStored], secondResult);
      },
    );
  });

  void describe('observability', () => {
    const given = ObservabilitySpec.for({ naming: EmmettTelemetryNaming });

    const appendGuestCheckedIn = () => {
      const guestId = uuid();
      return eventStore.appendToStream(`guestStay-${guestId}`, [
        { type: 'GuestCheckedIn', data: { guestId } },
      ]);
    };

    void it(
      'processor lifecycle logs and spans reach the configured observability',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const processorId = uuid();
        const { lastEventGlobalPosition } = await appendGuestCheckedIn();

        await given((observability) => {
          const consumer = sqliteEventStoreConsumer({
            scheduler,
            driver: sqlite3EventStoreDriver,
            fileName,
            observability,
          });
          consumer.reactor<GuestStayEvent>({
            processorId,
            stopAfter: (event) =>
              event.metadata.globalPosition === lastEventGlobalPosition,
            eachMessage: () => {},
          });
          return consumer;
        })
          .when((consumer) => scheduler.advanceUntil(consumer.start()))
          .then(({ spans }) => {
            spans
              .hasSingleSpanNamed(EmmettSpans.processor.start.operation)
              .hasParentSpanNamed(EmmettSpans.consumer.start.operation)
              .logged('info', 'emmett.processor.start.completed', {
                attributes: {
                  [EmmettAttributes.processor.id]: processorId,
                },
              });
            spans
              .hasSingleSpanNamed(EmmettSpans.processor.close.operation)
              .hasParentSpanNamed(EmmettSpans.consumer.stop.operation)
              .logged('info', 'emmett.processor.close.completed', {
                attributes: {
                  [EmmettAttributes.processor.id]: processorId,
                },
              });
          });
      },
    );

    void it(
      "a consumer created from an event store logs through the store's observability",
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const processorId = uuid();
        const { lastEventGlobalPosition } = await appendGuestCheckedIn();
        let storeWithOwnLogger: SQLiteEventStore | undefined;

        onTestFinished(() => storeWithOwnLogger?.close());

        await given((observability) => {
          storeWithOwnLogger = getSQLiteEventStore({
            ...config,
            pool,
            observability,
          });
          const consumer = storeWithOwnLogger.consumer({ scheduler });
          consumer.reactor<GuestStayEvent>({
            processorId,
            stopAfter: (event) =>
              event.metadata.globalPosition === lastEventGlobalPosition,
            eachMessage: () => {},
          });
          return consumer;
        })
          .when((consumer) => scheduler.advanceUntil(consumer.start()))
          .then(({ spans }) => {
            spans
              .hasSingleSpanNamed(EmmettSpans.processor.start.operation)
              .logged('info', 'emmett.processor.start.completed', {
                attributes: {
                  [EmmettAttributes.processor.id]: processorId,
                },
              });
            spans
              .hasSingleSpanNamed(EmmettSpans.processor.close.operation)
              .logged('info', 'emmett.processor.close.completed', {
                attributes: {
                  [EmmettAttributes.processor.id]: processorId,
                },
              });
          });
      },
    );

    void it(
      'a consumer with no observability configured logs nothing',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const { lastEventGlobalPosition } = await appendGuestCheckedIn();
        const outputs = [
          vi.spyOn(console, 'log').mockImplementation(() => {}),
          vi.spyOn(console, 'info').mockImplementation(() => {}),
          vi.spyOn(console, 'warn').mockImplementation(() => {}),
          vi.spyOn(console, 'error').mockImplementation(() => {}),
          vi.spyOn(console, 'debug').mockImplementation(() => {}),
          vi.spyOn(process.stdout, 'write').mockImplementation(() => true),
          vi.spyOn(process.stderr, 'write').mockImplementation(() => true),
        ];

        onTestFinished(() => outputs.forEach((o) => o.mockRestore()));

        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
        });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          stopAfter: (event) =>
            event.metadata.globalPosition === lastEventGlobalPosition,
          eachMessage: () => {},
        });

        await scheduler.advanceUntil(consumer.start());

        const calls = outputs.reduce((sum, o) => sum + o.mock.calls.length, 0);

        assertEqual(0, calls);
      },
    );
  });

  void describe('messaging destination', () => {
    const given = ObservabilitySpec.for({ naming: EmmettTelemetryNaming });
    const A = EmmettAttributes;
    const M = MessagingAttributes;
    const S = EmmettSpans;

    const appendGuests = (store: SQLiteEventStore, count: number) =>
      store.appendToStream<GuestStayEvent>(
        `guestStay-${uuid()}`,
        Array.from({ length: count }, () => ({
          type: 'GuestCheckedIn' as const,
          data: { guestId: uuid() },
        })),
      );

    void it(
      'records the messages table and the partition on the batch and message spans of a processor',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const { lastEventGlobalPosition } = await appendGuests(eventStore, 2);

        await given((observability) => {
          const consumer = sqliteEventStoreConsumer({
            scheduler,
            driver: sqlite3EventStoreDriver,
            fileName,
            observability: { ...observability, pollTracing: 'verbose' },
          });
          consumer.reactor<GuestStayEvent>({
            processorId: 'guest-summary',
            stopAfter: (event) =>
              event.metadata.globalPosition === lastEventGlobalPosition,
            eachMessage: () => {},
          });
          return consumer;
        })
          .when((consumer) => scheduler.advanceUntil(consumer.start()))
          .then(({ spans }) => {
            const destination = {
              [M.destination.name]: 'emt_messages',
              [M.destination.partition.id]: 'emt:default',
            };
            spans
              .hasSingleSpanNamed(
                `${S.processor.handle.operation} guest-summary`,
              )
              .hasAttributes(destination);
            spans
              .haveSpansNamed(
                `${S.processor.message.handle.operation} GuestCheckedIn`,
              )
              .hasCount(2)
              .haveAttributes(destination);
            spans
              .hasSingleSpanNamed(S.consumer.poll.operation, {
                attributes: { [A.consumer.poll.message.count]: 2 },
              })
              .hasAttributes(destination);
          });
      },
    );

    void it(
      'records the schema-prefixed messages table on the processor spans of a store with a schema',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        await using store = getSQLiteEventStore({
          driver: sqlite3EventStoreDriver,
          fileName,
          schema: {
            autoMigration: 'CreateOrUpdate',
            databaseSchemaName: 'events',
          },
        });

        const { lastEventGlobalPosition } = await appendGuests(store, 1);

        await given((observability) => {
          const consumer = store.consumer({ scheduler, observability });
          consumer.reactor<GuestStayEvent>({
            processorId: 'guest-summary',
            stopAfter: (event) =>
              event.metadata.globalPosition === lastEventGlobalPosition,
            eachMessage: () => {},
          });
          return consumer;
        })
          .when((consumer) => scheduler.advanceUntil(consumer.start()))
          .then(({ spans }) =>
            spans
              .hasSingleSpanNamed(
                `${S.processor.handle.operation} guest-summary`,
              )
              .hasAttributes({
                [M.destination.name]: 'events.emt_messages',
                [M.destination.partition.id]: 'emt:default',
              }),
          );
      },
    );
  });

  void describe('processor lag', () => {
    const given = ObservabilitySpec.for({ naming: EmmettTelemetryNaming });
    const lag = EmmettMetrics.processor.lag.count.name;
    const lagDuration = EmmettMetrics.processor.lag.duration.name;
    const appendedAt = new Date('2026-12-09T10:00:00Z');

    const appendGuests = async (count: number, store = eventStore) => {
      let last = bigIntProcessorCheckpoint(0n);
      for (let i = 0; i < count; i++) {
        const guestId = uuid();
        ({ lastEventGlobalPosition: last } = await store.appendToStream(
          `guestStay-${guestId}`,
          [{ type: 'GuestCheckedIn', data: { guestId } }],
        ));
      }
      return last;
    };

    const appendGuestAt = async (time: Date) => {
      await using clockedStore = getSQLiteEventStore({
        ...config,
        pool,
        clock: { now: () => time.getTime() },
      });
      return await appendGuests(1, clockedStore);
    };

    const pausedAt = (position: bigint) => {
      const reached = asyncAwaiter();
      const release = asyncAwaiter();
      return {
        reached: reached.wait,
        release: () => release.resolve(),
        eachMessage: async (
          event: RecordedMessage<GuestStayEvent, SQLiteReadEventMetadata>,
        ) => {
          if (
            event.metadata.globalPosition ===
            bigIntProcessorCheckpoint(position)
          ) {
            reached.resolve();
            await release.wait;
          }
        },
      };
    };

    void it(
      'counts the messages a processor still has to handle when metrics are collected',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const handling = pausedAt(4n);
        const handledUpTo = await appendGuests(3);

        await given((observability) => {
          const consumer = sqliteEventStoreConsumer({
            scheduler,
            driver: sqlite3EventStoreDriver,
            fileName,
            observability,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: 'guest-summary',
            eachMessage: handling.eachMessage,
          });
          return consumer;
        })
          .when(async (consumer, { meter }) => {
            void consumer.start();
            await scheduler.advanceUntil(consumer.whenProcessed(handledUpTo));
            await appendGuests(2);
            await scheduler.advanceUntil(handling.reached);
            await meter.collect();
            handling.release();
            await consumer.stop();
          })
          .then(({ metrics }) =>
            metrics
              .haveGaugeNamed(lag)
              .recordedValues([2])
              .hasAttributes({
                [EmmettAttributes.processor.id]: 'guest-summary',
              })
              .hasUnit('{message}'),
          );
      },
    );

    void it(
      'counts every message for a processor that has not handled a message yet',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const handling = pausedAt(1n);
        await appendGuests(5);

        await given((observability) => {
          const consumer = sqliteEventStoreConsumer({
            scheduler,
            driver: sqlite3EventStoreDriver,
            fileName,
            observability,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: 'guest-summary',
            eachMessage: handling.eachMessage,
          });
          return consumer;
        })
          .when(async (consumer, { meter }) => {
            void consumer.start();
            await scheduler.advanceUntil(handling.reached);
            await meter.collect();
            handling.release();
            await consumer.stop();
          })
          .then(({ metrics }) =>
            metrics.haveGaugeNamed(lag).recordedValues([5]),
          );
      },
    );

    void it(
      'records how long ago the last handled message was appended, by the processor clock',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const handling = pausedAt(2n);
        const handledUpTo = await appendGuestAt(appendedAt);

        await given((observability) => {
          const consumer = sqliteEventStoreConsumer({
            scheduler,
            driver: sqlite3EventStoreDriver,
            fileName,
            observability,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: 'guest-summary',
            clock: { now: () => appendedAt.getTime() + 30_000 },
            eachMessage: handling.eachMessage,
          });
          return consumer;
        })
          .when(async (consumer, { meter }) => {
            void consumer.start();
            await scheduler.advanceUntil(consumer.whenProcessed(handledUpTo));
            await appendGuests(2);
            await scheduler.advanceUntil(handling.reached);
            await meter.collect();
            handling.release();
            await consumer.stop();
          })
          .then(({ metrics }) =>
            metrics
              .haveGaugeNamed(lagDuration)
              .recordedValues([30])
              .hasAttributes({
                [EmmettAttributes.processor.id]: 'guest-summary',
              })
              .hasUnit('s'),
          );
      },
    );

    void it(
      'forwards the store clock to consumers even when clock is undefined and lets consumer options override it',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const handledUpTo = await appendGuestAt(appendedAt);
        await using clockedStore = getSQLiteEventStore({
          ...config,
          clock: { now: () => appendedAt.getTime() + 30_000 },
        });

        const inheritedHandling = pausedAt(2n);
        await given((observability) => {
          const consumer = clockedStore.consumer({
            scheduler,
            observability,
            clock: undefined,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: 'inherited-clock',
            eachMessage: inheritedHandling.eachMessage,
          });
          return consumer;
        })
          .when(async (consumer, { meter }) => {
            void consumer.start();
            await scheduler.advanceUntil(consumer.whenProcessed(handledUpTo));
            await appendGuestAt(appendedAt);
            await scheduler.advanceUntil(inheritedHandling.reached);
            await meter.collect();
            inheritedHandling.release();
            await consumer.stop();
          })
          .then(({ metrics }) =>
            metrics
              .haveGaugeNamed(lagDuration)
              .recordedValues([30])
              .hasAttributes({
                [EmmettAttributes.processor.id]: 'inherited-clock',
              })
              .hasUnit('s'),
          );

        const overrideHandling = pausedAt(3n);
        await given((observability) => {
          const consumer = clockedStore.consumer({
            scheduler,
            observability,
            clock: { now: () => appendedAt.getTime() + 45_000 },
          });
          consumer.reactor<GuestStayEvent>({
            processorId: 'override-clock',
            eachMessage: overrideHandling.eachMessage,
          });
          return consumer;
        })
          .when(async (consumer, { meter }) => {
            void consumer.start();
            await scheduler.advanceUntil(
              consumer.whenProcessed(bigIntProcessorCheckpoint(2n)),
            );
            await appendGuestAt(appendedAt);
            await scheduler.advanceUntil(overrideHandling.reached);
            await meter.collect();
            overrideHandling.release();
            await consumer.stop();
          })
          .then(({ metrics }) =>
            metrics
              .haveGaugeNamed(lagDuration)
              .recordedValues([45])
              .hasAttributes({
                [EmmettAttributes.processor.id]: 'override-clock',
              })
              .hasUnit('s'),
          );
      },
    );

    void it(
      'forwards the consumer clock to the fallback messageStore on a standalone consumer',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const consumerTime = new Date('2026-12-09T12:00:00Z');
        const outputStream = `audit-${uuid()}`;
        const triggerPosition = await appendGuestAt(appendedAt);
        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
          clock: { now: () => consumerTime.getTime() },
        });
        consumer.reactor<GuestStayEvent>({
          processorId: 'audit-writer',
          eachMessage: async (message, { session }) => {
            if (message.type !== 'GuestCheckedIn') return;
            await session.messageStore.appendToStream(outputStream, [
              {
                type: 'GuestCheckedOut',
                data: { guestId: message.data.guestId },
              },
            ]);
          },
        });

        void consumer.start();

        await scheduler.advanceUntil(consumer.whenProcessed(triggerPosition));

        const { events } = await eventStore.readStream(outputStream);
        assertDeepEqual(
          [consumerTime],
          events.map((event) => event.metadata.timestamp),
        );
      },
    );
  });

  void describe('eachMessage', () => {
    void it(
      'handles all events appended to event store BEFORE processor was started',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const streamName = `guestStay-${guestId}`;
        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];
        const appendResult = await eventStore.appendToStream(
          streamName,
          events,
        );
        const result: GuestStayEvent[] = [];

        // When
        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
        });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          stopAfter: (event) =>
            event.metadata.globalPosition ===
            appendResult.lastEventGlobalPosition,
          eachMessage: (event) => {
            result.push(event);
          },
        });

        await scheduler.advanceUntil(consumer.start());
        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored, result);
      },
    );

    void it(
      'handles all events appended to event store AFTER processor was started',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given

        const result: GuestStayEvent[] = [];

        // When
        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
        });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          eachMessage: (event) => {
            result.push(event);
          },
        });

        const guestId = uuid();
        const streamName = `guestStay-${guestId}`;
        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored, result);
      },
    );

    void it(
      'handles ONLY events AFTER provided global position',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const otherGuestId = uuid();
        const streamName = `guestStay-${guestId}`;

        const initialEvents: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];
        const { lastEventGlobalPosition: startPosition } =
          await eventStore.appendToStream(streamName, initialEvents);

        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
        ];

        const result: GuestStayEvent[] = [];

        // When
        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
        });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          startFrom: {
            lastCheckpoint: startPosition,
          },
          eachMessage: (event) => {
            result.push(event);
          },
        });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored.slice(initialEvents.length), result);
      },
    );

    void it(
      'handles all events when CURRENT position is NOT stored',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const otherGuestId = uuid();
        const streamName = `guestStay-${guestId}`;

        const initialEvents: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];

        await eventStore.appendToStream(streamName, initialEvents);

        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
        ];

        const result: GuestStayEvent[] = [];

        // When
        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
        });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          startFrom: 'CURRENT',
          eachMessage: (event) => {
            result.push(event);
          },
        });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored, result);
      },
    );

    void describe('startFrom END across processors in one consumer', () => {
      void it(
        'does not flood END processor when mixed with BEGINNING processor in one consumer',
        withDeadline,
        async () => {
          const scheduler = Scheduler.fixed();
          // Given
          const guestId = uuid();
          const otherGuestId = uuid();
          const streamName = `guestStay-${guestId}`;

          const initialEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId } },
            { type: 'GuestCheckedOut', data: { guestId } },
          ];
          await eventStore.appendToStream(streamName, initialEvents);

          const newEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
            { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
          ];

          const fromBeginning: GuestStayEvent[] = [];
          const fromEnd: GuestStayEvent[] = [];

          // When
          await using consumer = sqliteEventStoreConsumer({
            scheduler,
            driver: sqlite3EventStoreDriver,
            fileName,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'BEGINNING',
            eachMessage: (event) => {
              fromBeginning.push(event);
            },
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'END',
            eachMessage: (event) => {
              fromEnd.push(event);
            },
          });

          void consumer.start();
          await consumer.whenStarted();

          await eventStore.appendToStream(streamName, newEvents);

          await scheduler.advanceUntil(consumer.whenCaughtUp());

          // Then the BEGINNING processor sees the whole history,
          // while the END processor sees only messages appended after start
          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          assertDeepEqual(stored, fromBeginning);
          assertDeepEqual(stored.slice(initialEvents.length), fromEnd);
        },
      );

      void it(
        'resumes a checkpointed projection from its checkpoint while an END reactor sees only new events',
        withDeadline,
        async () => {
          const scheduler = Scheduler.fixed();
          const guestId = uuid();
          const otherGuestId = uuid();
          const streamName = `guestStay-${guestId}`;

          const initialEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId } },
            { type: 'GuestCheckedOut', data: { guestId } },
          ];
          const { lastEventGlobalPosition: resumeCheckpoint } =
            await eventStore.appendToStream(streamName, initialEvents);

          const backlogEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
            { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
          ];
          await eventStore.appendToStream(streamName, backlogEvents);

          const newEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId } },
            { type: 'GuestCheckedOut', data: { guestId } },
          ];

          const fromResuming: GuestStayEvent[] = [];
          const fromEnd: GuestStayEvent[] = [];

          await using consumer = sqliteEventStoreConsumer({
            scheduler,
            driver: sqlite3EventStoreDriver,
            fileName,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: { lastCheckpoint: resumeCheckpoint },
            eachMessage: (event) => {
              fromResuming.push(event);
            },
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'END',
            eachMessage: (event) => {
              fromEnd.push(event);
            },
          });

          void consumer.start();
          await consumer.whenStarted();

          await eventStore.appendToStream(streamName, newEvents);

          await scheduler.advanceUntil(consumer.whenCaughtUp());

          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          assertDeepEqual(stored.slice(initialEvents.length), fromResuming);
          assertDeepEqual(
            stored.slice(initialEvents.length + backlogEvents.length),
            fromEnd,
          );
        },
      );

      void it(
        'multiple END reactors in one consumer each handle only new events',
        withDeadline,
        async () => {
          const scheduler = Scheduler.fixed();
          const guestId = uuid();
          const otherGuestId = uuid();
          const streamName = `guestStay-${guestId}`;

          await eventStore.appendToStream(streamName, [
            { type: 'GuestCheckedIn', data: { guestId } },
            { type: 'GuestCheckedOut', data: { guestId } },
          ]);

          const newEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
            { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
          ];

          const firstEnd: GuestStayEvent[] = [];
          const secondEnd: GuestStayEvent[] = [];

          await using consumer = sqliteEventStoreConsumer({
            scheduler,
            driver: sqlite3EventStoreDriver,
            fileName,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'END',
            eachMessage: (event) => {
              firstEnd.push(event);
            },
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'END',
            eachMessage: (event) => {
              secondEnd.push(event);
            },
          });

          void consumer.start();
          await consumer.whenStarted();

          await eventStore.appendToStream(streamName, newEvents);

          await scheduler.advanceUntil(consumer.whenCaughtUp());

          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          assertDeepEqual(stored.slice(-newEvents.length), firstEnd);
          assertDeepEqual(stored.slice(-newEvents.length), secondEnd);
        },
      );
    });

    void it(
      'delivers all events appended after starting from END as the stream grows',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const guestId = uuid();
        const otherGuestId = uuid();
        const streamName = `guestStay-${guestId}`;

        await eventStore.appendToStream(streamName, [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ]);

        const firstAppend: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
        ];
        const secondAppend: GuestStayEvent[] = [
          { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
        ];

        const fromEnd: GuestStayEvent[] = [];

        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
        });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          startFrom: 'END',
          eachMessage: (event) => {
            fromEnd.push(event);
          },
        });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, firstAppend);
        await eventStore.appendToStream(streamName, secondAppend);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(
          stored.slice(-(firstAppend.length + secondAppend.length)),
          fromEnd,
        );
      },
    );

    (['BEGINNING', 'END'] as const).forEach((startFrom) => {
      void it(
        `does not persist a reactor checkpoint across a restart when checkpoints are DISABLED (startFrom ${startFrom})`,
        withDeadline,
        async () => {
          const scheduler = Scheduler.fixed();
          const guestId = uuid();
          const otherGuestId = uuid();
          const thirdGuestId = uuid();
          const streamName = `guestStay-${guestId}`;
          const processorId = uuid();

          const initialEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId } },
            { type: 'GuestCheckedOut', data: { guestId } },
          ];
          await eventStore.appendToStream(streamName, initialEvents);

          const firstNewEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
            { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
          ];
          const secondNewEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId: thirdGuestId } },
            { type: 'GuestCheckedOut', data: { guestId: thirdGuestId } },
          ];

          const firstRun: GuestStayEvent[] = [];
          const secondRun: GuestStayEvent[] = [];

          await using firstConsumer = sqliteEventStoreConsumer({
            scheduler,
            driver: sqlite3EventStoreDriver,
            fileName,
          });
          firstConsumer.reactor<GuestStayEvent>({
            processorId,
            startFrom,
            checkpoints: 'DISABLED',
            eachMessage: (event) => {
              firstRun.push(event);
            },
          });

          void firstConsumer.start();
          await firstConsumer.whenStarted();
          await eventStore.appendToStream(streamName, firstNewEvents);
          await scheduler.advanceUntil(firstConsumer.whenCaughtUp());

          await firstConsumer.close();

          await using secondConsumer = sqliteEventStoreConsumer({
            scheduler,
            driver: sqlite3EventStoreDriver,
            fileName,
          });
          secondConsumer.reactor<GuestStayEvent>({
            processorId,
            startFrom,
            checkpoints: 'DISABLED',
            eachMessage: (event) => {
              secondRun.push(event);
            },
          });

          void secondConsumer.start();
          await secondConsumer.whenStarted();
          await eventStore.appendToStream(streamName, secondNewEvents);
          await scheduler.advanceUntil(secondConsumer.whenCaughtUp());

          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          const firstRunEnd = initialEvents.length + firstNewEvents.length;
          const expectedFirstRun =
            startFrom === 'BEGINNING'
              ? stored.slice(0, firstRunEnd)
              : stored.slice(initialEvents.length, firstRunEnd);
          const expectedSecondRun =
            startFrom === 'BEGINNING' ? stored : stored.slice(firstRunEnd);

          assertDeepEqual(expectedFirstRun, firstRun);
          assertDeepEqual(expectedSecondRun, secondRun);
        },
      );

      void it(
        `does not persist a projector checkpoint across a restart when checkpoints are DISABLED (startFrom ${startFrom})`,
        withDeadline,
        async () => {
          const scheduler = Scheduler.fixed();
          const guestId = uuid();
          const otherGuestId = uuid();
          const thirdGuestId = uuid();
          const streamName = `guestStay-${guestId}`;
          const processorId = uuid();
          const projectionName = `guestStays-${uuid()}`;

          const initialEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId } },
            { type: 'GuestCheckedOut', data: { guestId } },
          ];
          await eventStore.appendToStream(streamName, initialEvents);

          const firstNewEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
            { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
          ];
          const secondNewEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId: thirdGuestId } },
            { type: 'GuestCheckedOut', data: { guestId: thirdGuestId } },
          ];

          const firstRun: GuestStayEvent[] = [];
          const secondRun: GuestStayEvent[] = [];

          await using firstConsumer = sqliteEventStoreConsumer({
            scheduler,
            driver: sqlite3EventStoreDriver,
            fileName,
          });
          firstConsumer.projector<GuestStayEvent>({
            processorId,
            startFrom,
            checkpoints: 'DISABLED',
            projection: collectingProjection(firstRun, projectionName),
          });

          void firstConsumer.start();
          await firstConsumer.whenStarted();
          await eventStore.appendToStream(streamName, firstNewEvents);
          await scheduler.advanceUntil(firstConsumer.whenCaughtUp());

          await firstConsumer.close();

          await using secondConsumer = sqliteEventStoreConsumer({
            scheduler,
            driver: sqlite3EventStoreDriver,
            fileName,
          });
          secondConsumer.projector<GuestStayEvent>({
            processorId,
            startFrom,
            checkpoints: 'DISABLED',
            projection: collectingProjection(secondRun, projectionName),
          });

          void secondConsumer.start();
          await secondConsumer.whenStarted();
          await eventStore.appendToStream(streamName, secondNewEvents);
          await scheduler.advanceUntil(secondConsumer.whenCaughtUp());

          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          const firstRunEnd = initialEvents.length + firstNewEvents.length;
          const expectedFirstRun =
            startFrom === 'BEGINNING'
              ? stored.slice(0, firstRunEnd)
              : stored.slice(initialEvents.length, firstRunEnd);
          const expectedSecondRun =
            startFrom === 'BEGINNING' ? stored : stored.slice(firstRunEnd);

          assertDeepEqual(expectedFirstRun, firstRun);
          assertDeepEqual(expectedSecondRun, secondRun);
        },
      );
    });

    void it(
      'handles only new events when CURRENT position is stored for restarted consumer',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const otherGuestId = uuid();
        const streamName = `guestStay-${guestId}`;

        const initialEvents: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];
        const { lastEventGlobalPosition: startPosition } =
          await eventStore.appendToStream(streamName, initialEvents);

        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
        ];

        let result: GuestStayEvent[] = [];

        // When
        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
        });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          startFrom: 'CURRENT',
          stopAfter: (event) => event.metadata.globalPosition === startPosition,
          eachMessage: (event) => {
            result.push(event);
          },
        });

        await scheduler.advanceUntil(consumer.start());
        await consumer.stop();

        result = [];

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored.slice(initialEvents.length), result);
      },
    );

    void it(
      'handles only new events when CURRENT position is stored for a new consumer',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const otherGuestId = uuid();
        const streamName = `guestStay-${guestId}`;

        const initialEvents: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];
        const { lastEventGlobalPosition: startPosition } =
          await eventStore.appendToStream(streamName, initialEvents);

        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
        ];

        let result: GuestStayEvent[] = [];

        const processorOptions: SQLiteReactorOptions<
          GuestStayEvent,
          GuestStayEvent,
          SQLite3EventStoreDriver
        > = {
          processorId: uuid(),
          startFrom: 'CURRENT',
          stopAfter: (event) => event.metadata.globalPosition === startPosition,
          eachMessage: (event) => {
            result.push(event);
          },
        };

        // When
        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
        });

        consumer.reactor<GuestStayEvent>(processorOptions);

        await scheduler.advanceUntil(consumer.start());

        await consumer.close();

        result = [];

        await using newConsumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
        });
        newConsumer.reactor<GuestStayEvent>(processorOptions);

        void newConsumer.start();
        await newConsumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await scheduler.advanceUntil(newConsumer.whenCaughtUp());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored.slice(initialEvents.length), result);
      },
    );

    void it(
      'handles only new events when startFrom END is specified',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const otherGuestId = uuid();
        const streamName = `guestStay-${guestId}`;

        const initialEvents: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];
        await eventStore.appendToStream(streamName, initialEvents);

        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
        ];

        const result: GuestStayEvent[] = [];

        // When
        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
        });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          startFrom: 'END',
          eachMessage: (event) => {
            result.push(event);
          },
        });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored.slice(initialEvents.length), result);
      },
    );

    void it(
      'handles events on empty store when startFrom END is specified',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const streamName = `guestStay-${guestId}`;

        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];

        const result: GuestStayEvent[] = [];

        // When
        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
        });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          startFrom: 'END',
          eachMessage: (event) => {
            result.push(event);
          },
        });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored, result);
      },
    );

    void it(
      'restarted END consumer resumes from last checkpoint',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const otherGuestId = uuid();
        const thirdGuestId = uuid();
        const streamName = `guestStay-${guestId}`;

        const initialEvents: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];
        await eventStore.appendToStream(streamName, initialEvents);

        const firstBatch: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
        ];

        let result: GuestStayEvent[] = [];

        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
        });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          startFrom: 'END',
          eachMessage: (event) => {
            result.push(event);
          },
        });

        // Run 1: process first batch appended after END start
        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, firstBatch);
        await scheduler.advanceUntil(consumer.whenCaughtUp());
        await consumer.stop();

        // Run 2: restart and process second batch only
        result = [];

        const secondBatch: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: thirdGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: thirdGuestId } },
        ];

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, secondBatch);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(
          stored.slice(initialEvents.length + firstBatch.length),
          result,
        );
      },
    );

    void it(
      'restarted END consumer handles events appended while stopped',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const otherGuestId = uuid();
        const thirdGuestId = uuid();
        const streamName = `guestStay-${guestId}`;

        const initialEvents: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];
        await eventStore.appendToStream(streamName, initialEvents);

        const firstBatch: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
        ];

        let result: GuestStayEvent[] = [];

        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
        });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          startFrom: 'END',
          eachMessage: (event) => {
            result.push(event);
          },
        });

        // Run 1: process first batch appended after END start
        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, firstBatch);
        await scheduler.advanceUntil(consumer.whenCaughtUp());
        const { events: storedAfterFirstRun } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(
          storedAfterFirstRun.slice(initialEvents.length),
          result,
        );
        await consumer.stop();

        // Run 2: process events appended while stopped
        result = [];

        const secondBatch: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: thirdGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: thirdGuestId } },
        ];

        await eventStore.appendToStream(streamName, secondBatch);

        void consumer.start();
        await consumer.whenStarted();

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(
          stored.slice(initialEvents.length + firstBatch.length),
          result,
        );
      },
    );

    void it.each([{ version: 1 }, { version: 2 }])(
      'recreated END consumer handles events appended while stopped and after restart (version $version)',
      withDeadline,
      async ({ version }) => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const otherGuestId = uuid();
        const thirdGuestId = uuid();
        const streamName = `guestStay-${guestId}`;

        const initialEvents: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];
        await eventStore.appendToStream(streamName, initialEvents);

        const firstBatch: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
        ];

        let result: GuestStayEvent[] = [];

        const reactorDefinition: SQLiteReactorOptions<
          GuestStayEvent,
          GuestStayEvent,
          SQLite3EventStoreDriver
        > = {
          processorId: uuid(),
          startFrom: 'END',
          version,
          eachMessage: (event) => {
            result.push(event);
          },
        };

        await using firstConsumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
        });
        firstConsumer.reactor<GuestStayEvent>(reactorDefinition);

        // Run 1: process first batch appended after END start
        void firstConsumer.start();

        await firstConsumer.whenStarted();

        await eventStore.appendToStream(streamName, firstBatch);
        await scheduler.advanceUntil(firstConsumer.whenCaughtUp());
        const { events: storedAfterFirstRun } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(
          storedAfterFirstRun.slice(initialEvents.length),
          result,
        );

        await firstConsumer.close();

        // Run 2: process events appended while stopped
        await using secondConsumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
        });
        secondConsumer.reactor<GuestStayEvent>(reactorDefinition);
        result = [];

        const secondBatch: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: thirdGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: thirdGuestId } },
        ];

        const liveGuestId = uuid();
        const liveBatch: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: liveGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: liveGuestId } },
        ];

        await eventStore.appendToStream(streamName, secondBatch);

        void secondConsumer.start();
        await secondConsumer.whenStarted();

        await eventStore.appendToStream(streamName, liveBatch);
        await scheduler.advanceUntil(secondConsumer.whenCaughtUp());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(
          stored.slice(initialEvents.length + firstBatch.length),
          result,
        );
      },
    );

    void it(
      'new consumer with same processorId resumes despite startFrom BEGINNING after graceful stop',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const processorId = uuid();
        const guestId = uuid();
        const streamName = `guestStay-${guestId}`;

        const { lastEventGlobalPosition } = await eventStore.appendToStream(
          streamName,
          [{ type: 'GuestCheckedIn', data: { guestId } }],
        );

        await using consumer1 = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
        });
        consumer1.reactor<GuestStayEvent>({
          processorId,
          startFrom: 'BEGINNING',
          stopAfter: (event) =>
            event.metadata.globalPosition === lastEventGlobalPosition,
          eachMessage: () => {},
        });

        await scheduler.advanceUntil(consumer1.start());

        await consumer1.close();

        const nextEvent: GuestStayEvent = {
          type: 'GuestCheckedOut',
          data: { guestId },
        };
        const { lastEventGlobalPosition: nextPosition } =
          await eventStore.appendToStream(streamName, [nextEvent]);
        const result: GuestStayEvent[] = [];

        await using consumer2 = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
        });
        consumer2.reactor<GuestStayEvent>({
          processorId,
          startFrom: 'BEGINNING',
          stopAfter: (event) => event.metadata.globalPosition === nextPosition,
          eachMessage: (event) => {
            result.push(event);
          },
        });

        await scheduler.advanceUntil(consumer2.start());
        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored.slice(1), result);
      },
    );

    void it(
      'handles concurrent writes with multiple processors without SQLITE_BUSY errors',
      { timeout: 60000 },
      async () => {
        // Given
        const concurrentStreams = 1000;
        const expectedCount = concurrentStreams * 2;
        const projectionResult: GuestStayEvent[] = [];
        const forwarderResult: GuestStayEvent[] = [];

        const scheduler = Scheduler.fixed();
        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
          pool,
        });

        const guestIds = Array.from({ length: concurrentStreams }, () =>
          uuid(),
        );

        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          eachMessage: (event) => {
            if (guestIds.includes(event.data.guestId)) {
              projectionResult.push(event);
            }
          },
        });

        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          eachMessage: (event) => {
            if (guestIds.includes(event.data.guestId)) {
              forwarderResult.push(event);
            }
          },
        });

        void consumer.start();
        await consumer.whenStarted();

        await Promise.all(
          guestIds.map((guestId) =>
            eventStore
              .appendToStream(`guestStay-${guestId}`, [
                { type: 'GuestCheckedIn', data: { guestId } },
                { type: 'GuestCheckedOut', data: { guestId } },
              ])
              .catch(() => undefined),
          ),
        );

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        // Then
        assertThatArray(projectionResult).hasSize(expectedCount);
        assertThatArray(forwarderResult).hasSize(expectedCount);
      },
    );
  });
});

type GuestCheckedIn = Event<'GuestCheckedIn', { guestId: string }>;
type GuestCheckedOut = Event<'GuestCheckedOut', { guestId: string }>;

type GuestStayEvent = GuestCheckedIn | GuestCheckedOut;
