import {
  dumbo,
  runSQLMigrations,
  SQL,
  sqlMigration,
  type Dumbo,
} from '@event-driven-io/dumbo';
import { pgDumboDriver, type PgPool } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertFalse,
  assertMatches,
  assertThatArray,
  assertTrue,
  bigIntProcessorCheckpoint,
  defaultTag,
  type Event,
  type ReadEvent,
} from '@event-driven-io/emmett';
import { afterEach, beforeEach, describe, it } from 'vitest';
import {
  migration_1_0_0_processorLockFencing,
  migration_1_0_0_processorLockFencingFor,
  schemaMigration,
  schemaMigrationFor,
} from '..';
import {
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../../../../testing/postgreSQLTestDatabase';
import {
  functionExists,
  indexExists,
  schemaExists,
  sequenceExists,
  tableExists,
} from '../../../../testing/schemaObjects';
import {
  getPostgreSQLEventStore,
  type PostgresEventStore,
  type PostgresReadEventMetadata,
} from '../../../postgreSQLEventStore';
import { tryAcquireProcessorLock } from '../../../projections/locks/tryAcquireProcessorLock';
import { PostgreSQLEventStoreCheckpoint } from '../../readMessagesBatch';
import { readProcessorCheckpoint } from '../../readProcessorCheckpoint';
import { storeProcessorCheckpoint } from '../../storeProcessorCheckpoint';
import { migrations_0_36_0 } from '../0_36_0';
import { migrations_0_38_7 } from '../0_38_7';
import { migrations_0_42_0 } from '../0_42_0';
import { migrations_0_43_0 } from '../0_43_0';
import { pgEventStoreDriver } from '../../../../pg';
import {
  migration_0_43_0_addMessageTimestampsAppendFor,
  migration_0_43_0_addNumericSchemaVersionAppendFor,
  migration_0_43_0_enforceStreamExistenceFor,
} from '../0_43_0/0_43_0.migration';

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
  let database: PostgreSQLTestDatabase;
  let pool: PgPool;
  let eventStore: PostgresEventStore;
  let connectionString: string;

  beforeEach(async () => {
    database = await sharedPostgreSQLDatabase();
    connectionString = database.connectionString;

    pool = dumbo({
      driver: pgDumboDriver,
      connectionString,
      transactionOptions: {
        allowNestedTransactions: true,
      },
    });

    // TODO: Change setup to schemas, when they're supported in Emmett instead of using separate containers
    eventStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: connectionString,
      pool: pool,
      schema: { autoMigration: 'None' },
    });
  });

  afterEach(async () => {
    try {
      await eventStore?.close();
      await pool?.close();
      await database?.close();
    } catch (error) {
      console.log(error);
    }
  });

  void it('migrates from fresh schema', async () => {
    // Given

    // When
    const { applied, skipped } = await eventStore.schema.migrate();

    // Then
    assertDeepEqual(applied, [
      ...migrations_0_38_7,
      ...migrations_0_42_0,
      ...migrations_0_43_0,
      migration_1_0_0_processorLockFencing,
      schemaMigration,
    ]);
    assertThatArray(skipped).isEmpty();

    const result = await assertCanAppendAndRead(eventStore);
    await assertCanStoreAndReadCheckpoints(pool, result);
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
    eventStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: connectionString,
      pool: pool,
      schema: {
        autoMigration: 'None',
        ...schemaOptions,
      },
    });

    // When
    const { applied, skipped } = await eventStore.schema.migrate();

    // Then
    assertDeepEqual(applied, [
      migration_0_43_0_enforceStreamExistenceFor(schemaOptions),
      migration_0_43_0_addNumericSchemaVersionAppendFor(schemaOptions),
      migration_0_43_0_addMessageTimestampsAppendFor(schemaOptions),
      migration_1_0_0_processorLockFencingFor(schemaOptions),
      schemaMigrationFor(schemaOptions),
    ]);
    assertThatArray(skipped).isEmpty();
    assertTrue(await schemaExists(pool.execute, 'events'));
    assertTrue(await schemaExists(pool.execute, 'infrastructure'));
    assertTrue(await tableExists(pool.execute, 'emt_streams', 'events'));
    assertTrue(await tableExists(pool.execute, 'emt_messages', 'events'));
    assertTrue(
      await sequenceExists(
        pool.execute,
        'emt_global_message_position',
        'events',
      ),
    );
    assertTrue(
      await functionExists(pool.execute, 'emt_append_to_stream', 'events'),
    );
    assertTrue(
      await functionExists(
        pool.execute,
        'store_processor_checkpoint',
        'events',
      ),
    );
    assertTrue(
      await tableExists(pool.execute, 'emmett_migrations', 'infrastructure'),
    );
    assertFalse(await tableExists(pool.execute, 'emt_streams', 'public'));
    assertFalse(await tableExists(pool.execute, 'emt_streams', 'read_models'));
    assertFalse(await tableExists(pool.execute, 'emmett_migrations', 'events'));
    assertFalse(
      await tableExists(pool.execute, 'dmb_migrations', 'infrastructure'),
    );
    assertFalse(
      await sequenceExists(
        pool.execute,
        'emt_global_message_position',
        'public',
      ),
    );
    assertFalse(
      await functionExists(pool.execute, 'emt_append_to_stream', 'public'),
    );

    const result = await assertCanAppendAndRead(eventStore);
    await assertCanStoreAndReadCheckpoints(pool, result, 'events');
  });

  void it('migrates from 0.36.0 schema', async () => {
    // Given
    await runSQLMigrations(pool, migrations_0_36_0);

    // When
    const { applied, skipped } = await eventStore.schema.migrate();

    // Then
    assertDeepEqual(applied, [
      ...migrations_0_38_7,
      ...migrations_0_42_0,
      ...migrations_0_43_0,
      migration_1_0_0_processorLockFencing,
      schemaMigration,
    ]);
    assertThatArray(skipped).isEmpty();

    const result = await assertCanAppendAndRead(eventStore);
    await assertCanStoreAndReadCheckpoints(pool, result);
  });

  void it('migrates from 0.38.7 schema', async () => {
    // Given
    await runSQLMigrations(pool, [...migrations_0_36_0, ...migrations_0_38_7]);

    // When
    const { applied, skipped } = await eventStore.schema.migrate();

    // Then
    assertDeepEqual(applied, [
      ...migrations_0_42_0,
      ...migrations_0_43_0,
      migration_1_0_0_processorLockFencing,
      schemaMigration,
    ]);
    assertDeepEqual(skipped, [...migrations_0_38_7]);

    const result = await assertCanAppendAndRead(eventStore);
    await assertCanStoreAndReadCheckpoints(pool, result);
  });

  void it('migrates from 0.42.0 schema', async () => {
    // Given
    await runSQLMigrations(pool, [
      ...migrations_0_36_0,
      ...migrations_0_38_7,
      ...migrations_0_42_0,
    ]);

    // When
    const { applied, skipped } = await eventStore.schema.migrate();

    // Then
    assertDeepEqual(applied, [
      ...migrations_0_43_0,
      migration_1_0_0_processorLockFencing,
      schemaMigration,
    ]);
    assertDeepEqual(skipped, [...migrations_0_38_7, ...migrations_0_42_0]);

    const result = await assertCanAppendAndRead(eventStore);
    await assertCanStoreAndReadCheckpoints(pool, result);
  });

  void it('migrates from 0.43.0 schema', async () => {
    // Given
    await runSQLMigrations(pool, [
      ...migrations_0_36_0,
      ...migrations_0_38_7,
      ...migrations_0_42_0,
      ...migrations_0_43_0,
    ]);

    // When
    const { applied, skipped } = await eventStore.schema.migrate();

    // Then
    assertDeepEqual(applied, [
      migration_1_0_0_processorLockFencing,
      schemaMigration,
    ]);
    assertDeepEqual(skipped, [
      ...migrations_0_38_7,
      ...migrations_0_42_0,
      ...migrations_0_43_0,
    ]);

    const result = await assertCanAppendAndRead(eventStore);
    await assertCanStoreAndReadCheckpoints(pool, result);
  });

  void it('keeps checkpoints and the v1 lock functions when upgrading from 0.43.0, and rejects a stale replica checkpoint with TAKEN_OVER after a takeover', async () => {
    await runSQLMigrations(pool, [
      ...migrations_0_36_0,
      ...migrations_0_38_7,
      ...migrations_0_42_0,
      ...migrations_0_43_0,
    ]);

    const legacyCheckpoint =
      PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint({
        transactionId: 1n,
        globalPosition: 5n,
      });
    await pool.execute.command(
      SQL`SELECT store_processor_checkpoint('legacy', 1, ${legacyCheckpoint}, NULL, pg_current_xact_id())`,
    );

    await eventStore.schema.migrate();

    const readAfterUpgrade = await readProcessorCheckpoint(pool.execute, {
      processorId: 'legacy',
      version: 1,
    });
    assertDeepEqual(readAfterUpgrade, {
      lastProcessedCheckpoint: legacyCheckpoint,
    });

    const v1Exists = await functionExists(
      pool.execute,
      'emt_release_processor_lock',
    );
    assertTrue(v1Exists);

    const replicaB = await tryAcquireProcessorLock(pool.execute, {
      lockKey: 'legacy',
      processorId: 'legacy',
      version: 1,
      partition: defaultTag,
      processorInstanceId: 'inst-b',
    });
    assertTrue(replicaB.acquired);

    const fencedResult = await storeProcessorCheckpoint(pool.execute, {
      processorId: 'legacy',
      version: 1,
      newCheckpoint: PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint({
        transactionId: 1n,
        globalPosition: 6n,
      }),
      lastProcessedCheckpoint: legacyCheckpoint,
      processorInstanceId: 'inst-a',
    });
    assertDeepEqual(fencedResult, {
      success: false,
      reason: 'TAKEN_OVER',
    });
  });

  void it('migrates from latest schema', async () => {
    // Given
    await eventStore.schema.migrate();

    // When
    const { applied, skipped } = await eventStore.schema.migrate();

    // Then
    assertThatArray(applied).isEmpty();
    assertDeepEqual(skipped, [
      ...migrations_0_38_7,
      ...migrations_0_42_0,
      ...migrations_0_43_0,
      migration_1_0_0_processorLockFencing,
      schemaMigration,
    ]);
  });

  void it('skips the current schema migration when its SQL changed but the user already applied it', async () => {
    // Given
    await runSQLMigrations(pool, [schemaMigration]);
    const sameMigrationChangedSQL = sqlMigration(
      schemaMigration.name,
      [SQL`SELECT 1`],
      { ignoreHashMismatch: true },
    );

    // When
    const { applied, skipped } = await runSQLMigrations(pool, [
      sameMigrationChangedSQL,
    ]);

    // Then
    assertThatArray(applied).isEmpty();
    assertDeepEqual(skipped, [sameMigrationChangedSQL]);
  });

  // The 0.42.3 backport also indexes global_position alone, which this version's row
  // comparison can never seek. Upgrading has to leave the database matching a fresh
  // install rather than carrying an index maintained on every append and never read.
  void it('drops the single-column index carried over from the 0.42.3 backport', async () => {
    // Given a database upgraded from the backport
    await runSQLMigrations(pool, [
      ...migrations_0_36_0,
      ...migrations_0_38_7,
      ...migrations_0_42_0,
      schemaMigration,
    ]);
    await pool.execute.command(
      SQL`CREATE INDEX idx_messages_global_position ON emt_messages(global_position)`,
    );
    assertTrue(await indexExists(pool.execute, 'idx_messages_global_position'));

    // When
    await eventStore.schema.migrate();

    // Then
    assertFalse(
      await indexExists(pool.execute, 'idx_messages_global_position'),
    );
    assertTrue(
      await indexExists(
        pool.execute,
        'idx_messages_transaction_id_global_position',
      ),
    );
  });

  const assertCanAppendAndRead = async (eventStore: PostgresEventStore) => {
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
    assertDeepEqual(readShoppingCartResult.currentStreamVersion, 2n);
    assertDeepEqual(readShoppingCartResult.events.length, 2);
    assertMatches(readShoppingCartResult.events[0], itemAdded);
    assertMatches(readShoppingCartResult.events[1], shoppingCartConfirmed);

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
    assertDeepEqual(readOrderResult.currentStreamVersion, 1n);
    assertDeepEqual(readOrderResult.events.length, 1);
    assertMatches(readOrderResult.events[0], orderInitiated);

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

  const assertCanStoreAndReadCheckpoints = async (
    pool: Dumbo,
    {
      shoppingCart,
      order,
    }: {
      shoppingCart: {
        streamId: string;
        lastEvent: ReadEvent<ShoppingCartEvent, PostgresReadEventMetadata>;
      };
      order: {
        streamId: string;
        lastEvent: ReadEvent<OrderInitiated, PostgresReadEventMetadata>;
      };
    },
    databaseSchemaName?: string,
  ) => {
    const shoppingCartProcessorId = `processor-shopping-cart-${shoppingCart.streamId}`;

    let storeResult = await storeProcessorCheckpoint(pool.execute, {
      processorId: shoppingCartProcessorId,
      partition: undefined,
      version: 1,
      newCheckpoint: bigIntProcessorCheckpoint(1n),
      lastProcessedCheckpoint: null,
      processorInstanceId: shoppingCartProcessorId,
      databaseSchemaName,
    });

    assertTrue(storeResult.success);
    assertDeepEqual(storeResult.newCheckpoint, bigIntProcessorCheckpoint(1n));

    storeResult = await storeProcessorCheckpoint(pool.execute, {
      processorId: shoppingCartProcessorId,
      partition: undefined,
      version: 1,
      newCheckpoint: shoppingCart.lastEvent.metadata.checkpoint!,
      lastProcessedCheckpoint: bigIntProcessorCheckpoint(1n),
      processorInstanceId: shoppingCartProcessorId,
      databaseSchemaName,
    });

    assertTrue(storeResult.success);
    assertDeepEqual(
      storeResult.newCheckpoint,
      shoppingCart.lastEvent.metadata.checkpoint!,
    );

    const shoppingCartCheckpoint = await readProcessorCheckpoint(pool.execute, {
      processorId: shoppingCartProcessorId,
      partition: undefined,
      databaseSchemaName,
    });

    assertDeepEqual(
      shoppingCartCheckpoint.lastProcessedCheckpoint,
      shoppingCart.lastEvent.metadata.checkpoint!,
    );

    const orderProcessorId = `processor-order-${order.streamId}`;

    let orderCheckpoint = await readProcessorCheckpoint(pool.execute, {
      processorId: orderProcessorId,
      partition: undefined,
      databaseSchemaName,
    });

    assertDeepEqual(orderCheckpoint, { lastProcessedCheckpoint: null });

    storeResult = await storeProcessorCheckpoint(pool.execute, {
      processorId: orderProcessorId,
      partition: undefined,
      version: 1,
      newCheckpoint: order.lastEvent.metadata.checkpoint!,
      lastProcessedCheckpoint: null,
      processorInstanceId: orderProcessorId,
      databaseSchemaName,
    });

    assertTrue(storeResult.success);
    assertDeepEqual(
      storeResult.newCheckpoint,
      order.lastEvent.metadata.checkpoint!,
    );

    orderCheckpoint = await readProcessorCheckpoint(pool.execute, {
      processorId: orderProcessorId,
      partition: undefined,
      databaseSchemaName,
    });

    assertDeepEqual(
      orderCheckpoint.lastProcessedCheckpoint,
      order.lastEvent.metadata.checkpoint!,
    );
  };
});
