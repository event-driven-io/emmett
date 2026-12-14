import { EmmettTelemetryNaming } from '@event-driven-io/emmett';
import {
  ObservabilitySpec,
  type CollectingMeter,
} from '@event-driven-io/almanac';
import { dumbo, SQL, type Dumbo } from '@event-driven-io/dumbo';
import { pgDumboDriver, type PgConnection } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertEqual,
  assertThrowsAsync,
  assertTrue,
  asyncAwaiter,
  defaultTag,
  EmmettAttributes,
  EmmettError,
  EmmettMetrics,
  EmmettSpans,
  getCheckpoint,
  getProjectorId,
  MessagingAttributes,
  NoRetries,
  unknownTag,
  type Event,
  type RecordedMessage,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, it, vi } from 'vitest';
import { pgEventStoreDriver } from '../../pg';
import {
  isolatedPostgreSQLDatabase,
  postgreSQLConnectionModes,
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../../testing/postgreSQLTestDatabase';
import {
  getPostgreSQLEventStore,
  type PostgresEventStore,
} from '../postgreSQLEventStore';
import { postgreSQLProcessorLock } from '../projections';
import {
  appendToStream,
  PostgreSQLEventStoreCheckpoint,
  storeProcessorCheckpoint,
} from '../schema';
import { postgreSQLMessageSource } from './messageSource';
import { postgreSQLEventStoreConsumer } from './postgreSQLEventStoreConsumer';
import {
  postgreSQLReactor,
  type PostgreSQLProjectorOptions,
  type PostgreSQLReactorOptions,
} from './postgreSQLProcessor';

const withDeadline = { timeout: 30000 };

void describe.each(postgreSQLConnectionModes)(
  'PostgreSQL event store started consumer (%s)',
  (mode) => {
    let database: PostgreSQLTestDatabase;
    let connectionString: string;
    let eventStore: PostgresEventStore;
    let pool: Dumbo;

    const collectingProjection = (
      collected: GuestStayEvent[],
      projectionName: string,
    ): PostgreSQLProjectorOptions<GuestStayEvent>['projection'] => ({
      name: projectionName,
      canHandle: ['GuestCheckedIn', 'GuestCheckedOut'],
      handle: (events) => {
        collected.push(...events);
      },
    });

    beforeAll(async () => {
      database = await sharedPostgreSQLDatabase(mode);
      connectionString = database.connectionString;
      eventStore = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
      });
      await eventStore.schema.migrate();
      pool = dumbo({
        connectionString,
        driver: pgDumboDriver,
        transactionOptions: {
          allowNestedTransactions: true,
        },
      });
    });

    beforeEach(async () => {
      await eventStore.schema.dangerous.truncate({
        resetSequences: true,
        truncateProjections: true,
      });
    });

    afterAll(async () => {
      try {
        await pool?.close();
        await eventStore?.close();
        await database?.close();
      } catch (error) {
        console.log(error);
      }
    });

    void describe('eachMessage', () => {
      void it(
        'handles all events appended to event store BEFORE reactor was started',
        withDeadline,
        async () => {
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
          const consumer = postgreSQLEventStoreConsumer({
            connectionString,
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

          try {
            await consumer.start();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(result, stored);
          } finally {
            await consumer.close();
          }
        },
      );

      void it(
        'handles all events appended to event store AFTER reactor was started',
        withDeadline,
        async () => {
          // Given

          const result: GuestStayEvent[] = [];

          // When
          const consumer = postgreSQLEventStoreConsumer({
            connectionString,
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

          let consumerPromise: Promise<void> | undefined;
          try {
            consumerPromise = consumer.start();
            await consumer.whenStarted();

            await eventStore.appendToStream(streamName, events);

            await consumer.whenCaughtUp();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(result, stored);
          } finally {
            await consumer.close();
            await consumerPromise;
          }
        },
      );

      void it(
        'handles ONLY events AFTER provided global position',
        withDeadline,
        async () => {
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
          const consumer = postgreSQLEventStoreConsumer({
            connectionString,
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

          let consumerPromise: Promise<void> | undefined;
          try {
            consumerPromise = consumer.start();
            await consumer.whenStarted();

            await eventStore.appendToStream(streamName, events);

            await consumer.whenCaughtUp();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(result, stored.slice(initialEvents.length));
          } finally {
            await consumer.close();
            await consumerPromise;
          }
        },
      );

      void it(
        'handles all events when CURRENT position is NOT stored',
        withDeadline,
        async () => {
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
          const consumer = postgreSQLEventStoreConsumer({
            connectionString,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'CURRENT',
            eachMessage: (event) => {
              result.push(event);
            },
          });

          let consumerPromise: Promise<void> | undefined;
          try {
            consumerPromise = consumer.start();
            await consumer.whenStarted();

            await eventStore.appendToStream(streamName, events);

            await consumer.whenCaughtUp();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(result, stored);
          } finally {
            await consumer.close();
            await consumerPromise;
          }
        },
      );

      void it(
        'handles only new events when CURRENT position is stored for restarted consumer',
        withDeadline,
        async () => {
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
          const consumer = postgreSQLEventStoreConsumer({
            connectionString,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'CURRENT',
            stopAfter: (event) =>
              event.metadata.globalPosition === startPosition,
            eachMessage: (event) => {
              result.push(event);
            },
          });

          await consumer.start();
          await consumer.stop();

          result = [];

          let consumerPromise: Promise<void> | undefined;
          try {
            consumerPromise = consumer.start();
            await consumer.whenStarted();

            await eventStore.appendToStream(streamName, events);

            await consumer.whenCaughtUp();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(result, stored.slice(initialEvents.length));
          } finally {
            await consumer.close();
            await consumerPromise;
          }
        },
      );

      void it(
        'handles only new events when CURRENT position is stored for a new consumer',
        withDeadline,
        async () => {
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

          const processorOptions: PostgreSQLReactorOptions<GuestStayEvent> = {
            processorId: uuid(),
            startFrom: 'CURRENT',
            stopAfter: (event) =>
              event.metadata.globalPosition === startPosition,
            eachMessage: (event) => {
              result.push(event);
            },
          };

          // When
          const consumer = postgreSQLEventStoreConsumer({
            connectionString,
          });
          try {
            consumer.reactor<GuestStayEvent>(processorOptions);

            await consumer.start();
          } finally {
            await consumer.close();
          }

          result = [];

          const newConsumer = postgreSQLEventStoreConsumer({
            connectionString,
          });
          newConsumer.reactor<GuestStayEvent>(processorOptions);

          let consumerPromise: Promise<void> | undefined;
          try {
            consumerPromise = newConsumer.start();
            await newConsumer.whenStarted();

            await eventStore.appendToStream(streamName, events);

            await newConsumer.whenCaughtUp();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(result, stored.slice(initialEvents.length));
          } finally {
            await newConsumer.close();
            await consumerPromise;
          }
        },
      );

      void it(
        'handles only new events when startFrom END is specified',
        withDeadline,
        async () => {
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
          const consumer = postgreSQLEventStoreConsumer({
            connectionString,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'END',
            eachMessage: (event) => {
              result.push(event);
            },
          });

          let consumerPromise: Promise<void> | undefined;
          try {
            consumerPromise = consumer.start();
            await consumer.whenStarted();

            await eventStore.appendToStream(streamName, events);

            await consumer.whenCaughtUp();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(result, stored.slice(initialEvents.length));
          } finally {
            await consumer.close();
            await consumerPromise;
          }
        },
      );

      void it(
        'handles events on empty store when startFrom END is specified',
        withDeadline,
        async () => {
          // Given
          const guestId = uuid();
          const streamName = `guestStay-${guestId}`;

          const events: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId } },
            { type: 'GuestCheckedOut', data: { guestId } },
          ];

          const result: GuestStayEvent[] = [];

          // When
          const consumer = postgreSQLEventStoreConsumer({
            connectionString,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'END',
            eachMessage: (event) => {
              result.push(event);
            },
          });

          let consumerPromise: Promise<void> | undefined;
          try {
            consumerPromise = consumer.start();
            await consumer.whenStarted();

            await eventStore.appendToStream(streamName, events);

            await consumer.whenCaughtUp();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(result, stored);
          } finally {
            await consumer.close();
            await consumerPromise;
          }
        },
      );

      void it(
        'restarted END consumer handles events appended while stopped',
        withDeadline,
        async () => {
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

          const consumer = postgreSQLEventStoreConsumer({
            connectionString,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'END',
            eachMessage: (event) => {
              result.push(event);
            },
          });

          // Run 1: process first batch appended after END start
          const firstConsumerPromise = consumer.start();
          await consumer.whenStarted();

          await eventStore.appendToStream(streamName, firstBatch);
          await consumer.whenCaughtUp();
          const { events: storedAfterFirstRun } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          assertDeepEqual(
            result,
            storedAfterFirstRun.slice(initialEvents.length),
          );
          await consumer.stop();
          await firstConsumerPromise;

          // Run 2: process events appended while stopped
          result = [];

          const secondBatch: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId: thirdGuestId } },
            { type: 'GuestCheckedOut', data: { guestId: thirdGuestId } },
          ];

          let secondConsumerPromise: Promise<void> | undefined;
          try {
            await eventStore.appendToStream(streamName, secondBatch);

            secondConsumerPromise = consumer.start();
            await consumer.whenStarted();

            await consumer.whenCaughtUp();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(
              result,
              stored.slice(initialEvents.length + firstBatch.length),
            );
          } finally {
            await consumer.close();
            await secondConsumerPromise;
          }
        },
      );

      void it.each([
        { version: 1, lock: 'default' },
        { version: 2, lock: 'default' },
        { version: 1, lock: 'custom' },
      ])(
        'recreated END consumer handles events appended while stopped and after restart (version $version, $lock lock)',
        withDeadline,
        async ({ version, lock }) => {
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

          const reactorDefinition: PostgreSQLReactorOptions<GuestStayEvent> = {
            processorId: uuid(),
            startFrom: 'END',
            version,
            ...(lock === 'custom'
              ? {
                  lock: {
                    lock: {
                      tryAcquire: () => Promise.resolve(true),
                      release: () => Promise.resolve(),
                    },
                  },
                }
              : {}),
            eachMessage: (event) => {
              result.push(event);
            },
          };

          const firstConsumer = postgreSQLEventStoreConsumer({
            connectionString,
          });
          firstConsumer.reactor<GuestStayEvent>(reactorDefinition);

          // Run 1: process first batch appended after END start
          const firstConsumerPromise = firstConsumer.start();
          try {
            await firstConsumer.whenStarted();

            await eventStore.appendToStream(streamName, firstBatch);
            await firstConsumer.whenCaughtUp();
            const { events: storedAfterFirstRun } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(
              result,
              storedAfterFirstRun.slice(initialEvents.length),
            );
          } finally {
            await firstConsumer.close();
            await firstConsumerPromise;
          }

          // Run 2: process events appended while stopped
          const secondConsumer = postgreSQLEventStoreConsumer({
            connectionString,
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

          let secondConsumerPromise: Promise<void> | undefined;
          try {
            await eventStore.appendToStream(streamName, secondBatch);

            secondConsumerPromise = secondConsumer.start();
            await secondConsumer.whenStarted();

            await eventStore.appendToStream(streamName, liveBatch);
            await secondConsumer.whenCaughtUp();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(
              result,
              stored.slice(initialEvents.length + firstBatch.length),
            );
          } finally {
            await secondConsumer.close();
            await secondConsumerPromise;
          }
        },
      );

      void describe('startFrom END across processors in one consumer', () => {
        void it(
          'does not flood END processor when mixed with BEGINNING processor in one consumer',
          withDeadline,
          async () => {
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
            const consumer = postgreSQLEventStoreConsumer({
              connectionString,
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

            let consumerPromise: Promise<void> | undefined;
            try {
              consumerPromise = consumer.start();
              await consumer.whenStarted();

              await eventStore.appendToStream(streamName, newEvents);

              await consumer.whenCaughtUp();

              // Then the BEGINNING processor sees the whole history,
              // while the END processor sees only messages appended after start
              const { events: stored } =
                await eventStore.readStream<GuestStayEvent>(streamName);
              assertDeepEqual(fromBeginning, stored);
              assertDeepEqual(fromEnd, stored.slice(initialEvents.length));
            } finally {
              await consumer.close();
              await consumerPromise;
            }
          },
        );

        void it(
          'resumes a checkpointed projection from its checkpoint while an END reactor sees only new events',
          withDeadline,
          async () => {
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

            const consumer = postgreSQLEventStoreConsumer({
              connectionString,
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

            let consumerPromise: Promise<void> | undefined;
            try {
              consumerPromise = consumer.start();
              await consumer.whenStarted();

              await eventStore.appendToStream(streamName, newEvents);

              await consumer.whenCaughtUp();

              const { events: stored } =
                await eventStore.readStream<GuestStayEvent>(streamName);
              assertDeepEqual(fromResuming, stored.slice(initialEvents.length));
              assertDeepEqual(
                fromEnd,
                stored.slice(initialEvents.length + backlogEvents.length),
              );
            } finally {
              await consumer.close();
              await consumerPromise;
            }
          },
        );

        void it(
          'multiple END reactors in one consumer each handle only new events',
          withDeadline,
          async () => {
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

            const firstEnd: GuestStayEvent[] = [];
            const secondEnd: GuestStayEvent[] = [];

            const consumer = postgreSQLEventStoreConsumer({
              connectionString,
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

            let consumerPromise: Promise<void> | undefined;
            try {
              consumerPromise = consumer.start();
              await consumer.whenStarted();

              await eventStore.appendToStream(streamName, newEvents);

              await consumer.whenCaughtUp();

              const { events: stored } =
                await eventStore.readStream<GuestStayEvent>(streamName);
              assertDeepEqual(firstEnd, stored.slice(initialEvents.length));
              assertDeepEqual(secondEnd, stored.slice(initialEvents.length));
            } finally {
              await consumer.close();
              await consumerPromise;
            }
          },
        );
      });

      void it(
        'delivers all events appended after starting from END as the stream grows',
        withDeadline,
        async () => {
          const guestId = uuid();
          const otherGuestId = uuid();
          const streamName = `guestStay-${guestId}`;

          const initialEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId } },
            { type: 'GuestCheckedOut', data: { guestId } },
          ];
          await eventStore.appendToStream(streamName, initialEvents);

          const firstAppend: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
          ];
          const secondAppend: GuestStayEvent[] = [
            { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
          ];

          const fromEnd: GuestStayEvent[] = [];

          const consumer = postgreSQLEventStoreConsumer({
            connectionString,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'END',
            eachMessage: (event) => {
              fromEnd.push(event);
            },
          });

          let consumerPromise: Promise<void> | undefined;
          try {
            consumerPromise = consumer.start();
            await consumer.whenStarted();

            await eventStore.appendToStream(streamName, firstAppend);
            await eventStore.appendToStream(streamName, secondAppend);

            await consumer.whenCaughtUp();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(fromEnd, stored.slice(initialEvents.length));
          } finally {
            await consumer.close();
            await consumerPromise;
          }
        },
      );

      (['BEGINNING', 'END'] as const).forEach((startFrom) => {
        void it(
          `does not persist a reactor checkpoint across a restart when checkpoints are DISABLED (startFrom ${startFrom})`,
          withDeadline,
          async () => {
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

            const firstConsumer = postgreSQLEventStoreConsumer({
              connectionString,
            });
            firstConsumer.reactor<GuestStayEvent>({
              processorId,
              startFrom,
              checkpoints: 'DISABLED',
              eachMessage: (event) => {
                firstRun.push(event);
              },
            });
            let firstConsumerPromise: Promise<void> | undefined;
            try {
              firstConsumerPromise = firstConsumer.start();
              await firstConsumer.whenStarted();
              await eventStore.appendToStream(streamName, firstNewEvents);
              await firstConsumer.whenCaughtUp();
            } finally {
              await firstConsumer.close();
              await firstConsumerPromise;
            }

            const secondConsumer = postgreSQLEventStoreConsumer({
              connectionString,
            });
            secondConsumer.reactor<GuestStayEvent>({
              processorId,
              startFrom,
              checkpoints: 'DISABLED',
              eachMessage: (event) => {
                secondRun.push(event);
              },
            });
            let secondConsumerPromise: Promise<void> | undefined;
            try {
              secondConsumerPromise = secondConsumer.start();
              await secondConsumer.whenStarted();
              await eventStore.appendToStream(streamName, secondNewEvents);
              await secondConsumer.whenCaughtUp();
            } finally {
              await secondConsumer.close();
              await secondConsumerPromise;
            }

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            const firstRunEnd = initialEvents.length + firstNewEvents.length;
            const expectedFirstRun =
              startFrom === 'BEGINNING'
                ? stored.slice(0, firstRunEnd)
                : stored.slice(initialEvents.length, firstRunEnd);
            const expectedSecondRun =
              startFrom === 'BEGINNING' ? stored : stored.slice(firstRunEnd);

            assertDeepEqual(firstRun, expectedFirstRun);
            assertDeepEqual(secondRun, expectedSecondRun);
          },
        );

        void it(
          `does not persist a projector checkpoint across a restart when checkpoints are DISABLED (startFrom ${startFrom})`,
          withDeadline,
          async () => {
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

            const firstConsumer = postgreSQLEventStoreConsumer({
              connectionString,
            });
            firstConsumer.projector<GuestStayEvent>({
              processorId,
              startFrom,
              checkpoints: 'DISABLED',
              projection: collectingProjection(firstRun, projectionName),
            });
            let firstConsumerPromise: Promise<void> | undefined;
            try {
              firstConsumerPromise = firstConsumer.start();
              await firstConsumer.whenStarted();
              await eventStore.appendToStream(streamName, firstNewEvents);
              await firstConsumer.whenCaughtUp();
            } finally {
              await firstConsumer.close();
              await firstConsumerPromise;
            }

            const secondConsumer = postgreSQLEventStoreConsumer({
              connectionString,
            });
            secondConsumer.projector<GuestStayEvent>({
              processorId,
              startFrom,
              checkpoints: 'DISABLED',
              projection: collectingProjection(secondRun, projectionName),
            });
            let secondConsumerPromise: Promise<void> | undefined;
            try {
              secondConsumerPromise = secondConsumer.start();
              await secondConsumer.whenStarted();
              await eventStore.appendToStream(streamName, secondNewEvents);
              await secondConsumer.whenCaughtUp();
            } finally {
              await secondConsumer.close();
              await secondConsumerPromise;
            }

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            const firstRunEnd = initialEvents.length + firstNewEvents.length;
            const expectedFirstRun =
              startFrom === 'BEGINNING'
                ? stored.slice(0, firstRunEnd)
                : stored.slice(initialEvents.length, firstRunEnd);
            const expectedSecondRun =
              startFrom === 'BEGINNING' ? stored : stored.slice(firstRunEnd);

            assertDeepEqual(firstRun, expectedFirstRun);
            assertDeepEqual(secondRun, expectedSecondRun);
          },
        );
      });

      void it(
        'handles ONLY events matching canHandle filter',
        withDeadline,
        async () => {
          // Given
          const guestId = uuid();
          const otherGuestId = uuid();
          const streamName = `guestStay-${guestId}`;
          const events: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId } },
            { type: 'GuestCheckedOut', data: { guestId } },
            { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
            { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
          ];

          const result: GuestStayEvent[] = [];

          // When
          const consumer = postgreSQLEventStoreConsumer({
            connectionString,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'CURRENT',
            canHandle: ['GuestCheckedIn'], // Only handle check-in events
            stopAfter: (event) =>
              event.type === 'GuestCheckedIn' &&
              event.data.guestId === otherGuestId,
            eachMessage: (event) => {
              result.push(event);
            },
          });

          try {
            const consumerPromise = consumer.start();

            await eventStore.appendToStream(streamName, events);

            await consumerPromise;

            // Then - should only have GuestCheckedIn events, not GuestCheckedOut
            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(
              result,
              stored.filter((event) => event.type === 'GuestCheckedIn'),
            );
          } finally {
            await consumer.close();
          }
        },
      );
    });

    void describe('SIGTERM shutdown', () => {
      void it(
        'closes PostgreSQL processor without error on SIGTERM',
        withDeadline,
        async () => {
          // Given
          const pool = dumbo({
            connectionString,
            driver: pgDumboDriver,
            transactionOptions: {
              allowNestedTransactions: true,
            },
          });
          const closed = asyncAwaiter<void>();
          const processor = postgreSQLReactor<GuestStayEvent>({
            processorId: uuid(),
            eachMessage: () => Promise.resolve(),
            hooks: {
              onClose: () => {
                closed.resolve();
                return Promise.resolve();
              },
            },
          });

          await processor.start({
            execute: pool.execute,
            session: { connectionOptions: { connectionString }, pool },
          });

          // When
          process.emit('SIGTERM');
          await closed.wait;

          // Then
          assertEqual(processor.isActive, false);

          await pool?.close();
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
          const processorId = uuid();
          const { lastEventGlobalPosition } = await appendGuestCheckedIn();

          await given((config) => {
            const consumer = postgreSQLEventStoreConsumer({
              connectionString,
              observability: config,
            });
            consumer.reactor<GuestStayEvent>({
              processorId,
              stopAfter: (event) =>
                event.metadata.globalPosition === lastEventGlobalPosition,
              eachMessage: () => {},
            });
            return consumer;
          })
            .when((consumer) => consumer.start())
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
          const processorId = uuid();
          const { lastEventGlobalPosition } = await appendGuestCheckedIn();
          let storeWithOwnLogger: PostgresEventStore | undefined;

          try {
            await given((config) => {
              storeWithOwnLogger = getPostgreSQLEventStore({
                driver: pgEventStoreDriver,
                connectionString,
                observability: config,
              });
              const consumer = storeWithOwnLogger.consumer();
              consumer.reactor<GuestStayEvent>({
                processorId,
                stopAfter: (event) =>
                  event.metadata.globalPosition === lastEventGlobalPosition,
                eachMessage: () => {},
              });
              return consumer;
            })
              .when((consumer) => consumer.start())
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
          } finally {
            await storeWithOwnLogger?.close();
          }
        },
      );

      void it(
        'a consumer with no observability configured logs nothing',
        withDeadline,
        async () => {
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
          let calls: number | undefined;

          try {
            const consumer = postgreSQLEventStoreConsumer({ connectionString });
            consumer.reactor<GuestStayEvent>({
              processorId: uuid(),
              stopAfter: (event) =>
                event.metadata.globalPosition === lastEventGlobalPosition,
              eachMessage: () => {},
            });
            try {
              await consumer.start();
            } finally {
              await consumer.close();
            }
            calls = outputs.reduce((sum, o) => sum + o.mock.calls.length, 0);
          } finally {
            outputs.forEach((o) => o.mockRestore());
          }

          assertEqual(calls, 0);
        },
      );
    });

    void describe('messaging attributes', () => {
      const given = ObservabilitySpec.for({ naming: EmmettTelemetryNaming });
      const A = EmmettAttributes;
      const M = MessagingAttributes;
      const S = EmmettSpans;

      const appendGuests = (
        count: number,
        streamName = `guestStay-${uuid()}`,
      ) =>
        eventStore.appendToStream<GuestStayEvent>(
          streamName,
          Array.from({ length: count }, () => ({
            type: 'GuestCheckedIn' as const,
            data: { guestId: uuid() },
          })),
        );

      void it(
        'records the table and partition it reads on the poll span, next to its messaging attributes',
        withDeadline,
        async () => {
          const { lastEventGlobalPosition } = await appendGuests(3);

          await given((config) => {
            const consumer = postgreSQLEventStoreConsumer({
              connectionString,
              consumerId: 'c-1',
              observability: { ...config, pollTracing: 'verbose' },
            });
            consumer.reactor<GuestStayEvent>({
              processorId: uuid(),
              stopAfter: (event) =>
                event.metadata.globalPosition === lastEventGlobalPosition,
              eachMessage: () => {},
            });
            return consumer;
          })
            .when((consumer) => consumer.start())
            .then(({ spans }) =>
              spans
                .hasSingleSpanNamed(S.consumer.poll.operation, {
                  attributes: { [A.consumer.poll.message.count]: 3 },
                })
                .hasAttributes({
                  [M.system.name]: 'emmett',
                  [M.operation.name]: 'poll',
                  [M.operation.type]: 'receive',
                  [M.client.id]: 'c-1',
                  [M.batch.messageCount]: 3,
                  [M.destination.name]: 'emt_messages',
                  [M.destination.partition.id]: 'emt:default',
                  [A.consumer.id]: 'c-1',
                }),
            );
        },
      );

      void it(
        'records an empty poll with a zero message count',
        withDeadline,
        async () => {
          await given((config) => {
            const consumer = postgreSQLEventStoreConsumer({
              connectionString,
              consumerId: 'c-1',
              stopWhen: { noMessagesLeft: true },
              observability: { ...config, pollTracing: 'verbose' },
            });
            consumer.reactor<GuestStayEvent>({
              processorId: uuid(),
              eachMessage: () => {},
            });
            return consumer;
          })
            .when((consumer) => consumer.start())
            .then(({ spans }) =>
              spans.haveSpansNamed(S.consumer.poll.operation).haveAttributes({
                [M.batch.messageCount]: 0,
                [A.consumer.poll.empty]: true,
              }),
            );
        },
      );

      void it(
        'records the messaging attributes and the table and partition on the batch span of a projector',
        withDeadline,
        async () => {
          const { lastEventGlobalPosition } = await appendGuests(2);

          await given((config) => {
            const consumer = postgreSQLEventStoreConsumer({
              connectionString,
              observability: config,
            });
            consumer.projector<GuestStayEvent>({
              processorId: 'cart-summary',
              projection: {
                name: 'cart-summary',
                canHandle: ['GuestCheckedIn'],
                handle: () => {},
              },
              stopAfter: (event) =>
                event.metadata.globalPosition === lastEventGlobalPosition,
            });
            return consumer;
          })
            .when((consumer) => consumer.start())
            .then(({ spans }) =>
              spans
                .hasSingleSpanNamed(
                  `${S.processor.handle.operation} cart-summary`,
                )
                .hasAttributes({
                  [M.system.name]: 'emmett',
                  [M.operation.name]: 'handle',
                  [M.operation.type]: 'process',
                  [M.consumer.group.name]: 'cart-summary',
                  [M.batch.messageCount]: 2,
                  [M.destination.name]: 'emt_messages',
                  [M.destination.partition.id]: 'emt:default',
                  [A.processor.id]: 'cart-summary',
                  [A.processor.type]: 'projector',
                  [A.processor.batch.message.count]: 2,
                }),
            );
        },
      );

      void it(
        'records exactly the example attributes on the message span of a reactor',
        withDeadline,
        async () => {
          await eventStore.appendToStream<ProductItemAdded>(
            'shopping_cart-123',
            Array.from({ length: 41 }, () => ({
              type: 'ProductItemAdded' as const,
              data: { productId: uuid() },
              metadata: {},
            })),
          );
          const { lastEventGlobalPosition } =
            await eventStore.appendToStream<ProductItemAdded>(
              'shopping_cart-123',
              [
                {
                  type: 'ProductItemAdded',
                  data: { productId: 'p-1' },
                  metadata: { messageId: 'msg-1' },
                },
              ],
              { observability: { context: { correlationId: 'corr-1' } } },
            );

          await given((config) => {
            const consumer = postgreSQLEventStoreConsumer({
              connectionString,
              observability: config,
            });
            consumer.reactor<ProductItemAdded>({
              processorId: 'shopping-cart-summary',
              retry: NoRetries,
              stopAfter: (event) =>
                event.metadata.globalPosition === lastEventGlobalPosition,
              eachMessage: () => {},
            });
            return consumer;
          })
            .when(async (consumer, { tracer }) => {
              await consumer.start();
              return tracer.spans.find(
                (span) =>
                  span.name ===
                    `${S.processor.message.handle.operation} ProductItemAdded` &&
                  span.attributes[A.message.id] === 'msg-1',
              )!.attributes;
            })
            .then(({ result }) =>
              assertDeepEqual(result, {
                [A.scope.main]: true,
                [A.processor.id]: 'shopping-cart-summary',
                [A.processor.type]: 'reactor',
                [A.message.id]: 'msg-1',
                [A.message.type]: 'ProductItemAdded',
                [A.stream.name]: 'shopping_cart-123',
                [A.stream.position]: 42,
                [A.message.correlationId]: 'corr-1',
                [A.message.causationId]: 'msg-1',
                [M.system.name]: 'emmett',
                [M.operation.name]: 'handle',
                [M.operation.type]: 'process',
                [M.consumer.group.name]: 'shopping-cart-summary',
                [M.destination.name]: 'emt_messages',
                [M.destination.partition.id]: 'emt:default',
                [M.message.id]: 'msg-1',
                [M.message.conversationId]: 'corr-1',
              }),
            );
        },
      );

      void it(
        'records the schema in the table on the poll, batch and message spans',
        withDeadline,
        async () => {
          const databaseSchemaName = `orders_${uuid().replaceAll('-', '_')}`;
          const schemaStore = getPostgreSQLEventStore({
            driver: pgEventStoreDriver,
            connectionString,
            schema: { databaseSchemaName },
          });

          try {
            const { lastEventGlobalPosition } =
              await schemaStore.appendToStream<GuestStayEvent>(
                `guestStay-${uuid()}`,
                [{ type: 'GuestCheckedIn', data: { guestId: uuid() } }],
              );

            await given((config) => {
              const consumer = schemaStore.consumer({
                observability: { ...config, pollTracing: 'verbose' },
              });
              consumer.reactor<GuestStayEvent>({
                processorId: 'cart-summary',
                stopAfter: (event) =>
                  event.metadata.globalPosition === lastEventGlobalPosition,
                eachMessage: () => {},
              });
              return consumer;
            })
              .when((consumer) => consumer.start())
              .then(({ spans }) => {
                const table = {
                  [M.destination.name]: `${databaseSchemaName}.emt_messages`,
                };
                spans
                  .hasSingleSpanNamed(S.consumer.poll.operation, {
                    attributes: { [A.consumer.poll.message.count]: 1 },
                  })
                  .hasAttributes(table);
                spans
                  .hasSingleSpanNamed(
                    `${S.processor.handle.operation} cart-summary`,
                  )
                  .hasAttributes(table);
                spans
                  .hasSingleSpanNamed(
                    `${S.processor.message.handle.operation} GuestCheckedIn`,
                  )
                  .hasAttributes(table);
              });
          } finally {
            await schemaStore.close();
          }
        },
      );

      void it(
        'handles only the partition its message source reads, and records that partition on its spans',
        withDeadline,
        async () => {
          await pool.execute.command(SQL`SELECT emt_add_partition('tenant-a')`);
          await appendGuests(1);
          const tenantMessageId = uuid();
          const tenantMessage: Event<
            'GuestCheckedIn',
            { guestId: string },
            { messageId: string }
          > = {
            type: 'GuestCheckedIn',
            data: { guestId: uuid() },
            metadata: { messageId: tenantMessageId },
          };
          const appended = await pool.withConnection((connection) =>
            appendToStream(
              connection as PgConnection,
              `guestStay-${uuid()}`,
              'guestStay',
              [tenantMessage],
              { partition: 'tenant-a' },
            ),
          );
          assertTrue(appended.success);
          const tenantPosition =
            PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint(
              appended.checkpoints[0]!,
            );
          const handled: string[] = [];

          await given((config) => {
            const consumer = postgreSQLEventStoreConsumer({
              connectionString,
              source: postgreSQLMessageSource({ pool, partition: 'tenant-a' }),
              observability: config,
            });
            consumer.reactor<GuestStayEvent>({
              processorId: 'cart-summary',
              stopAfter: (event) =>
                event.metadata.globalPosition === tenantPosition,
              eachMessage: (event) => {
                handled.push(event.metadata.messageId);
              },
            });
            return consumer;
          })
            .when((consumer) => consumer.start())
            .then(({ spans }) => {
              assertDeepEqual(handled, [tenantMessageId]);
              spans
                .hasSingleSpanNamed(
                  `${S.processor.handle.operation} cart-summary`,
                )
                .hasAttribute(M.destination.partition.id, 'tenant-a');
              spans
                .hasSingleSpanNamed(
                  `${S.processor.message.handle.operation} GuestCheckedIn`,
                )
                .hasAttribute(M.destination.partition.id, 'tenant-a');
            });
        },
      );

      void it(
        "records the partition its source reads, not the processor's checkpoint partition",
        withDeadline,
        async () => {
          await pool.execute.command(SQL`SELECT emt_add_partition('tenant-b')`);
          const { lastEventGlobalPosition } = await appendGuests(1);

          await given((config) => {
            const consumer = postgreSQLEventStoreConsumer({
              connectionString,
              observability: config,
            });
            consumer.reactor<GuestStayEvent>({
              processorId: 'cart-summary',
              partition: 'tenant-b',
              stopAfter: (event) =>
                event.metadata.globalPosition === lastEventGlobalPosition,
              eachMessage: () => {},
            });
            return consumer;
          })
            .when((consumer) => consumer.start())
            .then(({ spans }) => {
              spans
                .hasSingleSpanNamed(
                  `${S.processor.handle.operation} cart-summary`,
                )
                .hasAttribute(M.destination.partition.id, 'emt:default');
              spans
                .hasSingleSpanNamed(
                  `${S.processor.message.handle.operation} GuestCheckedIn`,
                )
                .hasAttribute(M.destination.partition.id, 'emt:default');
            });
        },
      );

      void it(
        'never puts the table or partition into a span name or a metric attribute',
        withDeadline,
        async () => {
          await given((config) =>
            getPostgreSQLEventStore({
              driver: pgEventStoreDriver,
              connectionString,
              observability: { ...config, pollTracing: 'verbose' },
            }),
          )
            .when(async (store, { tracer, meter }) => {
              const { lastEventGlobalPosition } =
                await store.appendToStream<GuestStayEvent>(
                  `guestStay-${uuid()}`,
                  [
                    { type: 'GuestCheckedIn', data: { guestId: uuid() } },
                    { type: 'GuestCheckedIn', data: { guestId: uuid() } },
                  ],
                );
              const consumer = store.consumer();
              consumer.reactor<GuestStayEvent>({
                processorId: 'cart-summary',
                stopAfter: (event) =>
                  event.metadata.globalPosition === lastEventGlobalPosition,
                eachMessage: () => {},
              });
              await consumer.start();
              await meter.collect();
              await consumer.close();
              return {
                spanNames: tracer.spans.map(({ name }) => name),
                metricAttributeKeys: [
                  ...meter.counters,
                  ...meter.histograms,
                  ...meter.gauges,
                ].flatMap(({ attributes }) => Object.keys(attributes ?? {})),
              };
            })
            .then(({ result: { spanNames, metricAttributeKeys }, spans }) => {
              spans
                .hasSingleSpanNamed(
                  `${S.processor.handle.operation} cart-summary`,
                )
                .hasAttribute(M.destination.name, 'emt_messages');
              spans
                .haveSpansNamed('emmett.stream.message.append GuestCheckedIn')
                .hasCount(2)
                .haveAttribute(M.destination.name, 'emt_messages');
              assertDeepEqual(
                spanNames.filter(
                  (name) =>
                    name.includes('emt_messages') ||
                    name.includes('emt:default'),
                ),
                [],
              );
              assertDeepEqual(
                metricAttributeKeys.filter((key) =>
                  key.startsWith('messaging.destination.'),
                ),
                [],
              );
            });
        },
      );

      void it(
        'records no poll span with poll tracing off, and still records the lag',
        withDeadline,
        async () => {
          const { lastEventGlobalPosition } = await appendGuests(1);

          await given((config) => {
            const consumer = postgreSQLEventStoreConsumer({
              connectionString,
              observability: { ...config, pollTracing: 'off' },
            });
            consumer.reactor<GuestStayEvent>({
              processorId: 'cart-summary',
              eachMessage: () => {},
            });
            return consumer;
          })
            .when(async (consumer, { meter }) => {
              const running = consumer.start();
              await consumer.whenProcessed(lastEventGlobalPosition);
              await meter.collect();
              await consumer.stop();
              await running;
            })
            .then(({ spans, metrics }) => {
              spans.haveSpansNamed(S.consumer.poll.operation).hasCount(0);
              metrics
                .haveGaugeNamed(EmmettMetrics.processor.lag.count.name)
                .recordedValues([0])
                .hasAttributes({ [A.processor.id]: 'cart-summary' });
            });
        },
      );

      void it(
        'keeps the poll and batch spans roots while a read is open',
        withDeadline,
        async () => {
          const { lastEventGlobalPosition } = await appendGuests(1);

          await given((config) => {
            const consumer = postgreSQLEventStoreConsumer({
              connectionString,
              observability: { ...config, pollTracing: 'active' },
            });
            consumer.reactor<GuestStayEvent>({
              processorId: 'cart-summary',
              stopAfter: (event) =>
                event.metadata.globalPosition === lastEventGlobalPosition,
              eachMessage: () => {},
            });
            return consumer;
          })
            .when((consumer) => consumer.start())
            .then(({ spans }) => {
              spans.hasSingleSpanNamed(S.consumer.poll.operation).hasNoParent();
              spans
                .hasSingleSpanNamed(
                  `${S.processor.handle.operation} cart-summary`,
                )
                .hasNoParent();
            });
        },
      );
    });

    void describe('processor lock', () => {
      void it(
        'starting a processor logs the lock outcome at debug inside the acquire_lock span',
        withDeadline,
        async () => {
          const guestId = uuid();
          const processorId = uuid();
          const appendResult = await eventStore.appendToStream(
            `guestStay-${guestId}`,
            [{ type: 'GuestCheckedIn', data: { guestId } }],
          );

          const given = ObservabilitySpec.for({
            naming: EmmettTelemetryNaming,
          });

          await given((config) => {
            const consumer = postgreSQLEventStoreConsumer({
              connectionString,
              observability: config,
            });
            consumer.reactor<GuestStayEvent>({
              processorId,
              stopAfter: (event) =>
                event.metadata.globalPosition ===
                appendResult.lastEventGlobalPosition,
              eachMessage: () => {},
            });
            return consumer;
          })
            .when((consumer) => consumer.start())
            .then(({ spans }) =>
              spans
                .hasSingleSpanNamed(
                  EmmettSpans.processor.lock.acquire.operation,
                )
                .hasAttributes({
                  [EmmettAttributes.processor.id]: processorId,
                  [EmmettAttributes.processor.lock.acquire.result]: 'acquired',
                }),
            );
        },
      );

      void it(
        'fails to start when another instance holds the processor lock and the acquisition policy is fail',
        withDeadline,
        async () => {
          const processorId = uuid();

          const otherInstanceLock = postgreSQLProcessorLock({
            processorId,
            version: 1,
            partition: defaultTag,
            processorInstanceId: 'other-crashed-instance',
          });
          await pool.withConnection((connection) =>
            otherInstanceLock.tryAcquire({ execute: connection.execute }),
          );

          const consumer = postgreSQLEventStoreConsumer({ connectionString });
          consumer.reactor<GuestStayEvent>({
            processorId,
            startFrom: 'CURRENT',
            eachMessage: () => {},
          });

          try {
            await assertThrowsAsync<EmmettError>(
              () => consumer.start(),
              (error) => error.message.includes(processorId),
            );
          } finally {
            await consumer.close();
          }
        },
      );

      void it(
        'fails to start a projector when another instance holds the processor lock and the acquisition policy is fail',
        withDeadline,
        async () => {
          const projectionName = `lockedProjection-${uuid()}`;
          const processorId = getProjectorId({ projectionName });

          const otherInstanceLock = postgreSQLProcessorLock({
            processorId,
            version: 1,
            partition: defaultTag,
            processorInstanceId: 'other-crashed-instance',
            projection: {
              name: projectionName,
              kind: unknownTag,
              version: 1,
              handlingType: 'async',
            },
          });
          await pool.withConnection((connection) =>
            otherInstanceLock.tryAcquire({ execute: connection.execute }),
          );

          const consumer = postgreSQLEventStoreConsumer({ connectionString });
          consumer.projector<GuestStayEvent>({
            projection: collectingProjection([], projectionName),
            startFrom: 'CURRENT',
          });

          try {
            await assertThrowsAsync<EmmettError>(
              () => consumer.start(),
              (error) => error.message.includes(processorId),
            );
          } finally {
            await consumer.close();
          }
        },
      );

      void it(
        'resumes from saved checkpoint after crash when lockTimeoutSeconds is 0',
        withDeadline,
        async () => {
          const processorId = uuid();
          const guestId = uuid();
          const streamName = `guestStay-${guestId}`;

          const { lastEventGlobalPosition: firstPosition } =
            await eventStore.appendToStream(streamName, [
              { type: 'GuestCheckedIn', data: { guestId } },
            ]);

          const { lastEventGlobalPosition: secondPosition } =
            await eventStore.appendToStream(streamName, [
              { type: 'GuestCheckedOut', data: { guestId } },
            ]);

          const crashedInstanceLock = postgreSQLProcessorLock({
            processorId,
            version: 1,
            partition: defaultTag,
            processorInstanceId: 'crashed-instance',
          });
          await pool.withConnection((connection) =>
            crashedInstanceLock.tryAcquire({ execute: connection.execute }),
          );
          await storeProcessorCheckpoint(pool.execute, {
            processorId,
            version: 1,
            newCheckpoint: firstPosition,
            lastProcessedCheckpoint:
              PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint({
                transactionId: 0n,
                globalPosition: 0n,
              }),
            partition: defaultTag,
            processorInstanceId: 'crashed-instance',
          });

          const result: GuestStayEvent[] = [];

          const consumer = postgreSQLEventStoreConsumer({ connectionString });
          consumer.reactor<GuestStayEvent>({
            processorId,
            stopAfter: (event) =>
              event.metadata.globalPosition === secondPosition,
            lock: { timeoutSeconds: 0 },
            eachMessage: (event) => {
              result.push(event);
            },
          });

          try {
            await consumer.start();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(result, stored.slice(1));
          } finally {
            await consumer.close();
          }
        },
      );

      void it(
        'second consumer with same processorId fails while first consumer is running',
        withDeadline,
        async () => {
          const processorId = uuid();
          const guestId = uuid();

          await eventStore.appendToStream(`guestStay-${guestId}`, [
            { type: 'GuestCheckedIn', data: { guestId } },
          ]);

          let resolveConsumer1HasLock!: () => void;
          const consumer1HasLock = new Promise<void>((resolve) => {
            resolveConsumer1HasLock = resolve;
          });

          const consumer1 = postgreSQLEventStoreConsumer({ connectionString });
          consumer1.reactor<GuestStayEvent>({
            processorId,
            startFrom: 'CURRENT',
            eachMessage: () => {
              resolveConsumer1HasLock();
            },
          });

          consumer1.start().catch(console.error);
          await consumer1HasLock;

          const consumer2 = postgreSQLEventStoreConsumer({ connectionString });
          consumer2.reactor<GuestStayEvent>({
            processorId,
            startFrom: 'CURRENT',
            eachMessage: () => {},
          });

          try {
            await assertThrowsAsync<EmmettError>(
              () => consumer2.start(),
              (error) => error.message.includes(processorId),
            );
          } finally {
            await Promise.allSettled([consumer1.close(), consumer2.close()]);
          }
        },
      );

      void it(
        'new consumer with same processorId resumes despite startFrom BEGINNING after graceful stop',
        withDeadline,
        async () => {
          const processorId = uuid();
          const guestId = uuid();
          const streamName = `guestStay-${guestId}`;

          const { lastEventGlobalPosition } = await eventStore.appendToStream(
            streamName,
            [{ type: 'GuestCheckedIn', data: { guestId } }],
          );

          const consumer1 = postgreSQLEventStoreConsumer({ connectionString });
          consumer1.reactor<GuestStayEvent>({
            processorId,
            startFrom: 'BEGINNING',
            stopAfter: (event) =>
              event.metadata.globalPosition === lastEventGlobalPosition,
            eachMessage: () => {},
          });
          try {
            await consumer1.start();
          } finally {
            await consumer1.close();
          }

          const nextEvent: GuestStayEvent = {
            type: 'GuestCheckedOut',
            data: { guestId },
          };
          const { lastEventGlobalPosition: nextPosition } =
            await eventStore.appendToStream(streamName, [nextEvent]);
          const result: GuestStayEvent[] = [];

          const consumer2 = postgreSQLEventStoreConsumer({ connectionString });
          consumer2.reactor<GuestStayEvent>({
            processorId,
            startFrom: 'BEGINNING',
            stopAfter: (event) =>
              event.metadata.globalPosition === nextPosition,
            eachMessage: (event) => {
              result.push(event);
            },
          });

          try {
            await consumer2.start();
            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(result, stored.slice(1));
          } finally {
            await consumer2.close();
          }
        },
      );

      void it(
        'new consumer resumes from checkpoint saved by previous consumer after graceful stop',
        withDeadline,
        async () => {
          const processorId = uuid();
          const guestId = uuid();
          const streamName = `guestStay-${guestId}`;

          const { lastEventGlobalPosition: firstPosition } =
            await eventStore.appendToStream(streamName, [
              { type: 'GuestCheckedIn', data: { guestId } },
            ]);

          const consumer1 = postgreSQLEventStoreConsumer({ connectionString });
          consumer1.reactor<GuestStayEvent>({
            processorId,
            stopAfter: (event) =>
              event.metadata.globalPosition === firstPosition,
            eachMessage: () => {},
          });
          try {
            await consumer1.start();
          } finally {
            await consumer1.close();
          }

          const { lastEventGlobalPosition: secondPosition } =
            await eventStore.appendToStream(streamName, [
              { type: 'GuestCheckedOut', data: { guestId } },
            ]);

          const result: GuestStayEvent[] = [];
          const consumer2 = postgreSQLEventStoreConsumer({ connectionString });
          consumer2.reactor<GuestStayEvent>({
            processorId,
            stopAfter: (event) =>
              event.metadata.globalPosition === secondPosition,
            eachMessage: (event) => {
              result.push(event);
            },
          });

          try {
            await consumer2.start();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(result, stored.slice(1));
          } finally {
            await consumer2.close();
          }
        },
      );

      void it(
        'consumer with explicit processorInstanceId reclaims its own stale lock',
        withDeadline,
        async () => {
          const processorId = uuid();
          const processorInstanceId = `reconnecting-instance-${uuid()}`;
          const guestId = uuid();
          const streamName = `guestStay-${guestId}`;

          const staleInstanceLock = postgreSQLProcessorLock({
            processorId,
            version: 1,
            partition: defaultTag,
            processorInstanceId,
          });
          await pool.withConnection((connection) =>
            staleInstanceLock.tryAcquire({ execute: connection.execute }),
          );

          const { lastEventGlobalPosition } = await eventStore.appendToStream(
            streamName,
            [{ type: 'GuestCheckedIn', data: { guestId } }],
          );

          const result: GuestStayEvent[] = [];
          const consumer = postgreSQLEventStoreConsumer({ connectionString });
          consumer.reactor<GuestStayEvent>({
            processorId,
            processorInstanceId,
            startFrom: 'CURRENT',
            stopAfter: (event) =>
              event.metadata.globalPosition === lastEventGlobalPosition,
            eachMessage: (event) => {
              result.push(event);
            },
          });

          try {
            await consumer.start();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(result, stored);
          } finally {
            await consumer.close();
          }
        },
      );

      void it(
        'consumer waits for lock timeout before taking over a crashed processor',
        withDeadline,
        async () => {
          const processorId = uuid();
          const guestId = uuid();
          const streamName = `guestStay-${guestId}`;

          const { lastEventGlobalPosition: firstPosition } =
            await eventStore.appendToStream(streamName, [
              { type: 'GuestCheckedIn', data: { guestId } },
            ]);
          const { lastEventGlobalPosition: secondPosition } =
            await eventStore.appendToStream(streamName, [
              { type: 'GuestCheckedOut', data: { guestId } },
            ]);

          const crashedInstanceLock = postgreSQLProcessorLock({
            processorId,
            version: 1,
            partition: defaultTag,
            processorInstanceId: 'crashed-instance',
          });
          await pool.withTransaction((connection) =>
            crashedInstanceLock.tryAcquire({ execute: connection.execute }),
          );
          await storeProcessorCheckpoint(pool.execute, {
            processorId,
            version: 1,
            newCheckpoint: firstPosition,
            lastProcessedCheckpoint:
              PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint({
                transactionId: 0n,
                globalPosition: 0n,
              }),
            partition: defaultTag,
            processorInstanceId: 'crashed-instance',
          });

          const result: GuestStayEvent[] = [];
          const consumer = postgreSQLEventStoreConsumer({ connectionString });
          consumer.reactor<GuestStayEvent>({
            processorId,
            stopAfter: (event) =>
              event.metadata.globalPosition === secondPosition,
            lock: {
              timeoutSeconds: 1,
              acquisitionPolicy: {
                type: 'retry',
                retries: 10,
                minTimeout: 200,
                maxTimeout: 1000,
              },
            },
            eachMessage: (event) => {
              result.push(event);
            },
          });

          try {
            await consumer.start();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(result, stored.slice(1));
          } finally {
            await consumer.close();
          }
        },
      );

      void it(
        'processes events in concurrent consumers with separate checkpoints',
        withDeadline,
        async () => {
          const guestId = uuid();
          const streamName = `guestStay-${guestId}`;
          const event: GuestStayEvent = {
            type: 'GuestCheckedIn',
            data: { guestId },
          };

          const result1: GuestStayEvent[] = [];
          const consumer1 = postgreSQLEventStoreConsumer({ connectionString });
          consumer1.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'END',
            eachMessage: (event) => {
              result1.push(event);
            },
          });

          const result2: GuestStayEvent[] = [];
          const consumer2 = postgreSQLEventStoreConsumer({ connectionString });
          consumer2.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'END',
            eachMessage: (event) => {
              result2.push(event);
            },
          });

          const consumer1Promise = consumer1.start();
          const consumer2Promise = consumer2.start();

          try {
            await Promise.all([
              consumer1.whenStarted(),
              consumer2.whenStarted(),
            ]);

            await eventStore.appendToStream(streamName, [event]);
            await Promise.all([
              consumer1.whenCaughtUp(),
              consumer2.whenCaughtUp(),
            ]);

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(result1, stored);
            assertDeepEqual(result2, stored);
          } finally {
            await Promise.all([consumer1.close(), consumer2.close()]);
            await Promise.all([consumer1Promise, consumer2Promise]);
          }
        },
      );
    });
  },
);

void describe.each(postgreSQLConnectionModes)(
  'PostgreSQL event store processor lag (%s)',
  (mode) => {
    let database: PostgreSQLTestDatabase;
    let connectionString: string;
    let eventStore: PostgresEventStore;
    let pool: Dumbo;

    beforeAll(async () => {
      database = await isolatedPostgreSQLDatabase(mode);
      connectionString = database.connectionString;
      eventStore = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
      });
      await eventStore.schema.migrate();
      pool = dumbo({
        connectionString,
        driver: pgDumboDriver,
        transactionOptions: {
          allowNestedTransactions: true,
        },
      });
    });

    beforeEach(async () => {
      await eventStore.schema.dangerous.truncate({
        resetSequences: true,
        truncateProjections: true,
      });
    });

    afterAll(async () => {
      await pool?.close();
      await eventStore?.close();
      await database?.close();
    });

    const given = ObservabilitySpec.for({ naming: EmmettTelemetryNaming });
    const lag = EmmettMetrics.processor.lag.count.name;
    const lagDuration = EmmettMetrics.processor.lag.duration.name;

    const appendGuests = async (count: number) => {
      let last = PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint(
        PostgreSQLEventStoreCheckpoint.default,
      );
      for (let i = 0; i < count; i++) {
        const guestId = uuid();
        ({ lastEventGlobalPosition: last } = await eventStore.appendToStream(
          `guestStay-${guestId}`,
          [{ type: 'GuestCheckedIn', data: { guestId } }],
        ));
      }
      return last;
    };

    const appendedAt = new Date('2026-12-09T10:00:00Z');

    const appendGuestAt = async (time: Date) => {
      const clockedStore = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString,
        clock: { now: () => time.getTime() },
      });
      try {
        const guestId = uuid();
        const { lastEventGlobalPosition } = await clockedStore.appendToStream(
          `guestStay-${guestId}`,
          [{ type: 'GuestCheckedIn', data: { guestId } }],
        );
        return lastEventGlobalPosition;
      } finally {
        await clockedStore.close();
      }
    };

    const isAt = (event: RecordedMessage, position: bigint) =>
      PostgreSQLEventStoreCheckpoint.parse(getCheckpoint(event))
        .globalPosition === position;

    const lagValues = (meter: CollectingMeter, processorId: string) =>
      meter.gauges
        .filter(
          (gauge) =>
            gauge.name === lag &&
            gauge.attributes?.[EmmettAttributes.processor.id] === processorId,
        )
        .map((gauge) => gauge.value);

    const pausedAt = (position: bigint) => {
      const reached = asyncAwaiter();
      const release = asyncAwaiter();
      return {
        reached: reached.wait,
        release: () => release.resolve(),
        eachMessage: async (event: RecordedMessage) => {
          if (isAt(event, position)) {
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
        const handling = pausedAt(11n);
        const handledUpTo = await appendGuests(10);

        await given((observability) => {
          const consumer = postgreSQLEventStoreConsumer({
            connectionString,
            observability,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: 'cart-summary',
            eachMessage: handling.eachMessage,
          });
          return consumer;
        })
          .when(async (consumer, { meter }) => {
            const running = consumer.start();
            await consumer.whenProcessed(handledUpTo);
            await appendGuests(4);
            await handling.reached;
            await meter.collect();
            handling.release();
            await consumer.stop();
            await running;
          })
          .then(({ metrics }) =>
            metrics
              .haveGaugeNamed(lag)
              .recordedValues([4])
              .hasAttributes({
                [EmmettAttributes.processor.id]: 'cart-summary',
              })
              .hasUnit('{message}'),
          );
      },
    );

    void it(
      'counts no messages once the processor has handled up to the last one',
      withDeadline,
      async () => {
        const handling = pausedAt(11n);
        const handledUpTo = await appendGuests(10);

        await given((observability) => {
          const consumer = postgreSQLEventStoreConsumer({
            connectionString,
            observability,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: 'cart-summary',
            eachMessage: handling.eachMessage,
          });
          return consumer;
        })
          .when(async (consumer, { meter }) => {
            const running = consumer.start();
            await consumer.whenProcessed(handledUpTo);
            const last = await appendGuests(4);
            await handling.reached;
            await meter.collect();
            handling.release();
            await consumer.whenProcessed(last);
            await meter.collect();
            await consumer.stop();
            await running;
            return lagValues(meter, 'cart-summary');
          })
          .then(({ result }) => assertDeepEqual(result, [4, 0]));
      },
    );

    void it(
      'follows the handled messages of a reactor that stores no checkpoints',
      withDeadline,
      async () => {
        const handling = pausedAt(11n);
        const handledUpTo = await appendGuests(10);

        await given((observability) => {
          const consumer = postgreSQLEventStoreConsumer({
            connectionString,
            observability,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: 'cart-summary',
            checkpoints: 'DISABLED',
            eachMessage: handling.eachMessage,
          });
          return consumer;
        })
          .when(async (consumer, { meter }) => {
            const running = consumer.start();
            await consumer.whenProcessed(handledUpTo);
            await appendGuests(4);
            await handling.reached;
            await meter.collect();
            handling.release();
            await consumer.stop();
            await running;
            return lagValues(meter, 'cart-summary');
          })
          .then(({ result }) => assertDeepEqual(result, [4]));
      },
    );

    void it(
      'keeps counting from the last handled message after a batch failed',
      withDeadline,
      async () => {
        const handling = pausedAt(12n);
        const handledUpTo = await appendGuests(10);

        await given((observability) => {
          const consumer = postgreSQLEventStoreConsumer({
            connectionString,
            observability,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: 'failing',
            retry: NoRetries,
            eachMessage: (event) => {
              if (isAt(event, 11n)) throw new EmmettError('boom');
            },
          });
          consumer.reactor<GuestStayEvent>({
            processorId: 'running',
            eachMessage: handling.eachMessage,
          });
          return consumer;
        })
          .when(async (consumer, { meter }) => {
            const running = consumer.start();
            await consumer.whenProcessed(handledUpTo);
            await appendGuests(4);
            await handling.reached;
            await meter.collect();
            handling.release();
            await consumer.stop();
            await running;
            return lagValues(meter, 'failing');
          })
          .then(({ result }) => assertDeepEqual(result, [4]));
      },
    );

    void it(
      'counts every message for a processor with no stored checkpoint, before it handles a message',
      withDeadline,
      async () => {
        const release = asyncAwaiter();
        await appendGuests(6);

        await given((observability) => {
          const consumer = postgreSQLEventStoreConsumer({
            connectionString,
            observability,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: 'cart-summary',
            eachMessage: () => release.wait,
          });
          return consumer;
        })
          .when(async (consumer, { meter }) => {
            const running = consumer.start();
            await consumer.whenStarted();
            await meter.collect();
            release.resolve();
            await consumer.stop();
            await running;
            return lagValues(meter, 'cart-summary');
          })
          .then(({ result }) => assertDeepEqual(result, [6]));
      },
    );

    void it(
      'counts from the stored checkpoint a restarted processor resumes from, before it handles a message',
      withDeadline,
      async () => {
        const release = asyncAwaiter();
        const storedCheckpoint = await appendGuests(10);
        await appendGuests(4);
        await storeProcessorCheckpoint(pool.execute, {
          processorId: 'cart-summary',
          version: 1,
          newCheckpoint: storedCheckpoint,
          lastProcessedCheckpoint: null,
          partition: defaultTag,
          processorInstanceId: 'previous-instance',
        });

        await given((observability) => {
          const consumer = postgreSQLEventStoreConsumer({
            connectionString,
            observability,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: 'cart-summary',
            eachMessage: () => release.wait,
          });
          return consumer;
        })
          .when(async (consumer, { meter }) => {
            const running = consumer.start();
            await consumer.whenStarted();
            await meter.collect();
            release.resolve();
            await consumer.stop();
            await running;
            return lagValues(meter, 'cart-summary');
          })
          .then(({ result }) => assertDeepEqual(result, [4]));
      },
    );

    void it(
      'counts only the messages of the partition its source reads',
      withDeadline,
      async () => {
        await pool.execute.command(SQL`SELECT emt_add_partition('tenant-a')`);
        const appendToTenant = async (count: number) => {
          let last: PostgreSQLEventStoreCheckpoint =
            PostgreSQLEventStoreCheckpoint.default;
          for (let i = 0; i < count; i++) {
            const appended = await pool.withConnection((connection) =>
              appendToStream(
                connection as PgConnection,
                `guestStay-${uuid()}`,
                'guestStay',
                [{ type: 'GuestCheckedIn', data: { guestId: uuid() } }],
                { partition: 'tenant-a' },
              ),
            );
            assertTrue(appended.success);
            last = appended.checkpoints[0]!;
          }
          return PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint(last);
        };
        const reached = asyncAwaiter();
        const release = asyncAwaiter();
        let handled = 0;
        const handledUpTo = await appendToTenant(2);

        await given((observability) => {
          const consumer = postgreSQLEventStoreConsumer({
            connectionString,
            source: postgreSQLMessageSource({ pool, partition: 'tenant-a' }),
            observability,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: 'cart-summary',
            eachMessage: async () => {
              if (handled++ === 2) {
                reached.resolve();
                await release.wait;
              }
            },
          });
          return consumer;
        })
          .when(async (consumer, { meter }) => {
            const running = consumer.start();
            await consumer.whenProcessed(handledUpTo);
            await appendGuests(5);
            await appendToTenant(3);
            await reached.wait;
            await meter.collect();
            release.resolve();
            await consumer.stop();
            await running;
            return lagValues(meter, 'cart-summary');
          })
          .then(({ result }) => assertDeepEqual(result, [3]));
      },
    );

    void it(
      'does not count messages committed after a transaction that is still open',
      withDeadline,
      async () => {
        const handledUpTo = await appendGuests(2);
        const openTransactionStarted = asyncAwaiter();
        const closeOpenTransaction = asyncAwaiter();

        await given((observability) => {
          const consumer = postgreSQLEventStoreConsumer({
            connectionString,
            observability,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: 'cart-summary',
            eachMessage: () => {},
          });
          return consumer;
        })
          .when(async (consumer, { meter }) => {
            const running = consumer.start();
            await consumer.whenProcessed(handledUpTo);
            const openTransaction = pool.withConnection(async (connection) => {
              await connection.execute.command(SQL`BEGIN`);
              await connection.execute.query(SQL`SELECT pg_current_xact_id()`);
              openTransactionStarted.resolve();
              await closeOpenTransaction.wait;
              await connection.execute.command(SQL`ROLLBACK`);
            });
            await openTransactionStarted.wait;
            await appendGuests(1);
            await meter.collect();
            closeOpenTransaction.resolve();
            await openTransaction;
            await consumer.stop();
            await running;
            return lagValues(meter, 'cart-summary');
          })
          .then(({ result }) => assertDeepEqual(result, [0]));
      },
    );

    void it(
      'records how long ago the last handled message was appended, by the processor clock',
      withDeadline,
      async () => {
        const handling = pausedAt(2n);
        const handledUpTo = await appendGuestAt(appendedAt);

        await given((observability) => {
          const consumer = postgreSQLEventStoreConsumer({
            connectionString,
            observability,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: 'cart-summary',
            clock: { now: () => appendedAt.getTime() + 30_000 },
            eachMessage: handling.eachMessage,
          });
          return consumer;
        })
          .when(async (consumer, { meter }) => {
            const running = consumer.start();
            await consumer.whenProcessed(handledUpTo);
            await appendGuests(2);
            await handling.reached;
            await meter.collect();
            handling.release();
            await consumer.stop();
            await running;
          })
          .then(({ metrics }) =>
            metrics
              .haveGaugeNamed(lagDuration)
              .recordedValues([30])
              .hasAttributes({
                [EmmettAttributes.processor.id]: 'cart-summary',
              })
              .hasUnit('s'),
          );
      },
    );

    void it(
      'forwards the store clock to consumers even when clock is undefined',
      withDeadline,
      async () => {
        const handling = pausedAt(2n);
        const handledUpTo = await appendGuestAt(appendedAt);
        const clockedStore = getPostgreSQLEventStore({
          driver: pgEventStoreDriver,
          connectionString,
          clock: { now: () => appendedAt.getTime() + 30_000 },
        });

        try {
          await given((observability) => {
            const consumer = clockedStore.consumer({
              observability,
              clock: undefined,
            });
            consumer.reactor<GuestStayEvent>({
              processorId: 'inherited-clock',
              eachMessage: handling.eachMessage,
            });
            return consumer;
          })
            .when(async (consumer, { meter }) => {
              const running = consumer.start();
              await consumer.whenProcessed(handledUpTo);
              await appendGuests(2);
              await handling.reached;
              await meter.collect();
              handling.release();
              await consumer.stop();
              await running;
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
        } finally {
          await clockedStore.close();
        }
      },
    );

    void it(
      'records zero lag duration once the processor has handled up to the last message',
      withDeadline,
      async () => {
        const handling = pausedAt(2n);
        const handledUpTo = await appendGuestAt(appendedAt);

        await given((observability) => {
          const consumer = postgreSQLEventStoreConsumer({
            connectionString,
            observability,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: 'cart-summary',
            clock: { now: () => appendedAt.getTime() + 30_000 },
            eachMessage: handling.eachMessage,
          });
          return consumer;
        })
          .when(async (consumer, { meter }) => {
            const running = consumer.start();
            await consumer.whenProcessed(handledUpTo);
            const last = await appendGuests(2);
            await handling.reached;
            await meter.collect();
            handling.release();
            await consumer.whenProcessed(last);
            await meter.collect();
            await consumer.stop();
            await running;
            return meter.gauges
              .filter((gauge) => gauge.name === lagDuration)
              .map((gauge) => gauge.value);
          })
          .then(({ result }) => assertDeepEqual(result, [30, 0]));
      },
    );
  },
);

type GuestCheckedIn = Event<'GuestCheckedIn', { guestId: string }>;
type GuestCheckedOut = Event<'GuestCheckedOut', { guestId: string }>;

type GuestStayEvent = GuestCheckedIn | GuestCheckedOut;

type ProductItemAdded = Event<
  'ProductItemAdded',
  { productId: string },
  { messageId?: string }
>;
