import { dumbo, SQL, type Dumbo } from '@event-driven-io/dumbo';
import {
  assertDeepEqual,
  assertEqual,
  CommandHandler,
  EmmettError,
  EventStoreBehaviours,
  isExpectedVersionConflictError,
  NoRetries,
  projections,
  WrapEventStore,
  type Event,
  Scheduler,
} from '@event-driven-io/emmett';
import { postgreSQLProjection } from '../projections';
import { v4 as uuid } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import {
  postgreSQLConnectionModes,
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../../testing/postgreSQLTestDatabase';
import {
  getPostgreSQLEventStore,
  type PostgresEventStore,
} from '../postgreSQLEventStore';
import {
  PostgreSQLEventStoreCheckpoint,
  readProcessorCheckpoint,
} from '../schema';
import { postgreSQLEventStoreConsumer } from './postgreSQLEventStoreConsumer';
import { pgDumboDriver } from '@event-driven-io/dumbo/pg';
import { pgEventStoreDriver } from '../../pg';

const withDeadline = { timeout: 30000 };

void describe.each(postgreSQLConnectionModes)(
  'PostgreSQL processor transaction handling (%s)',
  (mode) => {
    let database: PostgreSQLTestDatabase;
    let connectionString: string;
    let eventStore: PostgresEventStore;
    let observerPool: Dumbo;

    beforeAll(async () => {
      database = await sharedPostgreSQLDatabase(mode);
      connectionString = database.connectionString;
      eventStore = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
      });
      await eventStore.schema.migrate();
      observerPool = dumbo({
        driver: pgDumboDriver,
        connectionString,
      });
    }, 120000);

    beforeEach(async () => {
      await eventStore.schema.dangerous.truncate({
        resetSequences: true,
        truncateProjections: true,
      });
    });

    afterAll(async () => {
      await observerPool?.close();
      await eventStore?.close();
      await database?.close();
    });

    void it(
      'keeps messages appended through the handler context uncommitted until the processing transaction commits',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const reactionStream = `reaction-${guestId}`;
        const appendResult = await eventStore.appendToStream(
          `guestStay-${guestId}`,
          [{ type: 'GuestCheckedIn', data: { guestId } }],
        );

        const visibleToOtherConnectionsDuringHandling: number[] = [];

        // When
        await using consumer = postgreSQLEventStoreConsumer({
          scheduler,
          connectionString,
        });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          stopAfter: (event) =>
            event.metadata.globalPosition ===
            appendResult.lastEventGlobalPosition,
          eachMessage: async (event, context) => {
            await context.session.messageStore.appendToStream(reactionStream, [
              {
                type: 'GuestCheckedOut',
                data: { guestId: event.data.guestId },
              },
            ]);

            const seen = await eventStore.readStream(reactionStream);
            visibleToOtherConnectionsDuringHandling.push(seen.events.length);
          },
        });

        await scheduler.advanceUntil(consumer.start());

        // Then
        assertEqual(1, visibleToOtherConnectionsDuringHandling.length);
        assertEqual(0, visibleToOtherConnectionsDuringHandling[0]);

        const committed = await eventStore.readStream(reactionStream);
        assertEqual(1, committed.events.length);
      },
    );

    void it(
      'rolls back the whole batch and keeps the checkpoint before it when a handler throws',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const otherGuestId = uuid();
        const reactionStream = `reaction-${guestId}`;
        const processorId = uuid();

        await eventStore.appendToStream(`guestStay-${guestId}`, [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
        ]);

        await using consumer = postgreSQLEventStoreConsumer({
          scheduler,
          connectionString,
        });
        consumer.reactor<GuestStayEvent>({
          processorId,
          canHandle: ['GuestCheckedIn'],
          eachMessage: async (event, context) => {
            await context.session.messageStore.appendToStream(reactionStream, [
              {
                type: 'GuestCheckedOut',
                data: { guestId: event.data.guestId },
              },
            ]);
            if (event.data.guestId === otherGuestId)
              throw new Error('handler failed');
          },
        });

        // When

        await scheduler.advanceUntil(consumer.start());

        // Then
        const reactions = await eventStore.readStream(reactionStream);
        assertEqual(0, reactions.events.length);

        const { lastProcessedCheckpoint } = await readProcessorCheckpoint(
          observerPool.execute,
          { processorId },
        );
        assertEqual(
          PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint(
            PostgreSQLEventStoreCheckpoint.default,
          ),
          lastProcessedCheckpoint,
        );
      },
    );
    void it(
      'rolls back the appends of the batch when storing its checkpoint failed',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const reactionStream = `reaction-${guestId}`;
        const processorId = uuid();
        const checkpointFailures =
          EventStoreBehaviours.failsOnTheNextCheckpoints();
        await using wrapped = WrapEventStore(eventStore, {
          behaviours: [checkpointFailures],
        });

        await eventStore.appendToStream(`guestStay-${guestId}`, [
          { type: 'GuestCheckedIn', data: { guestId } },
        ]);

        const consumer = wrapped.consumer({ scheduler });
        consumer.reactor<GuestStayEvent>({
          processorId,
          canHandle: ['GuestCheckedIn'],
          eachMessage: async (event, context) => {
            await context.session.messageStore.appendToStream(reactionStream, [
              {
                type: 'GuestCheckedOut',
                data: { guestId: event.data.guestId },
              },
            ]);
          },
        });

        checkpointFailures.times(
          1,
          new EmmettError('The process stopped before storing the checkpoint'),
        );

        // When

        await scheduler.advanceUntil(consumer.start());

        // Then
        const reactions = await eventStore.readStream(reactionStream);
        assertEqual(0, reactions.events.length);

        const { lastProcessedCheckpoint } = await readProcessorCheckpoint(
          observerPool.execute,
          { processorId },
        );
        assertEqual(
          PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint(
            PostgreSQLEventStoreCheckpoint.default,
          ),
          lastProcessedCheckpoint,
        );
      },
    );

    void it(
      'retries a reactor whose append in the processing transaction conflicted',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const reactionStream = `reaction-${guestId}`;
        let attempts = 0;
        const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
        await using wrapped = WrapEventStore(eventStore, {
          behaviours: [conflicts],
        });

        await eventStore.appendToStream(`guestStay-${guestId}`, [
          { type: 'GuestCheckedIn', data: { guestId } },
        ]);

        const consumer = wrapped.consumer({ scheduler });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          canHandle: ['GuestCheckedIn'],
          retry: {
            retries: 1,
            minTimeout: 0,
            shouldRetryError: isExpectedVersionConflictError,
          },
          stopAfter: (event) => event.data.guestId === guestId,
          eachMessage: async (event, context) => {
            attempts++;
            await context.session.messageStore.appendToStream(reactionStream, [
              {
                type: 'GuestCheckedOut',
                data: { guestId: event.data.guestId },
              },
            ]);
          },
        });

        conflicts.times(1);

        // When

        await scheduler.advanceUntil(consumer.start());

        // Then
        const { events } = await eventStore.readStream(reactionStream);
        assertEqual(2, attempts);
        assertDeepEqual(
          [{ guestId }],
          events.map(({ data }) => data),
        );
      },
    );

    void it(
      'retries a reactor whose command handler conflicted in the processing transaction',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const reactionStream = `reaction-${guestId}`;
        let attempts = 0;
        const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
        await using wrapped = WrapEventStore(eventStore, {
          behaviours: [conflicts],
        });
        const handle = CommandHandler({
          evolve: (state: null) => state,
          initialState: () => null,
          retry: NoRetries,
        });

        await eventStore.appendToStream(`guestStay-${guestId}`, [
          { type: 'GuestCheckedIn', data: { guestId } },
        ]);

        const consumer = wrapped.consumer({ scheduler });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          canHandle: ['GuestCheckedIn'],
          stopAfter: (event) => event.data.guestId === guestId,
          eachMessage: async (event, context) => {
            attempts++;
            await handle(context.session.messageStore, reactionStream, () => [
              {
                type: 'GuestCheckedOut',
                data: { guestId: event.data.guestId },
              },
            ]);
          },
        });

        conflicts.times(1);

        // When

        await scheduler.advanceUntil(consumer.start());

        // Then
        const { events } = await eventStore.readStream(reactionStream);
        assertEqual(2, attempts);
        assertDeepEqual(
          [{ guestId }],
          events.map(({ data }) => data),
        );
      },
    );

    void it(
      'retries a reactor in a new transaction after its handler wrote with SQL and then failed',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const tableName = `guest_attempts_${uuid().replaceAll('-', '_')}`;
        let attempts = 0;

        await observerPool.execute.command(
          SQL`CREATE TABLE ${SQL.identifier(tableName)} (guest_id TEXT PRIMARY KEY, attempt INT NOT NULL)`,
        );
        await eventStore.appendToStream(`guestStay-${guestId}`, [
          { type: 'GuestCheckedIn', data: { guestId } },
        ]);

        await using consumer = postgreSQLEventStoreConsumer({
          scheduler,
          connectionString,
        });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          canHandle: ['GuestCheckedIn'],
          retry: { retries: 1, minTimeout: 0 },
          stopAfter: (event) => event.data.guestId === guestId,
          eachMessage: async (event, context) => {
            attempts++;
            await context.execute.command(
              SQL`INSERT INTO ${SQL.identifier(tableName)} (guest_id, attempt) VALUES (${event.data.guestId}, ${attempts})`,
            );
            if (attempts === 1) throw new Error('transient handler failure');
          },
        });

        // When

        await scheduler.advanceUntil(consumer.start());

        // Then
        const rows = await observerPool.execute.query<{
          guest_id: string;
          attempt: number;
        }>(SQL`SELECT guest_id, attempt FROM ${SQL.identifier(tableName)}`);
        assertEqual(2, attempts);
        assertDeepEqual([{ guest_id: guestId, attempt: 2 }], rows.rows);
      },
    );

    void it(
      'handles the rolled back batch again when the consumer starts again',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const otherGuestId = uuid();
        const reactionStream = `reaction-${guestId}`;
        let failed = false;

        await eventStore.appendToStream(`guestStay-${guestId}`, [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
        ]);

        await using consumer = postgreSQLEventStoreConsumer({
          scheduler,
          connectionString,
        });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          canHandle: ['GuestCheckedIn'],
          stopAfter: (event) => event.data.guestId === otherGuestId,
          eachMessage: async (event, context) => {
            await context.session.messageStore.appendToStream(reactionStream, [
              {
                type: 'GuestCheckedOut',
                data: { guestId: event.data.guestId },
              },
            ]);
            if (event.data.guestId === otherGuestId && !failed) {
              failed = true;
              throw new Error('handler failed');
            }
          },
        });

        // When

        await scheduler.advanceUntil(consumer.start());
        await scheduler.advanceUntil(consumer.start());

        // Then
        const { events } = await eventStore.readStream(reactionStream);
        assertDeepEqual(
          [{ guestId }, { guestId: otherGuestId }],
          events.map(({ data }) => data),
        );
      },
    );

    void it(
      'runs the inline projections and the commit hook of the store for appends through the handler context',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const reactionStream = `reaction-${guestId}`;
        const appendResult = await eventStore.appendToStream(
          `guestStay-${guestId}`,
          [{ type: 'GuestCheckedIn', data: { guestId } }],
        );
        const projected: string[] = [];
        const hooked: string[] = [];
        let handled = false;

        await using store = getPostgreSQLEventStore({
          driver: pgEventStoreDriver,
          connectionString,
          projections: projections.inline([
            postgreSQLProjection<GuestCheckedOut>({
              name: `reactions_${uuid().replaceAll('-', '_')}`,
              canHandle: ['GuestCheckedOut'],
              handle: (events) => {
                projected.push(...events.map((event) => event.data.guestId));
              },
            }),
          ]),
          hooks: {
            onBeforeCommit: (messages): void => {
              hooked.push(...messages.map((message) => message.type));
            },
          },
        });
        const consumer = store.consumer({ scheduler });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          canHandle: ['GuestCheckedIn'],
          stopAfter: (event) =>
            event.metadata.globalPosition ===
            appendResult.lastEventGlobalPosition,
          eachMessage: async (event, context) => {
            await context.session.messageStore.appendToStream(reactionStream, [
              {
                type: 'GuestCheckedOut',
                data: { guestId: event.data.guestId },
              },
            ]);
            handled = true;
          },
        });

        // When

        await scheduler.advanceUntil(consumer.start());

        // Then
        assertEqual(true, handled);
        assertDeepEqual([guestId], projected);
        assertEqual(true, hooked.includes('GuestCheckedOut'));
      },
    );
  },
);

type GuestCheckedIn = Event<'GuestCheckedIn', { guestId: string }>;
type GuestCheckedOut = Event<'GuestCheckedOut', { guestId: string }>;

type GuestStayEvent = GuestCheckedIn | GuestCheckedOut;
