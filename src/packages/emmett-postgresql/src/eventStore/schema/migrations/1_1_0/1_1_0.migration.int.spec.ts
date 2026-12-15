import {
  dumbo,
  runSQLMigrations,
  single,
  SQL,
  type Dumbo,
} from '@event-driven-io/dumbo';
import { pgDumboDriver, type PgPool } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertEqual,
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
import { PostgreSQLEventStoreCheckpoint } from '../../readMessagesBatch';
import { readProcessorCheckpoint } from '../../readProcessorCheckpoint';
import { defaultTag } from '../../typing';
import { migrations_0_36_0 } from '../0_36_0';
import { migrations_0_38_7 } from '../0_38_7';
import { migrations_0_42_0 } from '../0_42_0';
import { migrations_0_43_0 } from '../0_43_0';
import {
  appendToStream,
  readEvents,
  storeProcessorCheckpoint,
  tryAcquireProcessorLock,
} from '../0_43_0/legacyApi';
import { migrations_1_1_0 } from './';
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

  void it('migrates from 0.43.0 schema and removes obsolete checkpoint compat', async () => {
    // Given
    await runSQLMigrations(pool, [
      ...migrations_0_36_0,
      ...migrations_0_38_7,
      ...migrations_0_42_0,
      ...migrations_0_43_0,
    ]);

    // When
    const { applied, skipped } = await runSQLMigrations(pool, migrations_1_1_0);

    // Then
    assertDeepEqual(migrations_1_1_0, applied);
    assertThatArray(skipped).isEmpty();
    const { data_type } = await single(
      pool.execute.query<{ data_type: string }>(
        SQL`SELECT data_type FROM information_schema.columns WHERE table_name = 'emt_messages' AND column_name = 'message_schema_version'`,
      ),
    );
    assertEqual('integer', data_type);

    const result = await assertCanAppendAndRead();
    await assertCanStoreAndReadCheckpoints(pool, result);
  });

  void it('migrates from 1.1.0 schema', async () => {
    // Given
    await runSQLMigrations(pool, [
      ...migrations_0_36_0,
      ...migrations_0_38_7,
      ...migrations_0_42_0,
      ...migrations_0_43_0,
      ...migrations_1_1_0,
    ]);

    // When
    const { applied, skipped } = await runSQLMigrations(pool, migrations_1_1_0);

    // Then
    assertThatArray(applied).isEmpty();
    assertDeepEqual(migrations_1_1_0, skipped);
  });

  void it('stores the first checkpoint over the processor lock placeholder after migrating from 0.43.0 schema', async () => {
    // Given
    await runSQLMigrations(pool, [
      ...migrations_0_36_0,
      ...migrations_0_38_7,
      ...migrations_0_42_0,
      ...migrations_0_43_0,
    ]);
    const result = await assertCanAppendAndRead();

    // When
    await runSQLMigrations(pool, migrations_1_1_0);

    const processorId = `processor-lock-placeholder-${result.shoppingCart.streamId}`;
    const lock = await tryAcquireProcessorLock(pool.execute, {
      lockKey: processorId,
      processorId,
      version: 1,
      partition: defaultTag,
      processorInstanceId: processorId,
    });
    assertTrue(lock.acquired);

    const storeResult = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      partition: undefined,
      version: 1,
      newCheckpoint: result.shoppingCart.lastCheckpoint,
      lastProcessedCheckpoint: null,
      processorInstanceId: processorId,
    });

    // Then
    assertDeepEqual(
      {
        success: true,
        newCheckpoint: result.shoppingCart.lastCheckpoint,
      },
      storeResult,
    );

    const { lastProcessedCheckpoint } = await readProcessorCheckpoint(
      pool.execute,
      { processorId, partition: undefined },
    );
    assertDeepEqual<unknown>(
      lastProcessedCheckpoint,
      result.shoppingCart.lastCheckpoint,
    );
  });

  void it('checkpoints stored before 1.1.0 still work after migration', async () => {
    // Given
    await runSQLMigrations(pool, [
      ...migrations_0_36_0,
      ...migrations_0_38_7,
      ...migrations_0_42_0,
      ...migrations_0_43_0,
    ]);
    const result = await assertCanAppendAndRead();

    const processorId = `processor-compat-${result.shoppingCart.streamId}`;
    const storeResult = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      newCheckpoint: result.shoppingCart.lastCheckpoint,
      lastProcessedCheckpoint: null,
      version: 1,
    });
    assertTrue(storeResult.success);

    // When
    await runSQLMigrations(pool, migrations_1_1_0);

    const { lastProcessedCheckpoint } = await readProcessorCheckpoint(
      pool.execute,
      { processorId, partition: undefined },
    );

    // Then
    assertDeepEqual<unknown>(
      lastProcessedCheckpoint,
      result.shoppingCart.lastCheckpoint,
    );
  });

  type AppendedStream = {
    streamId: string;
    lastGlobalPosition: bigint;
    lastCheckpoint: ProcessorCheckpoint;
  };

  const assertCanAppendAndRead = async (): Promise<{
    shoppingCart: AppendedStream;
    order: AppendedStream;
  }> => {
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

    const shoppingCartAppend = await appendToStream(pool.execute, {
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
    const orderAppend = await appendToStream(pool.execute, {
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

    const shoppingCartLastGlobalPosition =
      shoppingCartAppend.globalPositions[
        shoppingCartAppend.globalPositions.length - 1
      ]!;
    const orderLastGlobalPosition = orderAppend.globalPositions[0]!;

    return {
      shoppingCart: {
        streamId: shoppingCartId,
        lastGlobalPosition: shoppingCartLastGlobalPosition,
        lastCheckpoint: PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint({
          transactionId: shoppingCartAppend.transactionId,
          globalPosition: shoppingCartLastGlobalPosition,
        }),
      },
      order: {
        streamId: orderId,
        lastGlobalPosition: orderLastGlobalPosition,
        lastCheckpoint: PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint({
          transactionId: orderAppend.transactionId,
          globalPosition: orderLastGlobalPosition,
        }),
      },
    };
  };

  const assertCanStoreAndReadCheckpoints = async (
    pool: Dumbo,
    {
      shoppingCart,
      order,
    }: {
      shoppingCart: AppendedStream;
      order: AppendedStream;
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
      newCheckpoint: shoppingCart.lastCheckpoint,
      lastProcessedCheckpoint: bigIntProcessorCheckpoint(1n),
      processorInstanceId: shoppingCartProcessorId,
    });

    assertTrue(storeResult.success);
    assertDeepEqual(shoppingCart.lastCheckpoint, storeResult.newCheckpoint);

    const shoppingCartCheckpoint = await readProcessorCheckpoint(pool.execute, {
      processorId: shoppingCartProcessorId,
      partition: undefined,
    });

    assertDeepEqual(
      shoppingCart.lastCheckpoint,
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
      newCheckpoint: order.lastCheckpoint,
      lastProcessedCheckpoint: null,
      processorInstanceId: orderProcessorId,
    });

    assertTrue(storeResult.success);
    assertDeepEqual(order.lastCheckpoint, storeResult.newCheckpoint);

    orderCheckpoint = await readProcessorCheckpoint(pool.execute, {
      processorId: orderProcessorId,
      partition: undefined,
    });

    assertDeepEqual(
      order.lastCheckpoint,
      orderCheckpoint.lastProcessedCheckpoint,
    );
  };
});
