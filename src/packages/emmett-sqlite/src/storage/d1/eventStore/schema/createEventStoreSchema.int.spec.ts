import type { D1Database } from '@cloudflare/workers-types';
import {
  count,
  InvalidOperationError,
  PendingMigrationsError,
  SQL,
  SQLTableReference,
} from '@event-driven-io/dumbo';
import {
  d1Pool,
  tableExists,
  type D1ConnectionPool,
} from '@event-driven-io/dumbo/cloudflare';
import { sqliteTableName } from '@event-driven-io/dumbo/sqlite';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertThrowsAsync,
  assertTrue,
} from '@event-driven-io/emmett';
import assert from 'assert';
import { Miniflare } from 'miniflare';
import { v4 as uuid } from 'uuid';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  it,
  onTestFinished,
} from 'vitest';
import { d1EventStoreDriver } from '../..';
import type { ProductItemAdded } from '../../../../testing/shoppingCart.domain';
import { getSQLiteEventStore } from '../../../../eventStore/SQLiteEventStore';
import { createEventStoreSchema } from '../../../../eventStore/schema';
import {
  migration_0_43_0_numericMessageSchemaVersionFor,
  migration_1_0_0_processorLockTimestampsFor,
  schemaMigrationFor,
} from '../../../../eventStore/schema/migrations';

void describe('createEventStoreSchema', () => {
  let pool: D1ConnectionPool;
  let mf: Miniflare;
  let database: D1Database;

  beforeAll(async () => {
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

    await createEventStoreSchema({
      pool,
    });
  });

  afterAll(async () => {
    await pool.close();
    await mf.dispose();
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
  let pool: D1ConnectionPool;
  let mf: Miniflare;
  let database: D1Database;

  beforeEach(async () => {
    mf = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } }',
      d1Databases: { DB: 'test-db-id' },
    });
    onTestFinished(() => mf.dispose());
    database = await mf.getD1Database('DB');
    pool = d1Pool({
      database,
      transactionOptions: {
        allowNestedTransactions: true,
        mode: 'session_based',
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

  void it('applies the configured migration after the user dry-runs it first with diff dry run', async () => {
    const schemaOptions = {
      databaseSchemaName: 'events',
      migrationTable: {
        schemaName: 'infrastructure',
        tableName: 'emmett_migrations',
      },
    };
    await using eventStore = getSQLiteEventStore({
      driver: d1EventStoreDriver,
      database,
      pool,
      schema: {
        autoMigration: 'None',
        ...schemaOptions,
      },
    });

    const dryRun = await eventStore.schema.migrate({ dryRun: 'diff' });

    assertDeepEqual(
      [
        migration_0_43_0_numericMessageSchemaVersionFor(schemaOptions),
        migration_1_0_0_processorLockTimestampsFor(schemaOptions),
        schemaMigrationFor(schemaOptions),
      ],
      dryRun.applied,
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

  void it('rejects a transactional dry run, as D1 does not support transactions', async () => {
    await using eventStore = getSQLiteEventStore({
      driver: d1EventStoreDriver,
      database,
      pool,
      schema: { autoMigration: 'None', databaseSchemaName: 'events' },
    });

    await assertThrowsAsync(
      () => eventStore.schema.migrate({ dryRun: 'transactional' }),
      (error) => error instanceof InvalidOperationError,
    );
    assertFalse(await configuredTableExists('events', 'emt_streams'));
  });

  void it('rejects operations when the user requires an already migrated schema and it is not migrated', async () => {
    await using eventStore = getSQLiteEventStore({
      driver: d1EventStoreDriver,
      database,
      pool,
      schema: { autoMigration: 'EnsureMigrated', databaseSchemaName: 'events' },
    });

    await assertThrowsAsync(
      () => eventStore.readStream(`shopping_cart-${uuid()}`),
      (error) => error instanceof PendingMigrationsError,
    );
    assertFalse(await configuredTableExists('events', 'emt_streams'));
  });

  void it('stores and reads events when the user requires an already migrated schema and migrated it first', async () => {
    const streamName = `shopping_cart-${uuid()}`;
    await using eventStore = getSQLiteEventStore({
      driver: d1EventStoreDriver,
      database,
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
      driver: d1EventStoreDriver,
      database,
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
      driver: d1EventStoreDriver,
      database,
      pool,
      schema: { autoMigration: 'CreateOrUpdate', databaseSchemaName: 'first' },
    });
    await using secondEventStore = getSQLiteEventStore({
      driver: d1EventStoreDriver,
      database,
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
      driver: d1EventStoreDriver,
      database,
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
