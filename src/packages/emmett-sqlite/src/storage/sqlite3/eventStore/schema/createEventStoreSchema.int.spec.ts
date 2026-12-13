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
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  it,
} from 'vitest';
import { sqlite3EventStoreDriver } from '../../../../sqlite3';
import type { ProductItemAdded } from '../../../../testing/shoppingCart.domain';
import { getSQLiteEventStore } from '../../../../eventStore/SQLiteEventStore';
import { createEventStoreSchema } from '../../../../eventStore/schema';
import {
  migration_0_43_0_numericMessageSchemaVersionFor,
  migration_1_1_0_processorLockTimestampsFor,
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
  });

  afterEach(async () => {
    await pool.close();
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
      await migrationNames({
        databaseSchemaName: 'events',
        tableName: 'dmb_migrations',
      }),
      [
        migration_0_43_0_numericMessageSchemaVersionFor(schemaOptions).name,
        migration_1_1_0_processorLockTimestampsFor(schemaOptions).name,
        schemaMigrationFor(schemaOptions).name,
      ],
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
      const eventStore = getSQLiteEventStore({
        driver: sqlite3EventStoreDriver,
        fileName: InMemorySQLiteDatabase,
        pool,
        schema: {
          autoMigration: 'None',
          ...schemaOptions,
        },
      });

      const dryRunResult = await eventStore.schema.migrate({ dryRun });

      assertDeepEqual(dryRunResult.applied, [
        migration_0_43_0_numericMessageSchemaVersionFor(schemaOptions),
        migration_1_1_0_processorLockTimestampsFor(schemaOptions),
        schemaMigrationFor(schemaOptions),
      ]);
      assertFalse(await configuredTableExists('events', 'emt_streams'));
      assertFalse(
        await configuredTableExists('infrastructure', 'emmett_migrations'),
      );

      const { applied } = await eventStore.schema.migrate();

      assertDeepEqual(applied, [
        migration_0_43_0_numericMessageSchemaVersionFor(schemaOptions),
        migration_1_1_0_processorLockTimestampsFor(schemaOptions),
        schemaMigrationFor(schemaOptions),
      ]);
      assertTrue(await configuredTableExists('events', 'emt_streams'));
      assertDeepEqual(
        await migrationNames({
          databaseSchemaName: 'infrastructure',
          tableName: 'emmett_migrations',
        }),
        [
          migration_0_43_0_numericMessageSchemaVersionFor(schemaOptions).name,
          migration_1_1_0_processorLockTimestampsFor(schemaOptions).name,
          schemaMigrationFor(schemaOptions).name,
        ],
      );
    });
  }

  void it('rolls back changes made by schema hooks when the user runs a transactional dry run', async () => {
    const eventStore = getSQLiteEventStore({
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
    const eventStore = getSQLiteEventStore({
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

    assertEqual(hookCalls, 0);
  });

  void it('rejects operations when the user requires an already migrated schema and it is not migrated', async () => {
    const eventStore = getSQLiteEventStore({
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
    const eventStore = getSQLiteEventStore({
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

    assertEqual(readResult.events.length, 1);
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

    assertEqual(beforeMigrationTableSchemaName, 'events');
    assertEqual(beforeProjectionsDatabaseSchemaName, 'events');
    assertEqual(afterMigrationTableSchemaName, 'events');
    assertEqual(afterProjectionsDatabaseSchemaName, 'events');
  });

  void it('stores and reads events from the schema configured by the user', async () => {
    const streamName = `shopping_cart-${uuid()}`;
    const eventStore = getSQLiteEventStore({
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

    assertEqual(appendResult.nextExpectedStreamVersion, 1n);
    assertTrue(readResult.streamExists);
    assertEqual(readResult.events.length, 1);
    assertEqual(readResult.events[0]?.data.productItem.productId, 'sku-1');
    assertTrue(await eventStore.streamExists(streamName));
    assertEqual(await messagesCountIn('events'), 1);
    assertFalse(await tableExists(pool.execute, 'emt_messages'));
  });

  void it('keeps streams with the same name isolated between schemas configured by the user', async () => {
    const streamName = `shopping_cart-${uuid()}`;
    const firstEventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      pool,
      schema: { autoMigration: 'CreateOrUpdate', databaseSchemaName: 'first' },
    });
    const secondEventStore = getSQLiteEventStore({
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

    assertEqual(firstRead.events.length, 1);
    assertEqual(secondRead.events.length, 1);
    assertEqual(firstRead.events[0]?.data.productItem.productId, 'sku-first');
    assertEqual(secondRead.events[0]?.data.productItem.productId, 'sku-second');
    assertEqual(await messagesCountIn('first'), 1);
    assertEqual(await messagesCountIn('second'), 1);
    assertFalse(await tableExists(pool.execute, 'emt_messages'));
  });

  void it('stores and reads events from the configured schema when the user turns auto migration off', async () => {
    const schemaOptions = { databaseSchemaName: 'events' };
    const streamName = `shopping_cart-${uuid()}`;
    await createEventStoreSchema({
      pool,
      schema: schemaOptions,
    });

    const eventStore = getSQLiteEventStore({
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
    assertEqual(readResult.events.length, 1);
    assertEqual(await messagesCountIn('events'), 1);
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
