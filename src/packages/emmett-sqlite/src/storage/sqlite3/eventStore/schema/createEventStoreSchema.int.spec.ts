import {
  count,
  PendingMigrationsError,
  SQL,
  SQLTableReference,
} from '@event-driven-io/dumbo';
import { sqliteTableName } from '@event-driven-io/dumbo/sqlite';
import {
  InMemorySQLiteDatabase,
  sqlite3Pool,
  tableExists,
  type Sqlite3Pool,
} from '@event-driven-io/dumbo/sqlite3';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertThrowsAsync,
  assertTrue,
} from '@event-driven-io/emmett';
import assert from 'assert';
import { v4 as uuid } from 'uuid';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  it,
  onTestFinished,
} from 'vitest';
import { sqlite3EventStoreDriver } from '../../../../sqlite3';
import type { ProductItemAdded } from '../../../../testing/shoppingCart.domain';
import { getSQLiteEventStore } from '../../../../eventStore/SQLiteEventStore';
import { createEventStoreSchema } from '../../../../eventStore/schema';
import {
  migration_0_43_0_numericMessageSchemaVersionFor,
  migration_1_0_0_processorLockTimestampsFor,
  schemaMigrationFor,
} from '../../../../eventStore/schema/migrations';

void describe('createEventStoreSchema', () => {
  let pool: Sqlite3Pool;

  beforeAll(async () => {
    pool = sqlite3Pool({
      fileName: InMemorySQLiteDatabase,
      transactionOptions: {
        allowNestedTransactions: true,
      },
    });

    await createEventStoreSchema({
      pool,
    });
  });

  afterAll(async () => {
    await pool.close();
  });

  void describe('creates tables', () => {
    void it('creates the streams table', async () => {
      assert.ok(await tableExists(pool.execute, 'emt_streams'));
    });

    void it('creates the events table', async () => {
      assert.ok(await tableExists(pool.execute, 'emt_messages'));
    });
  });
});

void describe('createEventStoreSchema with configured database schemas', () => {
  let pool: Sqlite3Pool;

  beforeEach(() => {
    pool = sqlite3Pool({
      fileName: InMemorySQLiteDatabase,
      transactionOptions: {
        allowNestedTransactions: true,
      },
    });
    onTestFinished(() => pool.close());
  });

  void it('creates the event store objects in the schema configured by the user', async () => {
    await createEventStoreSchema({
      pool,
      schema: {
        databaseSchemaName: 'events',
      },
    });

    assertTrue(await configuredTableExists('events', 'emt_streams'));
    assertTrue(await configuredTableExists('events', 'emt_messages'));
    assertTrue(await configuredTableExists('events', 'emt_processors'));
    assertTrue(await configuredTableExists('events', 'emt_projections'));
    assertTrue(await configuredTableExists('events', 'dmb_migrations'));

    assertFalse(await tableExists(pool.execute, 'emt_streams'));
    assertFalse(await tableExists(pool.execute, 'emt_messages'));
    assertFalse(await tableExists(pool.execute, 'dmb_migrations'));
  });

  void it('uses the migration table schema and name configured by the user', async () => {
    await createEventStoreSchema({
      pool,
      schema: {
        databaseSchemaName: 'store',
        migrationTable: {
          schemaName: 'infrastructure',
          tableName: 'emmett_migrations',
        },
      },
    });

    assertTrue(await configuredTableExists('store', 'emt_streams'));
    assertTrue(
      await configuredTableExists('infrastructure', 'emmett_migrations'),
    );

    assertFalse(await configuredTableExists('store', 'dmb_migrations'));
    assertFalse(await tableExists(pool.execute, 'emmett_migrations'));
  });

  void it('records no migrations from before schema support in the schema configured by the user', async () => {
    const schemaOptions = { databaseSchemaName: 'events' };

    await createEventStoreSchema({
      pool,
      schema: schemaOptions,
    });

    assertDeepEqual(
      [
        migration_0_43_0_numericMessageSchemaVersionFor(schemaOptions).name,
        migration_1_0_0_processorLockTimestampsFor(schemaOptions).name,
        schemaMigrationFor(schemaOptions).name,
      ],
      await migrationNames({
        databaseSchemaName: 'events',
        tableName: 'dmb_migrations',
      }),
    );
  });

  for (const dryRun of ['transactional', 'diff'] as const) {
    void it(`applies the configured migration after the user dry-runs it first with ${dryRun} dry run`, async () => {
      const schemaOptions = {
        databaseSchemaName: 'events',
        migrationTable: {
          schemaName: 'infrastructure',
          tableName: 'emmett_migrations',
        },
      };
      await using eventStore = getSQLiteEventStore({
        driver: sqlite3EventStoreDriver,
        fileName: InMemorySQLiteDatabase,
        pool,
        schema: {
          autoMigration: 'None',
          ...schemaOptions,
        },
      });

      const dryRunResult = await eventStore.schema.migrate({ dryRun });

      assertDeepEqual(
        [
          migration_0_43_0_numericMessageSchemaVersionFor(schemaOptions),
          migration_1_0_0_processorLockTimestampsFor(schemaOptions),
          schemaMigrationFor(schemaOptions),
        ],
        dryRunResult.applied,
      );
      assertFalse(await configuredTableExists('events', 'emt_streams'));
      assertFalse(
        await configuredTableExists('infrastructure', 'emmett_migrations'),
      );

      const { applied } = await eventStore.schema.migrate();

      assertDeepEqual(
        [
          migration_0_43_0_numericMessageSchemaVersionFor(schemaOptions),
          migration_1_0_0_processorLockTimestampsFor(schemaOptions),
          schemaMigrationFor(schemaOptions),
        ],
        applied,
      );
      assertTrue(await configuredTableExists('events', 'emt_streams'));
      assertDeepEqual(
        [
          migration_0_43_0_numericMessageSchemaVersionFor(schemaOptions).name,
          migration_1_0_0_processorLockTimestampsFor(schemaOptions).name,
          schemaMigrationFor(schemaOptions).name,
        ],
        await migrationNames({
          databaseSchemaName: 'infrastructure',
          tableName: 'emmett_migrations',
        }),
      );
    });
  }

  void it('rolls back changes made by schema hooks when the user runs a transactional dry run', async () => {
    await using eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      pool,
      schema: { autoMigration: 'None', databaseSchemaName: 'events' },
      hooks: {
        onBeforeSchemaCreated: async (context) => {
          await context.execute.command(
            SQL`CREATE TABLE before_hook_table (id INTEGER)`,
          );
        },
        onAfterSchemaCreated: async (context) => {
          await context.execute.command(
            SQL`CREATE TABLE after_hook_table (id INTEGER)`,
          );
        },
      },
    });

    await eventStore.schema.migrate({ dryRun: 'transactional' });

    assertFalse(await tableExists(pool.execute, 'before_hook_table'));
    assertFalse(await tableExists(pool.execute, 'after_hook_table'));
    assertFalse(await configuredTableExists('events', 'emt_streams'));
  });

  void it('does not run schema hooks when the user runs a diff dry run', async () => {
    let hookCalls = 0;
    await using eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      pool,
      schema: { autoMigration: 'None', databaseSchemaName: 'events' },
      hooks: {
        onBeforeSchemaCreated: () => {
          hookCalls++;
        },
        onAfterSchemaCreated: () => {
          hookCalls++;
        },
      },
    });

    await eventStore.schema.migrate({ dryRun: 'diff' });

    assertEqual(0, hookCalls);
  });

  void it('rejects operations when the user requires an already migrated schema and it is not migrated', async () => {
    await using eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      pool,
      schema: { autoMigration: 'EnsureMigrated', databaseSchemaName: 'events' },
    });

    await assertThrowsAsync(
      () => eventStore.readStream(`shopping_cart-${uuid()}`),
      (error) => error instanceof PendingMigrationsError,
    );
    assertFalse(await configuredTableExists('events', 'emt_streams'));
    assertFalse(await configuredTableExists('events', 'dmb_migrations'));
  });

  void it('stores and reads events when the user requires an already migrated schema and migrated it first', async () => {
    const streamName = `shopping_cart-${uuid()}`;
    await using eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      pool,
      schema: { autoMigration: 'EnsureMigrated', databaseSchemaName: 'events' },
    });

    await eventStore.schema.migrate();

    await eventStore.appendToStream<ProductItemAdded>(streamName, [
      {
        type: 'ProductItemAdded',
        data: { productItem: { productId: 'sku-1', quantity: 1, price: 10 } },
      },
    ]);
    const readResult =
      await eventStore.readStream<ProductItemAdded>(streamName);

    assertEqual(1, readResult.events.length);
  });

  void it('passes the configured schema names to schema creation hooks', async () => {
    let beforeMigrationTableSchemaName: string | undefined;
    let beforeProjectionsDatabaseSchemaName: string | undefined;
    let afterMigrationTableSchemaName: string | undefined;
    let afterProjectionsDatabaseSchemaName: string | undefined;

    await createEventStoreSchema({
      pool,
      hooks: {
        onBeforeSchemaCreated: (context) => {
          beforeMigrationTableSchemaName =
            context.migrationOptions?.migrationTable?.schemaName;
          beforeProjectionsDatabaseSchemaName =
            context.migrationOptions?.projectionsDatabaseSchemaName;
        },
        onAfterSchemaCreated: (context) => {
          afterMigrationTableSchemaName =
            context.migrationOptions?.migrationTable?.schemaName;
          afterProjectionsDatabaseSchemaName =
            context.migrationOptions?.projectionsDatabaseSchemaName;
        },
      },
      schema: {
        databaseSchemaName: 'events',
        migrationTable: { tableName: 'emmett_migrations' },
      },
    });

    assertEqual('events', beforeMigrationTableSchemaName);
    assertEqual('events', beforeProjectionsDatabaseSchemaName);
    assertEqual('events', afterMigrationTableSchemaName);
    assertEqual('events', afterProjectionsDatabaseSchemaName);
  });

  void it('stores and reads events from the schema configured by the user', async () => {
    const streamName = `shopping_cart-${uuid()}`;
    await using eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      pool,
      schema: { autoMigration: 'CreateOrUpdate', databaseSchemaName: 'events' },
    });

    const appendResult = await eventStore.appendToStream<ProductItemAdded>(
      streamName,
      [
        {
          type: 'ProductItemAdded',
          data: { productItem: { productId: 'sku-1', quantity: 1, price: 10 } },
        },
      ],
    );

    const readResult =
      await eventStore.readStream<ProductItemAdded>(streamName);

    assertEqual(1n, appendResult.nextExpectedStreamVersion);
    assertTrue(readResult.streamExists);
    assertEqual(1, readResult.events.length);
    assertEqual('sku-1', readResult.events[0]?.data.productItem.productId);
    assertTrue(await eventStore.streamExists(streamName));
    assertEqual(1, await messagesCountIn('events'));
    assertFalse(await tableExists(pool.execute, 'emt_messages'));
  });

  void it('keeps streams with the same name isolated between schemas configured by the user', async () => {
    const streamName = `shopping_cart-${uuid()}`;
    await using firstEventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      pool,
      schema: { autoMigration: 'CreateOrUpdate', databaseSchemaName: 'first' },
    });
    await using secondEventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      pool,
      schema: { autoMigration: 'CreateOrUpdate', databaseSchemaName: 'second' },
    });

    await firstEventStore.appendToStream<ProductItemAdded>(streamName, [
      {
        type: 'ProductItemAdded',
        data: {
          productItem: { productId: 'sku-first', quantity: 1, price: 10 },
        },
      },
    ]);
    await secondEventStore.appendToStream<ProductItemAdded>(streamName, [
      {
        type: 'ProductItemAdded',
        data: {
          productItem: { productId: 'sku-second', quantity: 1, price: 20 },
        },
      },
    ]);

    const firstRead =
      await firstEventStore.readStream<ProductItemAdded>(streamName);
    const secondRead =
      await secondEventStore.readStream<ProductItemAdded>(streamName);

    assertEqual(1, firstRead.events.length);
    assertEqual(1, secondRead.events.length);
    assertEqual('sku-first', firstRead.events[0]?.data.productItem.productId);
    assertEqual('sku-second', secondRead.events[0]?.data.productItem.productId);
    assertEqual(1, await messagesCountIn('first'));
    assertEqual(1, await messagesCountIn('second'));
    assertFalse(await tableExists(pool.execute, 'emt_messages'));
  });

  void it('stores and reads events from the configured schema when the user turns auto migration off', async () => {
    const schemaOptions = { databaseSchemaName: 'events' };
    const streamName = `shopping_cart-${uuid()}`;
    await createEventStoreSchema({
      pool,
      schema: schemaOptions,
    });

    await using eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      pool,
      schema: { autoMigration: 'None', ...schemaOptions },
    });

    await eventStore.appendToStream<ProductItemAdded>(streamName, [
      {
        type: 'ProductItemAdded',
        data: { productItem: { productId: 'sku-1', quantity: 1, price: 10 } },
      },
    ]);

    const readResult =
      await eventStore.readStream<ProductItemAdded>(streamName);

    assertTrue(readResult.streamExists);
    assertEqual(1, readResult.events.length);
    assertEqual(1, await messagesCountIn('events'));
    assertFalse(await tableExists(pool.execute, 'emt_messages'));
  });

  const messagesCountIn = (databaseSchemaName: string): Promise<number> =>
    count(
      pool.execute.query<{ count: number }>(
        SQL`SELECT COUNT(*) AS count FROM ${SQLTableReference.from({
          databaseSchemaName,
          tableName: 'emt_messages',
        })}`,
      ),
    );

  const configuredTableExists = (
    databaseSchemaName: string,
    tableName: string,
  ): Promise<boolean> =>
    tableExists(
      pool.execute,
      sqliteTableName({ databaseSchemaName, tableName }),
    );

  const migrationNames = async (identifier: {
    databaseSchemaName: string;
    tableName: string;
  }): Promise<string[]> => {
    const result = await pool.execute.query<{ name: string }>(
      SQL`SELECT name FROM ${SQLTableReference.from(identifier)} ORDER BY name`,
    );

    return result.rows.map((row) => row.name);
  };
});
