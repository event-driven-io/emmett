import {
  assertEqual,
  assertRejects,
  asyncAwaiter,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, it, onTestFinished } from 'vitest';
import { pgEventStoreDriver } from '../pg';
import {
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../testing/postgreSQLTestDatabase';
import type { ShoppingCartEvent } from '../testing/shoppingCart.domain';
import { getPostgreSQLEventStore } from './postgreSQLEventStore';

const productItemAdded: ShoppingCartEvent = {
  type: 'ProductItemAdded',
  data: { productItem: { productId: '123', quantity: 10, price: 3 } },
};

void describe('PostgreSQLEventStore on process shutdown', () => {
  let database: PostgreSQLTestDatabase;

  beforeAll(async () => {
    database = await sharedPostgreSQLDatabase();
  });

  afterAll(() => database?.close());

  void it('closes the store when the process receives SIGTERM', async () => {
    const closed = asyncAwaiter();
    const eventStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: database.connectionStringFor({
        applicationName: uuid(),
      }),
      hooks: { onClose: () => closed.resolve() },
    });
    onTestFinished(() => eventStore.close());
    await eventStore.appendToStream(`shopping_cart-${uuid()}`, [
      productItemAdded,
    ]);

    process.emit('SIGTERM');
    await closed.wait;

    await assertRejects(
      eventStore.appendToStream(`shopping_cart-${uuid()}`, [productItemAdded]),
    );
  });

  void it('closes the store on SIGTERM only after its processors have finished appending through it', async () => {
    let processorAppends = 0;
    let processorAppendsWhenStoreClosed: number | undefined;
    const storeClosed = asyncAwaiter();
    const eventStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: database.connectionStringFor({
        applicationName: uuid(),
      }),
      hooks: {
        onClose: () => {
          processorAppendsWhenStoreClosed = processorAppends;
          storeClosed.resolve();
        },
      },
    });
    onTestFinished(() => eventStore.close());

    const consumer = eventStore.consumer();
    consumer.reactor<ShoppingCartEvent>({
      processorId: uuid(),
      eachMessage: () => {},
      hooks: {
        onClose: async () => {
          await eventStore.appendToStream(`shopping_cart-${uuid()}`, [
            productItemAdded,
          ]);
          processorAppends++;
        },
      },
    });
    onTestFinished(() => consumer.close());
    void consumer.start();
    await consumer.whenStarted();

    process.emit('SIGTERM');
    await storeClosed.wait;

    assertEqual(1, processorAppends);
    assertEqual(1, processorAppendsWhenStoreClosed);
  });
});
