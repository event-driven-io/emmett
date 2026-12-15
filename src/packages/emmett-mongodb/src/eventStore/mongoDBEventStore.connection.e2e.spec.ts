import {
  assertEqual,
  assertIsNotNull,
  assertThrowsAsync,
  EmmettTelemetryNaming,
  ObservabilitySpec,
} from '@event-driven-io/emmett';
import { MongoClient, MongoNotConnectedError } from 'mongodb';
import { afterAll, beforeAll, describe, it, onTestFinished } from 'vitest';
import { getMongoDBEventStore, toStreamCollectionName } from '.';
import { assertCanAppend, ShoppingCartStreamType } from '../testing';
import {
  sharedMongoDBDatabase,
  type SharedMongoDBDatabase,
} from '../testing/sharedMongoDBDatabase';

void describe('MongoDBEventStore connection', () => {
  let database: SharedMongoDBDatabase;

  beforeAll(() => {
    database = sharedMongoDBDatabase();
  });

  afterAll(() => database.close());

  void it('connects using connection string', async () => {
    await using eventStore = getMongoDBEventStore({
      connectionString: database.connectionString,
      clientOptions: { directConnection: true },
    });

    await assertCanAppend(eventStore);
  });

  void it('disconnects on close', async () => {
    // given
    const eventStore = getMongoDBEventStore({
      connectionString: database.connectionString,
      clientOptions: { directConnection: true },
    });
    // and
    await assertCanAppend(eventStore);

    // when
    await eventStore.close();

    // then
    await assertThrowsAsync(
      () => assertCanAppend(eventStore),
      (error) => error instanceof MongoNotConnectedError,
    );
  });

  void it('runs the close hook within the store close span when it is closed', async () => {
    let closeHookCalls = 0;

    await ObservabilitySpec.for({ naming: EmmettTelemetryNaming })(
      (observability) =>
        getMongoDBEventStore({
          connectionString: database.connectionString,
          clientOptions: { directConnection: true },
          observability,
          hooks: {
            onClose: () => {
              closeHookCalls++;
            },
          },
        }),
    )
      .when((eventStore) => eventStore.close())
      .then(({ spans }) => {
        assertEqual(1, closeHookCalls);
        spans
          .hasSingleSpanNamed('emmett.event_store.close')
          .hasChildNamed('emmett.event_store.hooks.on_close');
      });
  });

  void it('closes the store when it leaves an await using block', async () => {
    let closeHookCalls = 0;
    {
      await using _store = getMongoDBEventStore({
        connectionString: database.connectionString,
        clientOptions: { directConnection: true },
        hooks: {
          onClose: () => {
            closeHookCalls++;
          },
        },
      });
    }

    assertEqual(1, closeHookCalls);
  });

  void it('connects using not-connected client', async () => {
    await using client = new MongoClient(database.connectionString, {
      directConnection: true,
    });

    const eventStore = getMongoDBEventStore({
      client,
    });

    await assertCanAppend(eventStore);

    // this should succeed as event store should call connect internally
    const stream = await client
      .db()
      .collection(toStreamCollectionName(ShoppingCartStreamType))
      .findOne();
    assertIsNotNull(stream);
  });

  void it('connects using connected client', async () => {
    const client = new MongoClient(database.connectionString, {
      directConnection: true,
    });

    await client.connect();
    onTestFinished(() => client.close());

    const eventStore = getMongoDBEventStore({
      client,
    });

    await assertCanAppend(eventStore);
  });
});
