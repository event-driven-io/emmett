import {
  assertEqual,
  assertThrowsAsync,
  asyncAwaiter,
} from '@event-driven-io/emmett';
import { MongoNotConnectedError } from 'mongodb';
import { v4 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, it, onTestFinished } from 'vitest';
import { getMongoDBEventStore, toStreamName } from '.';
import {
  assertCanAppend,
  ShoppingCartStreamType,
  type ShoppingCartEvent,
} from '../testing';
import {
  sharedMongoDBDatabase,
  type SharedMongoDBDatabase,
} from '../testing/sharedMongoDBDatabase';

void describe('MongoDBEventStore on process shutdown', () => {
  let database: SharedMongoDBDatabase;

  beforeAll(() => {
    database = sharedMongoDBDatabase();
  });

  afterAll(() => database.close());

  void it('closes the store when the process receives SIGTERM', async () => {
    const closed = asyncAwaiter();
    const eventStore = getMongoDBEventStore({
      connectionString: database.connectionString,
      clientOptions: { directConnection: true },
      hooks: { onClose: () => closed.resolve() },
    });
    onTestFinished(() => eventStore.close());
    await assertCanAppend(eventStore);

    process.emit('SIGTERM');
    await closed.wait;

    await assertThrowsAsync(
      () => assertCanAppend(eventStore),
      (error) => error instanceof MongoNotConnectedError,
    );
  });

  void it('closes the store on SIGTERM only after its processors have finished appending through it', async () => {
    let processorAppends = 0;
    let processorAppendsWhenStoreClosed: number | undefined;
    const storeClosed = asyncAwaiter();
    const eventStore = getMongoDBEventStore({
      connectionString: database.connectionString,
      clientOptions: { directConnection: true },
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
          await eventStore.appendToStream<ShoppingCartEvent>(
            toStreamName(ShoppingCartStreamType, uuid()),
            [
              {
                type: 'ProductItemAdded',
                data: {
                  productItem: { productId: '123', quantity: 10, price: 3 },
                },
              },
            ],
          );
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
