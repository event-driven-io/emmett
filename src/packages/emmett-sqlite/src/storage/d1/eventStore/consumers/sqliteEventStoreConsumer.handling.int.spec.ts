import type { D1Database } from '@cloudflare/workers-types';
import { JSONSerializer } from '@event-driven-io/dumbo';
import {
  d1Pool,
  type D1ConnectionPool,
} from '@event-driven-io/dumbo/cloudflare';
import {
  assertDeepEqual,
  assertNotEqual,
  assertThatArray,
  assertThrowsAsync,
  type Event,
  Scheduler,
} from '@event-driven-io/emmett';
import { Miniflare } from 'miniflare';
import { v4 as uuid } from 'uuid';
import { beforeEach, describe, it, onTestFinished } from 'vitest';
import {
  d1EventStoreDriver,
  type D1EventStoreDriver,
  type D1EventStoreOptions,
} from '../..';
import { sqliteEventStoreConsumer } from '../../../../eventStore/consumers/sqliteEventStoreConsumer';
import type {
  SQLiteProjectorOptions,
  SQLiteReactorOptions,
} from '../../../../eventStore/consumers/sqliteProcessor';
import { createEventStoreSchema } from '../../../../eventStore/schema';
import {
  getSQLiteEventStore,
  type SQLiteEventStore,
} from '../../../../eventStore/SQLiteEventStore';

const withDeadline = { timeout: 30000 };

void describe('SQLite event store started consumer', () => {
  let mf: Miniflare;
  let database: D1Database;
  let pool: D1ConnectionPool;
  let config: D1EventStoreOptions;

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

  beforeEach(async () => {
    mf = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } }',
      d1Databases: { DB: 'test-db-id' },
    });
    database = await mf.getD1Database('DB');
    pool = d1Pool({
      database,
      transactionOptions: {
        allowNestedTransactions: true,
        mode: 'session_based',
      },
    });
    config = {
      driver: d1EventStoreDriver,
      schema: {
        autoMigration: 'None',
      },
      database,
    };

    eventStore = getSQLiteEventStore({ ...config, pool });
    onTestFinished(async () => {
      await eventStore.close();
      await pool.close();
      await mf.dispose();
    });
    return createEventStoreSchema({
      pool: d1Pool({
        database,
        serialization: { serializer: JSONSerializer },
        transactionOptions: { mode: 'session_based' },
      }),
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
              driver: d1EventStoreDriver,
              database,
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
          driver: d1EventStoreDriver,
          schema: { autoMigration: 'None' },
          database,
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
          driver: d1EventStoreDriver,
          database,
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
          driver: d1EventStoreDriver,
          database,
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
          driver: d1EventStoreDriver,
          database,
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
          driver: d1EventStoreDriver,
          database,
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
            driver: d1EventStoreDriver,
            database,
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
            driver: d1EventStoreDriver,
            database,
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
            driver: d1EventStoreDriver,
            database,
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
          driver: d1EventStoreDriver,
          database,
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
            driver: d1EventStoreDriver,
            database,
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
            driver: d1EventStoreDriver,
            database,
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
            driver: d1EventStoreDriver,
            database,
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
            driver: d1EventStoreDriver,
            database,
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
          driver: d1EventStoreDriver,
          database,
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
          D1EventStoreDriver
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
          driver: d1EventStoreDriver,
          database,
        });

        consumer.reactor<GuestStayEvent>(processorOptions);

        await scheduler.advanceUntil(consumer.start());

        await consumer.close();

        result = [];

        await using newConsumer = sqliteEventStoreConsumer({
          scheduler,
          driver: d1EventStoreDriver,
          database,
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
          driver: d1EventStoreDriver,
          database,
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
          driver: d1EventStoreDriver,
          database,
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
          driver: d1EventStoreDriver,
          database,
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
      'handles concurrent writes with multiple processors without SQLITE_BUSY errors',
      { timeout: 60000 },
      async () => {
        // Given
        const concurrentStreams = 100;
        const expectedCount = concurrentStreams * 2;
        const projectionResult: GuestStayEvent[] = [];
        const forwarderResult: GuestStayEvent[] = [];

        const scheduler = Scheduler.fixed();
        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: d1EventStoreDriver,
          database,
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
