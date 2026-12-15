import type { D1Database } from '@cloudflare/workers-types';
import {
  JSONSerializer,
  runSQLMigrations,
  SQL,
  sqlMigration,
  type SQLExecutor,
} from '@event-driven-io/dumbo';
import { sqliteTableName } from '@event-driven-io/dumbo/sqlite';
import {
  d1Connection,
  d1Pool,
  tableExists,
  type D1Connection,
  type D1ConnectionPool,
} from '@event-driven-io/dumbo/cloudflare';
import {
  assertDeepEqual,
  assertFalse,
  assertThatArray,
  assertTrue,
  type Event,
  type ReadEvent,
} from '@event-driven-io/emmett';
import { Miniflare } from 'miniflare';
import { beforeEach, describe, it, onTestFinished } from 'vitest';
import { d1EventStoreDriver } from '../../../..';
import {
  getSQLiteEventStore,
  type SQLiteEventStore,
  type SQLiteReadEventMetadata,
} from '../../../../../../eventStore/SQLiteEventStore';
import { readProcessorCheckpoint } from '../../../../../../eventStore/schema/readProcessorCheckpoint';
import { migrations_0_42_0 } from '../../../../../../eventStore/schema/migrations/0_42_0';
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
  let connection: D1Connection;
  let pool: D1ConnectionPool;
  let mf: Miniflare;
  let database: D1Database;
  let eventStore: SQLiteEventStore;

  beforeEach(async () => {
    mf = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } }',
      d1Databases: { DB: 'test-db-id' },
    });
    onTestFinished(() => mf.dispose());
    database = await mf.getD1Database('DB');
    connection = d1Connection({
      database,
      serializer: JSONSerializer,
      transactionOptions: {
        allowNestedTransactions: true,
        mode: 'session_based',
      },
    });
    onTestFinished(() => connection.close());

    pool = d1Pool({ database, connection });

    // TODO: Just let Dumbo handle automatically singleton based on fileName
    eventStore = getSQLiteEventStore({
      driver: d1EventStoreDriver,
      database,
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
      driver: d1EventStoreDriver,
      database,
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

  void it('applies the migration after the user dry-runs it first with diff dry run', async () => {
    // Given
    const dryRun = await eventStore.schema.migrate({ dryRun: 'diff' });

    assertDeepEqual(
      [
        ...migrations_0_42_0,
        ...migrations_0_43_0,
        ...migrations_1_0_0,
        schemaMigration,
      ],
      dryRun.applied,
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
