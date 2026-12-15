import {
  assertEqual,
  assertRejects,
  asyncAwaiter,
} from '@event-driven-io/emmett';
import path from 'path';
import { fileURLToPath } from 'url';
import { v4 as uuid } from 'uuid';
import { beforeEach, describe, it, onTestFinished } from 'vitest';
import { sqlite3EventStoreDriver } from '..';
import type { ShoppingCartEvent } from '../../../testing/shoppingCart.domain';
import { getSQLiteEventStore } from '../../../eventStore/SQLiteEventStore';
import { deleteSQLiteDatabaseFiles } from '../testing/sqliteTestDatabase';

const productItemAdded: ShoppingCartEvent = {
  type: 'ProductItemAdded',
  data: { productItem: { productId: '123', quantity: 10, price: 3 } },
};

void describe('SQLiteEventStore on process shutdown', () => {
  const testDatabasePath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
    'testing',
  );
  let fileName: string;

  beforeEach(() => {
    fileName = path.resolve(testDatabasePath, `shutdown-${uuid()}.db`);
    onTestFinished(() => deleteSQLiteDatabaseFiles(fileName));
  });

  void it('closes the store when the process receives SIGTERM', async () => {
    const closed = asyncAwaiter();
    const eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName,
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
    const eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName,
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
