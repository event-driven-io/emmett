import { dumbo, runSQLMigrations, type Dumbo } from '@event-driven-io/dumbo';
import { pgDumboDriver, type PgPool } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertMatches,
  assertThatArray,
  assertTrue,
  type Event,
} from '@event-driven-io/emmett';
import { beforeEach, describe, it, onTestFinished } from 'vitest';
import { migrations_0_38_7 } from '.';
import {
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../../../../testing/postgreSQLTestDatabase';
import {
  getPostgreSQLEventStore,
  type PostgresEventStore,
} from '../../../postgreSQLEventStore';
import { migrations_0_36_0 } from '../0_36_0';
import {
  appendToStream,
  readEvents,
  readSubscriptionCheckpoint,
  storeSubscriptionCheckpoint,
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

  void it('migrates from 0.36.0 schema', async () => {
    // Given
    await runSQLMigrations(pool, migrations_0_36_0);

    // When
    const { applied, skipped } = await runSQLMigrations(
      pool,
      migrations_0_38_7,
    );

    // Then
    assertDeepEqual(migrations_0_38_7, applied);
    assertThatArray(skipped).isEmpty();

    const result = await assertCanAppendAndRead();
    await assertCanStoreAndReadCheckpoints(pool, result);
  });

  void it('migrates from 0.38.7 schema', async () => {
    // Given
    await runSQLMigrations(pool, [...migrations_0_36_0, ...migrations_0_38_7]);

    // When
    const { applied, skipped } = await runSQLMigrations(
      pool,
      migrations_0_38_7,
    );

    // Then
    assertThatArray(applied).isEmpty();
    assertDeepEqual(migrations_0_38_7, skipped);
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

    let storeResult = await storeSubscriptionCheckpoint(pool.execute, {
      subscriptionId: shoppingCartProcessorId,
      position: 1n,
      checkPosition: null,
    });

    assertDeepEqual(1, storeResult.result);

    storeResult = await storeSubscriptionCheckpoint(pool.execute, {
      subscriptionId: shoppingCartProcessorId,
      position: shoppingCart.lastGlobalPosition,
      checkPosition: 1n,
    });

    assertDeepEqual(1, storeResult.result);

    const shoppingCartCheckpoint = await readSubscriptionCheckpoint(
      pool.execute,
      { subscriptionId: shoppingCartProcessorId },
    );

    assertDeepEqual(
      shoppingCart.lastGlobalPosition,
      shoppingCartCheckpoint.position,
    );

    const orderProcessorId = `processor-order-${order.streamId}`;

    let orderCheckpoint = await readSubscriptionCheckpoint(pool.execute, {
      subscriptionId: orderProcessorId,
    });

    assertDeepEqual(null, orderCheckpoint.position);

    storeResult = await storeSubscriptionCheckpoint(pool.execute, {
      subscriptionId: orderProcessorId,
      position: order.lastGlobalPosition,
      checkPosition: null,
    });

    assertDeepEqual(1, storeResult.result);

    orderCheckpoint = await readSubscriptionCheckpoint(pool.execute, {
      subscriptionId: orderProcessorId,
    });
    assertDeepEqual(order.lastGlobalPosition, orderCheckpoint.position);
  };
});
