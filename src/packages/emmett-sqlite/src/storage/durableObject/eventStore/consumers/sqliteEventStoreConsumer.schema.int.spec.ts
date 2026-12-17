import type { DurableObjectStorage } from '@cloudflare/workers-types';
import {
  count,
  dumboSchema,
  PendingMigrationsError,
  SQL,
  sqlMigration,
  SQLTableReference,
} from '@event-driven-io/dumbo';
import {
  cloudflareDurableObjectSQLitePool,
  sqliteTableName,
  tableExists,
  type CloudflareDurableObjectSQLiteConnectionPool,
} from '@event-driven-io/dumbo/cloudflare';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertIsNotNull,
  assertRejects,
  assertTrue,
  Clock,
  type Event,
  inMemoryReactor,
  WorkflowHandler,
  type WorkflowOptions,
  workflowStreamName,
  Scheduler,
} from '@event-driven-io/emmett';
import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { v4 as uuid } from 'uuid';
import { aroundEach, describe, it } from 'vitest';
import { durableObjectEventStoreDriver } from '../..';
import {
  GroupCheckoutWorkflow,
  type GroupCheckout,
  type GroupCheckoutInput,
  type GroupCheckoutOutput,
} from '../../../../testing/groupCheckout.domain';
import { getSQLiteEventStore } from '../../../../eventStore/SQLiteEventStore';
import { readProcessorCheckpoint } from '../../../../eventStore/schema';
import {
  messagesTable,
  processorsTable,
} from '../../../../eventStore/schema/typing';
import { pongoClient } from '@event-driven-io/pongo';
import {
  pongoSingleStreamProjection,
  sqliteRawSQLProjection,
} from '../../../../eventStore/projections';
import { sqliteEventStoreConsumer } from '../../../../eventStore/consumers/sqliteEventStoreConsumer';
import { pongoDriverOf } from '../../../../eventStore/eventStoreDriver';

const withDeadline = { timeout: 30000 };

const { column, table } = dumboSchema;
const { Text } = SQL.column.type;

const workflowProcessorOptions: WorkflowOptions<
  GroupCheckoutInput,
  GroupCheckout,
  GroupCheckoutOutput
> = {
  workflow: GroupCheckoutWorkflow,
  getWorkflowId: (input) =>
    (input.data as { groupCheckoutId?: string }).groupCheckoutId ?? null,
  inputs: {
    commands: ['InitiateGroupCheckout', 'TimeoutGroupCheckout'],
    events: ['GuestCheckedOut', 'GuestCheckoutFailed'],
  },
  outputs: {
    commands: ['CheckOut'],
    events: [
      'GroupCheckoutCompleted',
      'GroupCheckoutFailed',
      'GroupCheckoutTimedOut',
    ],
  },
};

const handleWorkflowWithSeparateInbox = WorkflowHandler({
  ...workflowProcessorOptions,
  separateInputInboxFromProcessing: true,
});

void describe('SQLite event store consumer schema configuration', () => {
  const databaseSchemaName = 'events';

  let storage: DurableObjectStorage;
  let pool: CloudflareDurableObjectSQLiteConnectionPool;

  aroundEach(async (runTest) => {
    const stub = env.TEST_OBJECT.get(env.TEST_OBJECT.newUniqueId());

    await runInDurableObject(stub, async (_instance, state) => {
      storage = state.storage;
      pool = cloudflareDurableObjectSQLitePool({
        storage,
        transactionOptions: {
          allowNestedTransactions: true,
        },
      });

      try {
        await runTest();
      } finally {
        await pool.close();
      }
    });
  });

  void it(
    'keeps processor checkpoints in the configured event-store schema',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const processorId = `processor:${uuid()}`;
      await using eventStore = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
        schema: { autoMigration: 'CreateOrUpdate', databaseSchemaName },
      });
      const consumer = eventStore.consumer<GuestStayEvent>({
        scheduler,
        stopWhen: { noMessagesLeft: true },
      });
      consumer.reactor({
        processorId,
        canHandle: ['GuestCheckedIn'],
        eachMessage: () => {},
      });

      await eventStore.appendToStream(`guestStay-${uuid()}`, [
        { type: 'GuestCheckedIn', data: { guestId: uuid() } },
      ]);

      await scheduler.advanceUntil(consumer.start());

      const { lastProcessedCheckpoint } = await readProcessorCheckpoint(
        pool.execute,
        { processorId, databaseSchemaName },
      );

      assertIsNotNull(lastProcessedCheckpoint);
      assertFalse(await tableExists(pool.execute, processorsTable.name));
    },
  );

  void it(
    'keeps messages stored by workflow processors in the configured event-store schema',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const groupCheckoutId = uuid();
      await using eventStore = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
        schema: { autoMigration: 'None', databaseSchemaName },
      });
      await eventStore.schema.migrate();
      await handleWorkflowWithSeparateInbox(
        eventStore,
        initiateGroupCheckout(groupCheckoutId),
      );

      const consumer = eventStore.consumer({ scheduler });
      consumer.workflowProcessor<
        GroupCheckoutInput,
        GroupCheckout,
        GroupCheckoutOutput
      >({
        ...workflowProcessorOptions,
        separateInputInboxFromProcessing: true,
        stopAfter: (message) =>
          message.type === 'GroupCheckoutInitiated' &&
          message.data.groupCheckoutId === groupCheckoutId,
      });

      await scheduler.advanceUntil(consumer.start());

      assertDeepEqual(
        [
          'GroupCheckoutWorkflow:InitiateGroupCheckout',
          'GroupCheckoutInitiated',
          'CheckOut',
          'CheckOut',
        ],
        await messageTypesInStream(workflowStream(groupCheckoutId)),
      );
      assertFalse(await tableExists(pool.execute, messagesTable.name));
    },
  );

  void it(
    'keeps messages stored by directly created consumers in the configured event-store schema',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const groupCheckoutId = uuid();
      await using eventStore = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
        schema: { autoMigration: 'None', databaseSchemaName },
      });
      await eventStore.schema.migrate();
      await handleWorkflowWithSeparateInbox(
        eventStore,
        initiateGroupCheckout(groupCheckoutId),
      );

      await using consumer = sqliteEventStoreConsumer({
        scheduler,
        driver: durableObjectEventStoreDriver,
        storage,
        schema: { databaseSchemaName },
      });
      consumer.workflowProcessor<
        GroupCheckoutInput,
        GroupCheckout,
        GroupCheckoutOutput
      >({
        ...workflowProcessorOptions,
        separateInputInboxFromProcessing: true,
        stopAfter: (message) =>
          message.type === 'GroupCheckoutInitiated' &&
          message.data.groupCheckoutId === groupCheckoutId,
      });

      await scheduler.advanceUntil(consumer.start());

      assertDeepEqual(
        [
          'GroupCheckoutWorkflow:InitiateGroupCheckout',
          'GroupCheckoutInitiated',
          'CheckOut',
          'CheckOut',
        ],
        await messageTypesInStream(workflowStream(groupCheckoutId)),
      );
      assertFalse(await tableExists(pool.execute, messagesTable.name));
    },
  );

  void it(
    'keeps events appended through a session in the configured event-store schema',
    withDeadline,
    async () => {
      const guestId = uuid();
      const streamName = `guestStay-${guestId}`;
      await using eventStore = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
        schema: { autoMigration: 'CreateOrUpdate', databaseSchemaName },
      });

      await eventStore.withSession(({ eventStore }) =>
        eventStore.appendToStream(streamName, [
          { type: 'GuestCheckedIn', data: { guestId } },
        ]),
      );

      assertEqual(1, await messagesInStream(streamName));
      assertFalse(await tableExists(pool.execute, messagesTable.name));
    },
  );

  void it(
    'keeps events appended through a supplied Dumbo pool in the configured event-store schema',
    withDeadline,
    async () => {
      const guestId = uuid();
      const streamName = `guestStay-${guestId}`;
      await using eventStore = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
        pool,
        schema: { autoMigration: 'CreateOrUpdate', databaseSchemaName },
      });

      await eventStore.appendToStream(streamName, [
        { type: 'GuestCheckedIn', data: { guestId } },
      ]);

      assertEqual(1, await messagesInStream(streamName));
      assertFalse(await tableExists(pool.execute, messagesTable.name));
    },
  );

  void it(
    'reads events from the event-store schema and stores async Pongo projections in the projection schema',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const projectionsDatabaseSchemaName = 'read_models';
      const collectionName = 'shopping_cart_summary';
      const streamName = `shopping_cart-${uuid()}`;
      await using eventStore = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
        schema: {
          autoMigration: 'None',
          databaseSchemaName,
          projectionsDatabaseSchemaName,
        },
        projections: [
          {
            type: 'async',
            projection: guestStaySummaryProjection(collectionName),
          },
        ],
      });

      await eventStore.schema.migrate();
      await eventStore.appendToStream(streamName, [
        { type: 'GuestCheckedIn', data: { guestId: uuid() } },
      ]);

      await using consumer = eventStore.consumer<GuestStayEvent>({
        scheduler,
        includeAsyncProjections: true,
        stopWhen: { noMessagesLeft: true },
      });

      await scheduler.advanceUntil(consumer.start());

      assertDeepEqual(
        { _id: streamName, _version: 1n, checkedInCount: 1 },
        await summaryIn(
          projectionsDatabaseSchemaName,
          collectionName,
          streamName,
        ),
      );
      assertFalse(await tableExists(pool.execute, collectionName));
      assertFalse(
        await tableExists(
          pool.execute,
          sqliteTableName({ databaseSchemaName, tableName: collectionName }),
        ),
      );
    },
  );

  void it(
    'records projector migrations in the event-store schema when the projector sets its own schema names and autoMigration',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const projectionsDatabaseSchemaName = 'read_models';
      const collectionName = 'shopping_cart_summary';
      await using eventStore = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
        schema: { autoMigration: 'None', databaseSchemaName },
      });

      await eventStore.schema.migrate();

      const consumer = eventStore.consumer<GuestStayEvent>({
        scheduler,
        stopWhen: { noMessagesLeft: true },
      });
      consumer.projector({
        processorId: `processor:${uuid()}`,
        projection: guestStaySummaryProjection(collectionName),
        migrationOptions: {
          databaseSchemaName,
          projectionsDatabaseSchemaName,
          autoMigration: 'CreateOrUpdate',
        },
      });

      await scheduler.advanceUntil(consumer.start());

      assertTrue(
        await tableExists(
          pool.execute,
          sqliteTableName({
            databaseSchemaName: projectionsDatabaseSchemaName,
            tableName: collectionName,
          }),
        ),
      );
      assertTrue(
        (await migrationNames(databaseSchemaName)).some((name) =>
          name.includes(collectionName),
        ),
      );
    },
  );

  void it(
    'creates no projection tables when the projector sets its own schema names without autoMigration and the event store skips migrations',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const projectionsDatabaseSchemaName = 'read_models';
      const collectionName = 'shopping_cart_summary';
      await using eventStore = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
        schema: { autoMigration: 'None', databaseSchemaName },
      });

      await eventStore.schema.migrate();

      const consumer = eventStore.consumer<GuestStayEvent>({
        scheduler,
        stopWhen: { noMessagesLeft: true },
      });
      consumer.projector({
        processorId: `processor:${uuid()}`,
        projection: guestStaySummaryProjection(collectionName),
        migrationOptions: {
          databaseSchemaName,
          projectionsDatabaseSchemaName,
        },
      });

      await scheduler.advanceUntil(consumer.start());

      assertFalse(
        await tableExists(
          pool.execute,
          sqliteTableName({
            databaseSchemaName: projectionsDatabaseSchemaName,
            tableName: collectionName,
          }),
        ),
      );
    },
  );

  void it(
    "creates the projection in the projector's own projections schema when the projector sets its own schema names without autoMigration",
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const projectionsDatabaseSchemaName = 'read_models';
      const collectionName = 'shopping_cart_summary';
      await using consumer = sqliteEventStoreConsumer({
        scheduler,
        driver: durableObjectEventStoreDriver,
        storage,
        stopWhen: { noMessagesLeft: true },
        schema: { databaseSchemaName },
      });
      consumer.projector({
        processorId: `processor:${uuid()}`,
        projection: guestStaySummaryProjection(collectionName),
        migrationOptions: {
          databaseSchemaName,
          projectionsDatabaseSchemaName,
        },
      });

      await scheduler.advanceUntil(consumer.start());

      assertTrue(
        await tableExists(
          pool.execute,
          sqliteTableName({
            databaseSchemaName: projectionsDatabaseSchemaName,
            tableName: collectionName,
          }),
        ),
      );
      assertTrue(
        (await migrationNames(databaseSchemaName)).some((name) =>
          name.includes(collectionName),
        ),
      );
    },
  );

  const summaryIn = (
    databaseSchemaName: string,
    collectionName: string,
    streamName: string,
  ) =>
    pool.withConnection(async (connection) => {
      const driver = pongoDriverOf(durableObjectEventStoreDriver);
      const pongo = pongoClient({
        driver,
        connectionOptions: { connection },
        defaultSchemaName: databaseSchemaName,
      });
      try {
        return await pongo
          .db()
          .collection<GuestStaySummary>(collectionName)
          .findOne({ _id: streamName });
      } finally {
        await pongo.close();
      }
    });

  const initiateGroupCheckout = (groupCheckoutId: string) => ({
    type: 'InitiateGroupCheckout' as const,
    kind: 'Command' as const,
    data: {
      groupCheckoutId,
      clerkId: 'clerk-1',
      guestStayAccountIds: [uuid(), uuid()],
      now: Clock.nowDate(),
    },
  });

  const workflowStream = (groupCheckoutId: string): string =>
    workflowStreamName({
      workflowName: 'GroupCheckoutWorkflow',
      workflowId: groupCheckoutId,
    });

  const messageTypesInStream = async (
    streamName: string,
  ): Promise<string[]> => {
    const result = await pool.execute.query<{ message_type: string }>(
      SQL`
        SELECT message_type
        FROM ${SQLTableReference.from({
          databaseSchemaName,
          tableName: messagesTable.name,
        })}
        WHERE stream_id = ${streamName}
        ORDER BY global_position
      `,
    );

    return result.rows.map((row) => row.message_type);
  };

  void it(
    "does not migrate the store's projections again when its consumer starts after the store migrated",
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const collectionName = 'guest_stay_summary';
      await using eventStore = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
        schema: { autoMigration: 'CreateOrUpdate', databaseSchemaName },
        projections: [
          {
            type: 'async',
            projection: guestStaySummaryProjection(collectionName),
          },
        ],
      });

      await eventStore.schema.migrate();
      await dropTableWithMigrations(databaseSchemaName, collectionName);

      await using consumer = eventStore.consumer<GuestStayEvent>({
        scheduler,
        includeAsyncProjections: true,
        stopWhen: { noMessagesLeft: true },
      });

      await scheduler.advanceUntil(consumer.start());

      assertFalse(
        await tableExists(
          pool.execute,
          sqliteTableName({ databaseSchemaName, tableName: collectionName }),
        ),
      );
    },
  );

  void it(
    "migrates the store's projections when its consumer starts before the store migrated",
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const collectionName = 'guest_stay_summary';
      await using eventStore = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
        schema: { autoMigration: 'CreateOrUpdate', databaseSchemaName },
        projections: [
          {
            type: 'async',
            projection: guestStaySummaryProjection(collectionName),
          },
        ],
      });

      await using consumer = eventStore.consumer<GuestStayEvent>({
        scheduler,
        includeAsyncProjections: true,
        stopWhen: { noMessagesLeft: true },
      });

      await scheduler.advanceUntil(consumer.start());

      assertTrue(
        await tableExists(
          pool.execute,
          sqliteTableName({ databaseSchemaName, tableName: collectionName }),
        ),
      );
      assertDeepEqual([], (await eventStore.schema.migrate()).applied);
    },
  );

  void it(
    "migrates the store's projections when the consumer sets its own autoMigration and the store skips migrations",
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const collectionName = 'guest_stay_summary';
      await using eventStoreWithoutProjections = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
        schema: { autoMigration: 'None', databaseSchemaName },
      });
      await using eventStore = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
        schema: { autoMigration: 'None', databaseSchemaName },
        projections: [
          {
            type: 'async',
            projection: guestStaySummaryProjection(collectionName),
          },
        ],
      });

      await eventStoreWithoutProjections.schema.migrate();

      await using consumer = eventStore.consumer<GuestStayEvent>({
        scheduler,
        includeAsyncProjections: true,
        stopWhen: { noMessagesLeft: true },
        schema: { autoMigration: 'CreateOrUpdate' },
      });

      await scheduler.advanceUntil(consumer.start());

      assertTrue(
        await tableExists(
          pool.execute,
          sqliteTableName({ databaseSchemaName, tableName: collectionName }),
        ),
      );
    },
  );

  void it(
    "fails to start the consumer when the store's projection migrations are pending and the store ensures migrations",
    withDeadline,
    async () => {
      const collectionName = 'guest_stay_summary';
      await using eventStoreWithoutProjections = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
        schema: { autoMigration: 'None', databaseSchemaName },
      });
      await using eventStore = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
        schema: { autoMigration: 'EnsureMigrated', databaseSchemaName },
        projections: [
          {
            type: 'async',
            projection: guestStaySummaryProjection(collectionName),
          },
        ],
      });

      await eventStoreWithoutProjections.schema.migrate();

      await using consumer = eventStore.consumer<GuestStayEvent>({
        includeAsyncProjections: true,
        stopWhen: { noMessagesLeft: true },
      });

      await assertRejects(
        consumer.start(),
        (error) =>
          error instanceof PendingMigrationsError &&
          error.pendingMigrations.some(({ name }) =>
            name.includes(collectionName),
          ),
      );

      assertFalse(
        await tableExists(
          pool.execute,
          sqliteTableName({ databaseSchemaName, tableName: collectionName }),
        ),
      );
    },
  );

  void it(
    "migrates the store's projections when its consumer runs only the user's own processors",
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const collectionName = 'guest_stay_summary';
      await using eventStore = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
        schema: { autoMigration: 'CreateOrUpdate', databaseSchemaName },
        projections: [
          {
            type: 'async',
            projection: guestStaySummaryProjection(collectionName),
          },
        ],
      });

      await using consumer = eventStore.consumer<GuestStayEvent>({
        scheduler,
        stopWhen: { noMessagesLeft: true },
        processors: [
          inMemoryReactor<GuestStayEvent>({
            processorId: `processor:${uuid()}`,
            eachMessage: () => {},
          }),
        ],
      });

      await scheduler.advanceUntil(consumer.start());

      assertTrue(
        await tableExists(
          pool.execute,
          sqliteTableName({ databaseSchemaName, tableName: collectionName }),
        ),
      );
      assertDeepEqual([], (await eventStore.schema.migrate()).applied);
    },
  );

  void it(
    "creates the event store schema and its projectors' projections when a consumer created without the store starts",
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const collectionName = 'guest_stay_summary';
      await using consumer = sqliteEventStoreConsumer({
        scheduler,
        driver: durableObjectEventStoreDriver,
        storage,
        stopWhen: { noMessagesLeft: true },
        schema: { databaseSchemaName },
      });
      consumer.projector({
        processorId: `processor:${uuid()}`,
        projection: guestStaySummaryProjection(collectionName),
      });

      await scheduler.advanceUntil(consumer.start());

      assertTrue(
        await tableExists(
          pool.execute,
          sqliteTableName({
            databaseSchemaName,
            tableName: messagesTable.name,
          }),
        ),
      );
      assertTrue(
        await tableExists(
          pool.execute,
          sqliteTableName({ databaseSchemaName, tableName: collectionName }),
        ),
      );
    },
  );

  void it(
    "creates no event store schema when one of its projectors' projections fails to migrate",
    withDeadline,
    async () => {
      const tableName = 'guest_stays';
      await using consumer = sqliteEventStoreConsumer({
        driver: durableObjectEventStoreDriver,
        storage,
        stopWhen: { noMessagesLeft: true },
        schema: { databaseSchemaName },
      });
      consumer.projector({
        processorId: `processor:${uuid()}`,
        projection: sqliteRawSQLProjection<GuestCheckedIn>({
          name: tableName,
          canHandle: ['GuestCheckedIn'],
          migrations: [
            sqlMigration(`test:${tableName}:invalid`, [
              SQL`CREATE TABLE ${SQL.identifier(tableName)} (`,
            ]),
          ],
          evolve: () => SQL`SELECT 1;`,
        }),
      });

      await assertRejects(consumer.start());

      assertFalse(
        await tableExists(
          pool.execute,
          sqliteTableName({
            databaseSchemaName,
            tableName: messagesTable.name,
          }),
        ),
      );
    },
  );

  void it(
    'creates no event store schema when a projector with its own migration options fails to migrate its projection',
    withDeadline,
    async () => {
      const projectionsDatabaseSchemaName = 'read_models';
      const tableName = 'guest_stays';
      await using consumer = sqliteEventStoreConsumer({
        driver: durableObjectEventStoreDriver,
        storage,
        stopWhen: { noMessagesLeft: true },
        schema: { databaseSchemaName },
      });
      consumer.projector({
        processorId: `processor:${uuid()}`,
        projection: sqliteRawSQLProjection<GuestCheckedIn>({
          name: tableName,
          canHandle: ['GuestCheckedIn'],
          migrations: [
            sqlMigration(`test:${tableName}:invalid`, [
              SQL`CREATE TABLE ${SQLTableReference.from({ databaseSchemaName: projectionsDatabaseSchemaName, tableName })} (`,
            ]),
          ],
          evolve: () => SQL`SELECT 1;`,
        }),
        migrationOptions: {
          databaseSchemaName,
          projectionsDatabaseSchemaName,
        },
      });

      await assertRejects(consumer.start());

      assertFalse(
        await tableExists(
          pool.execute,
          sqliteTableName({
            databaseSchemaName,
            tableName: messagesTable.name,
          }),
        ),
      );
    },
  );

  void it(
    'fails to start the consumer when a projector ensures migrations with its own migration options and its projection is not migrated',
    withDeadline,
    async () => {
      const collectionName = 'guest_stay_summary';
      await using consumer = sqliteEventStoreConsumer({
        driver: durableObjectEventStoreDriver,
        storage,
        stopWhen: { noMessagesLeft: true },
        schema: { databaseSchemaName },
      });
      consumer.projector({
        processorId: `processor:${uuid()}`,
        projection: guestStaySummaryProjection(collectionName),
        migrationOptions: {
          databaseSchemaName,
          autoMigration: 'EnsureMigrated',
        },
      });

      await assertRejects(
        consumer.start(),
        (error) =>
          error instanceof PendingMigrationsError &&
          error.pendingMigrations.some(({ name }) =>
            name.includes(collectionName),
          ),
      );

      assertFalse(
        await tableExists(
          pool.execute,
          sqliteTableName({ databaseSchemaName, tableName: collectionName }),
        ),
      );
    },
  );

  void it(
    'projects events when a projector ensures migrations with its own migration options and its projection is migrated',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const collectionName = 'guest_stay_summary';
      const projection = guestStaySummaryProjection(collectionName);
      await using eventStore = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
        schema: { autoMigration: 'None', databaseSchemaName },
        projections: [{ type: 'async', projection }],
      });

      await eventStore.schema.migrate();

      await using consumer = sqliteEventStoreConsumer({
        scheduler,
        driver: durableObjectEventStoreDriver,
        storage,
        schema: { databaseSchemaName },
      });
      consumer.projector({
        processorId: `processor:${uuid()}`,
        projection,
        migrationOptions: {
          databaseSchemaName,
          autoMigration: 'EnsureMigrated',
        },
      });

      void consumer.start();

      await consumer.whenStarted();

      await eventStore.appendToStream(`guestStay-${uuid()}`, [
        { type: 'GuestCheckedIn', data: { guestId: uuid() } },
      ]);

      await scheduler.advanceUntil(consumer.whenCaughtUp());

      assertEqual(1, await rowsInTable(databaseSchemaName, collectionName));
    },
  );

  void it(
    "creates the reactor's tables in the event store schema when the event store's consumer starts",
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const tableName = 'sent_emails';
      await using eventStore = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
        schema: { autoMigration: 'CreateOrUpdate', databaseSchemaName },
      });

      const consumer = eventStore.consumer<GuestStayEvent>({
        scheduler,
        stopWhen: { noMessagesLeft: true },
      });
      consumer.reactor({
        processorId: `processor:${uuid()}`,
        schema: { definition: sentEmailsSchema(tableName) },
        eachMessage: () => {},
      });

      await scheduler.advanceUntil(consumer.start());

      assertTrue(
        await tableExists(
          pool.execute,
          sqliteTableName({ databaseSchemaName, tableName }),
        ),
      );
      assertFalse(await tableExists(pool.execute, tableName));
    },
  );

  void it(
    "creates the reactor's tables in the event store schema together with it when a consumer created without the store starts",
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const tableName = 'sent_emails';
      await using consumer = sqliteEventStoreConsumer({
        scheduler,
        driver: durableObjectEventStoreDriver,
        storage,
        stopWhen: { noMessagesLeft: true },
        schema: { databaseSchemaName },
      });
      consumer.reactor({
        processorId: `processor:${uuid()}`,
        schema: { definition: sentEmailsSchema(tableName) },
        eachMessage: () => {},
      });

      await scheduler.advanceUntil(consumer.start());

      assertTrue(
        await tableExists(
          pool.execute,
          sqliteTableName({
            databaseSchemaName,
            tableName: messagesTable.name,
          }),
        ),
      );
      assertTrue(
        await tableExists(
          pool.execute,
          sqliteTableName({ databaseSchemaName, tableName }),
        ),
      );
    },
  );

  void it(
    "creates the reactor's tables in the schema that its component names",
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const emailsSchemaName = 'emails';
      const tableName = 'sent_emails';
      await using consumer = sqliteEventStoreConsumer({
        scheduler,
        driver: durableObjectEventStoreDriver,
        storage,
        stopWhen: { noMessagesLeft: true },
        schema: { databaseSchemaName },
      });
      consumer.reactor({
        processorId: `processor:${uuid()}`,
        schema: {
          definition: sentEmailsSchemaIn(emailsSchemaName, tableName),
        },
        eachMessage: () => {},
      });

      await scheduler.advanceUntil(consumer.start());

      assertTrue(
        await tableExists(
          pool.execute,
          sqliteTableName({ databaseSchemaName: emailsSchemaName, tableName }),
        ),
      );
      assertFalse(
        await tableExists(
          pool.execute,
          sqliteTableName({ databaseSchemaName, tableName }),
        ),
      );
    },
  );

  void it(
    "creates the reactor's tables from the migrations the user provided",
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const tableName = 'sent_emails';
      const migrationName = `test:${tableName}:create`;
      await using consumer = sqliteEventStoreConsumer({
        scheduler,
        driver: durableObjectEventStoreDriver,
        storage,
        stopWhen: { noMessagesLeft: true },
        schema: { databaseSchemaName },
      });
      consumer.reactor({
        processorId: `processor:${uuid()}`,
        migrations: [
          sqlMigration(migrationName, [
            SQL`CREATE TABLE ${SQLTableReference.from({ databaseSchemaName, tableName })} (id TEXT PRIMARY KEY)`,
          ]),
        ],
        eachMessage: () => {},
      });

      await scheduler.advanceUntil(consumer.start());

      assertTrue(
        await tableExists(
          pool.execute,
          sqliteTableName({ databaseSchemaName, tableName }),
        ),
      );
      assertTrue(
        (await migrationNames(databaseSchemaName)).includes(migrationName),
      );
    },
  );

  void it(
    'creates no reactor tables when the consumer skips migrations',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const tableName = 'sent_emails';
      await using eventStore = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
        schema: { autoMigration: 'None', databaseSchemaName },
      });

      await eventStore.schema.migrate();

      const consumer = eventStore.consumer<GuestStayEvent>({
        scheduler,
        stopWhen: { noMessagesLeft: true },
        schema: { autoMigration: 'None' },
      });
      consumer.reactor({
        processorId: `processor:${uuid()}`,
        schema: { definition: sentEmailsSchema(tableName) },
        eachMessage: () => {},
      });

      await scheduler.advanceUntil(consumer.start());

      assertFalse(
        await tableExists(
          pool.execute,
          sqliteTableName({ databaseSchemaName, tableName }),
        ),
      );
    },
  );

  void it(
    "creates the reactor's tables when the reactor sets its own autoMigration and the event store skips migrations",
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const tableName = 'sent_emails';
      await using eventStore = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
        schema: { autoMigration: 'None', databaseSchemaName },
      });

      await eventStore.schema.migrate();

      const consumer = eventStore.consumer<GuestStayEvent>({
        scheduler,
        stopWhen: { noMessagesLeft: true },
      });
      consumer.reactor({
        processorId: `processor:${uuid()}`,
        schema: { definition: sentEmailsSchema(tableName) },
        migrationOptions: {
          databaseSchemaName,
          autoMigration: 'CreateOrUpdate',
        },
        eachMessage: () => {},
      });

      await scheduler.advanceUntil(consumer.start());

      assertTrue(
        await tableExists(
          pool.execute,
          sqliteTableName({ databaseSchemaName, tableName }),
        ),
      );
    },
  );

  void it(
    'fails to start the consumer when a reactor ensures migrations and its tables are not migrated',
    withDeadline,
    async () => {
      const tableName = 'sent_emails';
      const migrationName = `test:${tableName}:create`;
      await using eventStore = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
        schema: { autoMigration: 'None', databaseSchemaName },
      });

      await eventStore.schema.migrate();

      const consumer = eventStore.consumer<GuestStayEvent>({
        stopWhen: { noMessagesLeft: true },
        schema: { autoMigration: 'EnsureMigrated' },
      });
      consumer.reactor({
        processorId: `processor:${uuid()}`,
        migrations: [
          sqlMigration(migrationName, [
            SQL`CREATE TABLE ${SQLTableReference.from({ databaseSchemaName, tableName })} (id TEXT PRIMARY KEY)`,
          ]),
        ],
        eachMessage: () => {},
      });

      await assertRejects(
        consumer.start(),
        (error) =>
          error instanceof PendingMigrationsError &&
          error.pendingMigrations.some(({ name }) => name === migrationName),
      );

      assertFalse(
        await tableExists(
          pool.execute,
          sqliteTableName({ databaseSchemaName, tableName }),
        ),
      );
    },
  );

  void it(
    "creates no event store schema when a reactor's tables fail to migrate",
    withDeadline,
    async () => {
      const tableName = 'sent_emails';
      await using consumer = sqliteEventStoreConsumer({
        driver: durableObjectEventStoreDriver,
        storage,
        stopWhen: { noMessagesLeft: true },
        schema: { databaseSchemaName },
      });
      consumer.reactor({
        processorId: `processor:${uuid()}`,
        migrations: [
          sqlMigration(`test:${tableName}:invalid`, [
            SQL`CREATE TABLE ${SQLTableReference.from({ databaseSchemaName, tableName })} (`,
          ]),
        ],
        eachMessage: () => {},
      });

      await assertRejects(consumer.start());

      assertFalse(
        await tableExists(
          pool.execute,
          sqliteTableName({
            databaseSchemaName,
            tableName: messagesTable.name,
          }),
        ),
      );
    },
  );

  void it(
    "creates the workflow processor's tables in the event store schema together with it when a consumer created without the store starts",
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const tableName = 'group_checkouts';
      await using consumer = sqliteEventStoreConsumer({
        scheduler,
        driver: durableObjectEventStoreDriver,
        storage,
        stopWhen: { noMessagesLeft: true },
        schema: { databaseSchemaName },
      });
      consumer.workflowProcessor<
        GroupCheckoutInput,
        GroupCheckout,
        GroupCheckoutOutput
      >({
        ...workflowProcessorOptions,
        schema: { definition: sentEmailsSchema(tableName) },
      });

      await scheduler.advanceUntil(consumer.start());

      assertTrue(
        await tableExists(
          pool.execute,
          sqliteTableName({
            databaseSchemaName,
            tableName: messagesTable.name,
          }),
        ),
      );
      assertTrue(
        await tableExists(
          pool.execute,
          sqliteTableName({ databaseSchemaName, tableName }),
        ),
      );
    },
  );

  void it(
    'creates no workflow processor tables when the consumer skips migrations',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const tableName = 'group_checkouts';
      await using eventStore = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
        schema: { autoMigration: 'None', databaseSchemaName },
      });

      await eventStore.schema.migrate();

      const consumer = eventStore.consumer({
        scheduler,
        stopWhen: { noMessagesLeft: true },
        schema: { autoMigration: 'None' },
      });
      consumer.workflowProcessor<
        GroupCheckoutInput,
        GroupCheckout,
        GroupCheckoutOutput
      >({
        ...workflowProcessorOptions,
        schema: { definition: sentEmailsSchema(tableName) },
      });

      await scheduler.advanceUntil(consumer.start());

      assertFalse(
        await tableExists(
          pool.execute,
          sqliteTableName({ databaseSchemaName, tableName }),
        ),
      );
    },
  );

  const dropTableWithMigrations = async (
    databaseSchemaName: string,
    tableName: string,
  ): Promise<void> => {
    await pool.execute.command(
      SQL`DROP TABLE ${SQLTableReference.from({ databaseSchemaName, tableName })}`,
    );
    await pool.execute.command(
      SQL`DELETE FROM ${SQLTableReference.from({ databaseSchemaName, tableName: 'dmb_migrations' })} WHERE name LIKE ${`%${tableName}%`}`,
    );
  };

  const rowsInTable = (
    databaseSchemaName: string,
    tableName: string,
  ): Promise<number> =>
    count(
      pool.execute.query<{ count: number }>(
        SQL`SELECT COUNT(*) AS count FROM ${SQLTableReference.from({ databaseSchemaName, tableName })}`,
      ),
    );

  const migrationNames = async (
    databaseSchemaName: string,
  ): Promise<string[]> => {
    const result = await pool.execute.query<{ name: string }>(
      SQL`SELECT name FROM ${SQLTableReference.from({ databaseSchemaName, tableName: 'dmb_migrations' })}`,
    );

    return result.rows.map((row) => row.name);
  };

  const messagesInStream = (streamName: string): Promise<number> =>
    count(
      pool.execute.query<{ count: number }>(
        SQL`
          SELECT COUNT(*) AS count
          FROM ${SQLTableReference.from({
            databaseSchemaName,
            tableName: messagesTable.name,
          })}
          WHERE stream_id = ${streamName}
        `,
      ),
    );
});

type GuestCheckedIn = Event<'GuestCheckedIn', { guestId: string }>;

type GuestCheckedOut = Event<'GuestCheckedOut', { guestId: string }>;

type GuestStayEvent = GuestCheckedIn | GuestCheckedOut;

type GuestStaySummary = { checkedInCount: number };

const sentEmailsTables = (tableName: string) => ({
  sentEmails: table(tableName, {
    columns: {
      id: column('id', Text, { primaryKey: true, notNull: true }),
    },
  }),
});

const sentEmailsSchema = (tableName: string) =>
  dumboSchema.database({ tables: sentEmailsTables(tableName) });

const sentEmailsSchemaIn = (databaseSchemaName: string, tableName: string) =>
  dumboSchema.schema(databaseSchemaName, sentEmailsTables(tableName));

const guestStaySummaryProjection = (collectionName: string) =>
  pongoSingleStreamProjection<GuestStaySummary, GuestCheckedIn>({
    collectionName,
    canHandle: ['GuestCheckedIn'],
    evolve: (document: GuestStaySummary) => ({
      checkedInCount: document.checkedInCount + 1,
    }),
    initialState: () => ({ checkedInCount: 0 }),
  });
