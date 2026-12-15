import {
  dumbo,
  runSQLMigrations,
  SQL,
  type Dumbo,
} from '@event-driven-io/dumbo';
import {
  functionExists,
  pgDumboDriver,
  type PgPool,
} from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertFalse,
  assertMatches,
  assertThatArray,
  assertTrue,
  bigIntProcessorCheckpoint,
  type Event,
  type ProcessorCheckpoint,
} from '@event-driven-io/emmett';
import { beforeEach, describe, it, onTestFinished } from 'vitest';
import {
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../../../../testing/postgreSQLTestDatabase';
import {
  getPostgreSQLEventStore,
  type PostgresEventStore,
} from '../../../postgreSQLEventStore';
import { defaultTag } from '../../typing';
import { migrations_0_36_0 } from '../0_36_0';
import { migrations_0_38_7 } from '../0_38_7';
import {
  insertSubscriptionCheckpoint,
  readSubscriptionCheckpoint,
  storeSubscriptionCheckpoint,
} from '../0_38_7/legacyApi';
import { migrations_0_42_0 } from '../0_42_0';
import {
  appendToStream,
  readEvents,
  readProcessorCheckpoint,
  storeProcessorCheckpoint,
} from './legacyApi';
import { pgEventStoreDriver } from '../../../../pg';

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
    onTestFinished(() => database.close());
    connectionString = database.connectionString;

    pool = dumbo({
      driver: pgDumboDriver,
      connectionString,
      transactionOptions: {
        allowNestedTransactions: true,
      },
    });
    onTestFinished(() => pool.close());

    // TODO: Change setup to schemas, when they're supported in Emmett instead of using separate containers
    eventStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: connectionString,
      pool: pool,
      schema: { autoMigration: 'None' },
    });
    onTestFinished(() => eventStore.close());
  });

  void it('migrates from 0.38.7 schema', async () => {
    // Given
    await runSQLMigrations(pool, [...migrations_0_36_0, ...migrations_0_38_7]);

    // When
    const { applied, skipped } = await runSQLMigrations(
      pool,
      migrations_0_42_0,
    );

    // Then
    assertDeepEqual(migrations_0_42_0, applied);
    assertThatArray(skipped).isEmpty();

    const result = await assertCanAppendAndRead();
    await assertCanStoreAndReadCheckpoints(pool, result);

    // Then
    assertTrue(
      await functionExists(pool.execute, 'emt_try_acquire_processor_lock'),
    );
    assertTrue(
      await functionExists(pool.execute, 'emt_release_processor_lock'),
    );
    assertTrue(await functionExists(pool.execute, 'emt_register_projection'));
    assertTrue(await functionExists(pool.execute, 'emt_activate_projection'));
    assertTrue(await functionExists(pool.execute, 'emt_deactivate_projection'));

    // Verify columns exist on emt_processors
    const processorsCreatedAtResult = await pool.execute.query<{
      column_name: string;
    }>(
      SQL`SELECT column_name FROM information_schema.columns WHERE table_name = 'emt_processors' AND column_name = 'created_at'`,
    );
    assertDeepEqual(1, processorsCreatedAtResult.rows.length);

    const processorsLastUpdatedResult = await pool.execute.query<{
      column_name: string;
    }>(
      SQL`SELECT column_name FROM information_schema.columns WHERE table_name = 'emt_processors' AND column_name = 'last_updated'`,
    );
    assertDeepEqual(1, processorsLastUpdatedResult.rows.length);

    // Verify columns exist on emt_projections
    const projectionsCreatedAtResult = await pool.execute.query<{
      column_name: string;
    }>(
      SQL`SELECT column_name FROM information_schema.columns WHERE table_name = 'emt_projections' AND column_name = 'created_at'`,
    );
    assertDeepEqual(1, projectionsCreatedAtResult.rows.length);

    const projectionsLastUpdatedResult = await pool.execute.query<{
      column_name: string;
    }>(
      SQL`SELECT column_name FROM information_schema.columns WHERE table_name = 'emt_projections' AND column_name = 'last_updated'`,
    );
    assertDeepEqual(1, projectionsLastUpdatedResult.rows.length);
  });

  void it('migrates from 0.42.0 schema', async () => {
    // Given
    await runSQLMigrations(pool, [
      ...migrations_0_36_0,
      ...migrations_0_38_7,
      ...migrations_0_42_0,
    ]);

    // When
    const { applied, skipped } = await runSQLMigrations(
      pool,
      migrations_0_42_0,
    );

    // Then
    assertThatArray(applied).isEmpty();
    assertDeepEqual(migrations_0_42_0, skipped);
  });

  void it('migrates pre-existing subscription checkpoint to processor table', async () => {
    // Given
    await runSQLMigrations(pool, [...migrations_0_36_0, ...migrations_0_38_7]);
    await insertSubscriptionCheckpoint(pool.execute, {
      subscriptionId: 'legacy-processor-1',
      position: 42n,
    });

    // When
    await runSQLMigrations(pool, migrations_0_42_0);

    // Then
    await assertDualWriteConsistency(
      pool,
      'legacy-processor-1',
      bigIntProcessorCheckpoint(42n),
    );
  });

  void it('old API insert propagates to new table', async () => {
    // Given
    await runSQLMigrations(pool, [
      ...migrations_0_36_0,
      ...migrations_0_38_7,
      ...migrations_0_42_0,
    ]);

    // When
    await storeSubscriptionCheckpoint(pool.execute, {
      subscriptionId: 'dual-write-test-1',
      position: 50n,
      checkPosition: null,
    });

    // Then
    await assertDualWriteConsistency(
      pool,
      'dual-write-test-1',
      bigIntProcessorCheckpoint(50n),
    );

    const checkpoint = await readProcessorCheckpoint(pool.execute, {
      processorId: 'dual-write-test-1',
      partition: undefined,
    });

    assertDeepEqual(
      bigIntProcessorCheckpoint(50n),
      checkpoint.lastProcessedCheckpoint,
    );
  });

  void it('interleaved operations: old insert -> new read -> new update', async () => {
    // Given
    await runSQLMigrations(pool, [
      ...migrations_0_36_0,
      ...migrations_0_38_7,
      ...migrations_0_42_0,
    ]);

    const processorId = 'interleaved-old-new-test';

    // When
    await storeSubscriptionCheckpoint(pool.execute, {
      subscriptionId: processorId,
      position: 5n,
      checkPosition: null,
    });

    const readResult = await readProcessorCheckpoint(pool.execute, {
      processorId,
      partition: undefined,
    });
    assertDeepEqual(
      bigIntProcessorCheckpoint(5n),
      readResult.lastProcessedCheckpoint,
    );

    const updateResult = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      partition: undefined,
      version: 1,
      newCheckpoint: bigIntProcessorCheckpoint(10n),
      lastProcessedCheckpoint: bigIntProcessorCheckpoint(5n),
      processorInstanceId: processorId,
    });

    // Then
    assertTrue(updateResult.success);
    assertDeepEqual(bigIntProcessorCheckpoint(10n), updateResult.newCheckpoint);
    await assertDualWriteConsistency(
      pool,
      processorId,
      bigIntProcessorCheckpoint(10n),
    );

    const finalRead = await readProcessorCheckpoint(pool.execute, {
      processorId,
      partition: undefined,
    });
    assertDeepEqual(
      bigIntProcessorCheckpoint(10n),
      finalRead.lastProcessedCheckpoint,
    );
  });

  void it('interleaved operations: new insert -> old query -> old update', async () => {
    // Given
    await runSQLMigrations(pool, [
      ...migrations_0_36_0,
      ...migrations_0_38_7,
      ...migrations_0_42_0,
    ]);

    const processorId = 'interleaved-new-old-test';

    // When
    const insertResult = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      partition: undefined,
      version: 1,
      newCheckpoint: bigIntProcessorCheckpoint(7n),
      lastProcessedCheckpoint: null,
      processorInstanceId: processorId,
    });

    assertTrue(insertResult.success);

    const subscriptionData = await readSubscriptionCheckpoint(pool.execute, {
      subscriptionId: processorId,
    });
    assertDeepEqual(7n, subscriptionData.position);

    await storeSubscriptionCheckpoint(pool.execute, {
      subscriptionId: processorId,
      position: 14n,
      checkPosition: 7n,
    });

    // Then
    await assertDualWriteConsistency(
      pool,
      processorId,
      bigIntProcessorCheckpoint(14n),
    );
  });

  void it('concurrent inserts via different APIs handled safely', async () => {
    // Given
    await runSQLMigrations(pool, [
      ...migrations_0_36_0,
      ...migrations_0_38_7,
      ...migrations_0_42_0,
    ]);

    const processorId = 'concurrent-insert-test';

    // When
    await storeSubscriptionCheckpoint(pool.execute, {
      subscriptionId: processorId,
      position: 15n,
      checkPosition: null,
    });

    const newApiResult = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      partition: undefined,
      version: 1,
      newCheckpoint: bigIntProcessorCheckpoint(20n),
      lastProcessedCheckpoint: null,
      processorInstanceId: processorId,
    });

    // Then
    assertFalse(newApiResult.success);
    assertTrue(
      newApiResult.reason === 'IGNORED' ||
        newApiResult.reason === 'MISMATCH' ||
        newApiResult.reason === 'CURRENT_AHEAD',
    );

    await assertDualWriteConsistency(
      pool,
      processorId,
      bigIntProcessorCheckpoint(15n),
    );
  });

  void it('handles maximum safe bigint value', async () => {
    // Given
    await runSQLMigrations(pool, [
      ...migrations_0_36_0,
      ...migrations_0_38_7,
      ...migrations_0_42_0,
    ]);

    const processorId = 'max-bigint-test';
    const maxBigInt = 9223372036854775807n;

    // When
    const insertResult = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      partition: undefined,
      version: 1,
      newCheckpoint: bigIntProcessorCheckpoint(maxBigInt),
      lastProcessedCheckpoint: null,
      processorInstanceId: processorId,
    });

    // Then
    assertTrue(insertResult.success);
    assertDeepEqual(
      bigIntProcessorCheckpoint(maxBigInt),
      insertResult.newCheckpoint,
    );

    const processorData = await queryProcessorCheckpoint(pool, processorId);
    assertDeepEqual(
      '9223372036854775807',
      processorData.lastProcessedCheckpoint,
    );
    assertDeepEqual(19, processorData.lastProcessedCheckpoint?.length);

    const readResult = await readProcessorCheckpoint(pool.execute, {
      processorId,
      partition: undefined,
    });
    assertDeepEqual(
      bigIntProcessorCheckpoint(maxBigInt),
      readResult.lastProcessedCheckpoint,
    );

    assertDeepEqual(maxBigInt, BigInt(processorData.lastProcessedCheckpoint!));
  });

  const assertCanAppendAndRead = async () => {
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

    const shoppingCartAppendResult = await appendToStream(pool.execute, {
      streamId: shoppingCartId,
      streamType: 'cart',
      events: [itemAdded, shoppingCartConfirmed],
    });

    const readShoppingCartResult = await readEvents<ShoppingCartEvent>(
      pool.execute,
      { streamId: shoppingCartId },
    );

    assertTrue(readShoppingCartResult.streamExists);
    assertDeepEqual(2n, readShoppingCartResult.currentStreamVersion);
    assertDeepEqual(2, readShoppingCartResult.events.length);
    assertMatches(itemAdded, readShoppingCartResult.events[0]);
    assertMatches(shoppingCartConfirmed, readShoppingCartResult.events[1]);

    const orderId = `order-${shoppingCartId}`;

    const orderInitiated: OrderInitiated = {
      type: 'OrderInitiated',
      data: {
        shoppingCartId: 'cart-123',
        orderId,
      },
    };
    const orderAppendResult = await appendToStream(pool.execute, {
      streamId: orderId,
      streamType: 'order',
      events: [orderInitiated],
    });

    const readOrderResult = await readEvents<OrderInitiated>(pool.execute, {
      streamId: orderId,
    });

    assertTrue(readOrderResult.streamExists);
    assertDeepEqual(1n, readOrderResult.currentStreamVersion);
    assertDeepEqual(1, readOrderResult.events.length);
    assertMatches(orderInitiated, readOrderResult.events[0]);

    return {
      shoppingCart: {
        streamId: shoppingCartId,
        lastGlobalPosition:
          shoppingCartAppendResult.globalPositions[
            shoppingCartAppendResult.globalPositions.length - 1
          ]!,
      },
      order: {
        streamId: orderId,
        lastGlobalPosition: orderAppendResult.globalPositions[0]!,
      },
    };
  };

  const assertCanStoreAndReadCheckpoints = async (
    pool: Dumbo,
    {
      shoppingCart,
      order,
    }: {
      shoppingCart: { streamId: string; lastGlobalPosition: bigint };
      order: { streamId: string; lastGlobalPosition: bigint };
    },
  ) => {
    const shoppingCartProcessorId = `processor-shopping-cart-${shoppingCart.streamId}`;

    let storeResult = await storeProcessorCheckpoint(pool.execute, {
      processorId: shoppingCartProcessorId,
      partition: undefined,
      version: 1,
      newCheckpoint: bigIntProcessorCheckpoint(1n),
      lastProcessedCheckpoint: null,
      processorInstanceId: shoppingCartProcessorId,
    });

    assertTrue(storeResult.success);
    assertDeepEqual(bigIntProcessorCheckpoint(1n), storeResult.newCheckpoint);

    storeResult = await storeProcessorCheckpoint(pool.execute, {
      processorId: shoppingCartProcessorId,
      partition: undefined,
      version: 1,
      newCheckpoint: bigIntProcessorCheckpoint(shoppingCart.lastGlobalPosition),
      lastProcessedCheckpoint: bigIntProcessorCheckpoint(1n),
      processorInstanceId: shoppingCartProcessorId,
    });

    assertTrue(storeResult.success);
    assertDeepEqual(
      bigIntProcessorCheckpoint(shoppingCart.lastGlobalPosition),
      storeResult.newCheckpoint,
    );

    const shoppingCartCheckpoint = await readProcessorCheckpoint(pool.execute, {
      processorId: shoppingCartProcessorId,
      partition: undefined,
    });

    assertDeepEqual(
      bigIntProcessorCheckpoint(shoppingCart.lastGlobalPosition),
      shoppingCartCheckpoint.lastProcessedCheckpoint,
    );

    const orderProcessorId = `processor-order-${order.streamId}`;

    let orderCheckpoint = await readProcessorCheckpoint(pool.execute, {
      processorId: orderProcessorId,
      partition: undefined,
    });

    assertDeepEqual({ lastProcessedCheckpoint: null }, orderCheckpoint);

    storeResult = await storeProcessorCheckpoint(pool.execute, {
      processorId: orderProcessorId,
      partition: undefined,
      version: 1,
      newCheckpoint: bigIntProcessorCheckpoint(order.lastGlobalPosition),
      lastProcessedCheckpoint: null,
      processorInstanceId: orderProcessorId,
    });

    assertTrue(storeResult.success);
    assertDeepEqual(
      bigIntProcessorCheckpoint(order.lastGlobalPosition),
      storeResult.newCheckpoint,
    );

    orderCheckpoint = await readProcessorCheckpoint(pool.execute, {
      processorId: orderProcessorId,
      partition: undefined,
    });

    assertDeepEqual(
      bigIntProcessorCheckpoint(order.lastGlobalPosition),
      orderCheckpoint.lastProcessedCheckpoint,
    );
  };

  const queryProcessorCheckpoint = async (
    pool: Dumbo,
    processorId: string,
    partition?: string,
  ): Promise<{
    lastProcessedCheckpoint: string | null;
    transactionId: string | null;
  }> => {
    const result = await pool.execute.query<{
      last_processed_checkpoint: string | null;
      last_processed_transaction_id: string | null;
    }>(
      SQL`
        SELECT last_processed_checkpoint, last_processed_transaction_id
         FROM emt_processors
         WHERE processor_id = ${processorId} AND partition = ${partition ?? defaultTag}`,
    );

    const row = result.rows[0];
    return {
      lastProcessedCheckpoint: row?.last_processed_checkpoint ?? null,
      transactionId: row?.last_processed_transaction_id ?? null,
    };
  };

  const assertDualWriteConsistency = async (
    pool: Dumbo,
    processorId: string,
    expectedPosition: ProcessorCheckpoint,
    partition?: string,
  ): Promise<void> => {
    const subscriptionData = await readSubscriptionCheckpoint(pool.execute, {
      subscriptionId: processorId,
      partition,
    });
    const processorData = await queryProcessorCheckpoint(
      pool,
      processorId,
      partition,
    );

    assertDeepEqual(
      expectedPosition,
      bigIntProcessorCheckpoint(subscriptionData.position!),
    );
    assertDeepEqual(expectedPosition, processorData.lastProcessedCheckpoint);
    assertDeepEqual(
      processorData.transactionId,
      subscriptionData.transactionId,
    );
  };
});
