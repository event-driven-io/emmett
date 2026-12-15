import {
  JSONSerializer,
  runSQLMigrations,
  SQL,
  sqlMigration,
  type SQLExecutor,
} from '@event-driven-io/dumbo';
import { sqliteTableName } from '@event-driven-io/dumbo/sqlite';
import {
  InMemorySQLiteDatabase,
  sqlite3Connection,
  sqlite3Pool,
  tableExists,
  type SQLite3Connection,
  type Sqlite3Pool,
} from '@event-driven-io/dumbo/sqlite3';
import {
  assertDeepEqual,
  assertFalse,
  assertThatArray,
  assertTrue,
  bigIntProcessorCheckpoint,
  defaultTag,
  unknownTag,
  type Event,
  type ReadEvent,
} from '@event-driven-io/emmett';
import { beforeEach, describe, it, onTestFinished } from 'vitest';
import { sqlite3EventStoreDriver } from '../../../../../../sqlite3';
import {
  getSQLiteEventStore,
  type SQLiteEventStore,
  type SQLiteReadEventMetadata,
} from '../../../../../../eventStore/SQLiteEventStore';
import { readProcessorCheckpoint } from '../../../../../../eventStore/schema/readProcessorCheckpoint';
import { schemaSQL } from '../../../../../../eventStore/schema/eventStoreSchemaSQL';
import { migrations_0_41_0 } from '../../../../../../eventStore/schema/migrations/0_41_0';
import { migrations_0_42_0 } from '../../../../../../eventStore/schema/migrations/0_42_0';
import { appendToStream } from '../../../../../../eventStore/schema/migrations/0_42_0/legacyApi';
import { migrations_0_43_0 } from '../../../../../../eventStore/schema/migrations/0_43_0';
import {
  migration_1_0_0_processorLockTimestampsFor,
  migrations_1_0_0,
} from '../../../../../../eventStore/schema/migrations/1_0_0';
import {
  schemaMigration,
  migration_0_43_0_numericMessageSchemaVersionFor,
  schemaMigrationFor,
} from '../../../../../../eventStore/schema/migrations/index';
import { sqliteProcessorLock } from '../../../../../../eventStore/consumers';

export type ProductItemAdded = Event<
  'ProductItemAdded',
  {
    shoppingCartId: string;
    productItem: { productId: string; quantity: number };
  }
>;

export type ShoppingCartConfirmed = Event<
  'ShoppingCartConfirmed',
  { shoppingCartId: string }
>;

export type ShoppingCartEvent = ProductItemAdded | ShoppingCartConfirmed;

export type OrderInitiated = Event<
  'OrderInitiated',
  { shoppingCartId: string; orderId: string }
>;

void describe('Schema migrations tests', () => {
  let connection: SQLite3Connection;
  let pool: Sqlite3Pool;
  let eventStore: SQLiteEventStore;

  beforeEach(() => {
    connection = sqlite3Connection({
      fileName: InMemorySQLiteDatabase,
      serializer: JSONSerializer,
    });
    onTestFinished(() => connection.close());

    pool = sqlite3Pool({
      fileName: InMemorySQLiteDatabase,
      singleton: true,
      connection,
    });

    // TODO: Just let Dumbo handle automatically singleton based on fileName
    eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      pool,
      schema: { autoMigration: 'None' },
    });
    onTestFinished(() => eventStore.close());
  });

  void it('migrates from fresh schema', async () => {
    // Given

    // When
    const { applied, skipped } = await eventStore.schema.migrate();

    // Then
    assertDeepEqual(
      [
        ...migrations_0_42_0,
        ...migrations_0_43_0,
        ...migrations_1_0_0,
        schemaMigration,
      ],
      applied,
    );
    assertThatArray(skipped).isEmpty();

    assertTrue(await tableExists(connection.execute, 'dmb_migrations'));

    const result = await assertCanAppendAndRead(eventStore);
    await assertCanStoreAndReadCheckpoints(connection.execute, result);
    await assertProjectionsTableExists(connection.execute);
  });

  void it('migrates fresh schema into the mixed database schemas configured by the user', async () => {
    // Given
    const schemaOptions = {
      databaseSchemaName: 'events',
      projectionsDatabaseSchemaName: 'read_models',
      migrationTable: {
        schemaName: 'infrastructure',
        tableName: 'emmett_migrations',
      },
    };
    await using configuredEventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      pool,
      schema: {
        autoMigration: 'None',
        ...schemaOptions,
      },
    });

    // When
    const { applied, skipped } = await configuredEventStore.schema.migrate();

    // Then
    assertDeepEqual(
      [
        migration_0_43_0_numericMessageSchemaVersionFor(schemaOptions),
        migration_1_0_0_processorLockTimestampsFor(schemaOptions),
        schemaMigrationFor(schemaOptions),
      ],
      applied,
    );
    assertThatArray(skipped).isEmpty();

    assertTrue(await configuredTableExists('events', 'emt_streams'));
    assertTrue(await configuredTableExists('events', 'emt_messages'));
    assertTrue(await configuredTableExists('events', 'emt_processors'));
    assertTrue(await configuredTableExists('events', 'emt_projections'));
    assertTrue(
      await configuredTableExists('infrastructure', 'emmett_migrations'),
    );

    assertFalse(await tableExists(connection.execute, 'emt_streams'));
    assertFalse(await tableExists(connection.execute, 'emmett_migrations'));
    assertFalse(await configuredTableExists('read_models', 'emt_streams'));
    assertFalse(await configuredTableExists('events', 'emmett_migrations'));
    assertFalse(
      await configuredTableExists('infrastructure', 'dmb_migrations'),
    );

    await assertCanAppendAndRead(configuredEventStore);
  });

  void it('migrates from 0.41.0 schema', async () => {
    // Given
    await runSQLMigrations(pool, migrations_0_41_0);

    // When
    const { applied, skipped } = await eventStore.schema.migrate();

    // Then
    assertDeepEqual(
      [
        ...migrations_0_42_0,
        ...migrations_0_43_0,
        ...migrations_1_0_0,
        schemaMigration,
      ],
      applied,
    );
    assertThatArray(skipped).isEmpty();

    const result = await assertCanAppendAndRead(eventStore);
    await assertCanStoreAndReadCheckpoints(connection.execute, result);
    await assertProjectionsTableExists(connection.execute);
  });

  void it('migrates from 0.42.0 schema', async () => {
    // Given
    await runSQLMigrations(pool, [...migrations_0_41_0, ...migrations_0_42_0]);

    // When
    const { applied, skipped } = await eventStore.schema.migrate();

    // Then
    assertDeepEqual(
      [...migrations_0_43_0, ...migrations_1_0_0, schemaMigration],
      applied,
    );
    assertDeepEqual([...migrations_0_42_0], skipped);

    const result = await assertCanAppendAndRead(eventStore);
    await assertCanStoreAndReadCheckpoints(connection.execute, result);
    await assertProjectionsTableExists(connection.execute);
  });

  void it('keeps checkpoints when upgrading from 0.43.0 and lets a processor acquire the lock afterwards', async () => {
    await runSQLMigrations(pool, [
      ...migrations_0_41_0,
      ...migrations_0_42_0,
      ...migrations_0_43_0,
    ]);

    const legacyCheckpoint = bigIntProcessorCheckpoint(5n);
    await connection.execute.command(
      SQL`INSERT INTO emt_processors (processor_id, version, partition, status, last_processed_checkpoint, processor_instance_id)
          VALUES ('legacy', 1, ${defaultTag}, 'stopped', ${legacyCheckpoint}, ${unknownTag})`,
    );

    const { applied, skipped } = await eventStore.schema.migrate();

    assertDeepEqual([...migrations_1_0_0, schemaMigration], applied);
    assertDeepEqual([...migrations_0_42_0, ...migrations_0_43_0], skipped);

    const readAfterUpgrade = await readProcessorCheckpoint(connection.execute, {
      processorId: 'legacy',
      version: 1,
    });
    assertDeepEqual(
      {
        lastProcessedCheckpoint: legacyCheckpoint,
      },
      readAfterUpgrade,
    );

    const columns = await connection.execute.query<{ name: string }>(
      SQL`PRAGMA table_info(emt_processors)`,
    );
    const columnNames = columns.rows.map((c) => c.name);
    assertTrue(columnNames.includes('created_at'));
    assertTrue(columnNames.includes('last_updated'));

    const lock = sqliteProcessorLock({
      processorId: 'legacy',
      version: 1,
      partition: defaultTag,
      processorInstanceId: 'inst-after-upgrade',
    });
    assertTrue(await lock.tryAcquire({ execute: connection.execute }));
    await lock.release({ execute: connection.execute });
  });

  void it('migrates from latest schema', async () => {
    // Given
    await eventStore.schema.migrate();

    // When
    const { applied, skipped } = await eventStore.schema.migrate();

    // Then
    assertThatArray(applied).isEmpty();
    assertDeepEqual(
      [
        ...migrations_0_42_0,
        ...migrations_0_43_0,
        ...migrations_1_0_0,
        schemaMigration,
      ],
      skipped,
    );
  });

  void it('migrates from the schema created before migrations were introduced', async () => {
    // Given
    await connection.execute.batchCommand(schemaSQL);
    const existingStreamId = 'cart-before-migrations';
    await eventStore.appendToStream(existingStreamId, [
      {
        type: 'ProductItemAdded',
        data: {
          shoppingCartId: existingStreamId,
          productItem: { productId: 'product-456', quantity: 2 },
        },
      } satisfies ProductItemAdded,
    ]);

    // When
    const { applied, skipped } = await eventStore.schema.migrate();

    // Then
    assertDeepEqual(
      [
        ...migrations_0_42_0,
        ...migrations_0_43_0,
        ...migrations_1_0_0,
        schemaMigration,
      ],
      applied,
    );
    assertThatArray(skipped).isEmpty();

    const existingStream =
      await eventStore.readStream<ShoppingCartEvent>(existingStreamId);

    assertTrue(existingStream.streamExists);
    assertDeepEqual(1n, existingStream.currentStreamVersion);
    assertDeepEqual(1, existingStream.events.length);

    const result = await assertCanAppendAndRead(eventStore);
    await assertCanStoreAndReadCheckpoints(connection.execute, result);
    await assertProjectionsTableExists(connection.execute);
  });

  void it('appends to a stream created by 0.42.0', async () => {
    // Given
    await runSQLMigrations(pool, [...migrations_0_41_0, ...migrations_0_42_0]);
    const legacyStreamId = 'cart-legacy-partition';
    await appendToStream(connection.execute, {
      streamId: legacyStreamId,
      streamType: 'cart',
      events: [
        {
          type: 'ProductItemAdded',
          data: {
            shoppingCartId: legacyStreamId,
            productItem: { productId: 'product-456', quantity: 2 },
          },
        } satisfies ProductItemAdded,
      ],
    });

    // When
    await eventStore.schema.migrate();

    // Then
    await eventStore.appendToStream(
      legacyStreamId,
      [
        {
          type: 'ShoppingCartConfirmed',
          data: { shoppingCartId: legacyStreamId },
        } satisfies ShoppingCartConfirmed,
      ],
      { expectedStreamVersion: 1n },
    );

    const stream =
      await eventStore.readStream<ShoppingCartEvent>(legacyStreamId);

    assertTrue(stream.streamExists);
    assertDeepEqual(2n, stream.currentStreamVersion);
    assertDeepEqual(2, stream.events.length);
    assertTrue(await eventStore.streamExists(legacyStreamId));
  });

  void it('skips the current schema migration when its SQL changed but the user already applied it', async () => {
    await runSQLMigrations(pool, [schemaMigration]);
    const sameMigrationChangedSQL = sqlMigration(
      schemaMigration.name,
      [SQL`SELECT 1`],
      { ignoreHashMismatch: true },
    );

    const { applied, skipped } = await runSQLMigrations(pool, [
      sameMigrationChangedSQL,
    ]);

    assertThatArray(applied).isEmpty();
    assertDeepEqual([sameMigrationChangedSQL], skipped);
  });

  for (const dryRun of ['transactional', 'diff'] as const) {
    void it(`applies the migration after the user dry-runs it first with ${dryRun} dry run`, async () => {
      // Given
      const dryRunResult = await eventStore.schema.migrate({ dryRun });

      assertDeepEqual(
        [
          ...migrations_0_42_0,
          ...migrations_0_43_0,
          ...migrations_1_0_0,
          schemaMigration,
        ],
        dryRunResult.applied,
      );
      assertFalse(await tableExists(connection.execute, 'dmb_migrations'));
      assertFalse(await tableExists(connection.execute, 'emt_streams'));

      // When
      const { applied, skipped } = await eventStore.schema.migrate();

      // Then
      assertDeepEqual(
        [
          ...migrations_0_42_0,
          ...migrations_0_43_0,
          ...migrations_1_0_0,
          schemaMigration,
        ],
        applied,
      );
      assertThatArray(skipped).isEmpty();

      assertTrue(await tableExists(connection.execute, 'dmb_migrations'));

      const result = await assertCanAppendAndRead(eventStore);
      await assertCanStoreAndReadCheckpoints(connection.execute, result);
      await assertProjectionsTableExists(connection.execute);
    });
  }

  const assertCanAppendAndRead = async (eventStore: SQLiteEventStore) => {
    const shoppingCartId = 'cart-123';
    const itemAdded: ProductItemAdded = {
      type: 'ProductItemAdded',
      data: {
        shoppingCartId,
        productItem: { productId: 'product-456', quantity: 2 },
      },
    };
    const shoppingCartConfirmed: ShoppingCartConfirmed = {
      type: 'ShoppingCartConfirmed',
      data: {
        shoppingCartId,
      },
    };

    await eventStore.appendToStream(shoppingCartId, [
      itemAdded,
      shoppingCartConfirmed,
    ]);

    const readShoppingCartResult =
      await eventStore.readStream<ShoppingCartEvent>(shoppingCartId);

    assertTrue(readShoppingCartResult.streamExists);
    assertDeepEqual(2n, readShoppingCartResult.currentStreamVersion);
    assertDeepEqual(2, readShoppingCartResult.events.length);

    const orderId = `order-${shoppingCartId}`;

    const orderInitiated: OrderInitiated = {
      type: 'OrderInitiated',
      data: {
        shoppingCartId: 'cart-123',
        orderId,
      },
    };
    await eventStore.appendToStream(orderId, [orderInitiated]);

    const readOrderResult =
      await eventStore.readStream<OrderInitiated>(orderId);

    assertTrue(readOrderResult.streamExists);
    assertDeepEqual(1n, readOrderResult.currentStreamVersion);
    assertDeepEqual(1, readOrderResult.events.length);

    return {
      shoppingCart: {
        streamId: shoppingCartId,
        lastEvent: readShoppingCartResult.events[1]!,
      },
      order: {
        streamId: orderId,
        lastEvent: readOrderResult.events[0]!,
      },
    };
  };

  const configuredTableExists = (
    databaseSchemaName: string,
    tableName: string,
  ): Promise<boolean> =>
    tableExists(
      connection.execute,
      sqliteTableName({ databaseSchemaName, tableName }),
    );

  const assertProjectionsTableExists = async (execute: SQLExecutor) => {
    assertTrue(await tableExists(execute, 'emt_projections'));
  };

  const assertCanStoreAndReadCheckpoints = async (
    execute: SQLExecutor,
    {
      shoppingCart,
      order,
    }: {
      shoppingCart: {
        streamId: string;
        lastEvent: ReadEvent<ShoppingCartEvent, SQLiteReadEventMetadata>;
      };
      order: {
        streamId: string;
        lastEvent: ReadEvent<OrderInitiated, SQLiteReadEventMetadata>;
      };
    },
  ) => {
    const shoppingCartProcessorId = `processor-shopping-cart-${shoppingCart.streamId}`;

    const shoppingCartCheckpoint = await readProcessorCheckpoint(execute, {
      processorId: shoppingCartProcessorId,
      partition: undefined,
    });

    assertDeepEqual(null, shoppingCartCheckpoint.lastProcessedCheckpoint);

    const orderProcessorId = `processor-order-${order.streamId}`;

    const orderCheckpoint = await readProcessorCheckpoint(execute, {
      processorId: orderProcessorId,
      partition: undefined,
    });

    assertDeepEqual({ lastProcessedCheckpoint: null }, orderCheckpoint);
  };
});
