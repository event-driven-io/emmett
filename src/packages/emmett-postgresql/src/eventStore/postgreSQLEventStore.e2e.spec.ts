import { EmmettTelemetryNaming } from '@event-driven-io/emmett';
import {
  ObservabilitySpec,
  testObservabilityContextGenerator,
} from '@event-driven-io/almanac';
import { dumbo, SQL } from '@event-driven-io/dumbo';
import { pgDumboDriver } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertIsNotNull,
  assertMatches,
  assertRejects,
  assertThatArray,
  assertThrowsAsync,
  assertTrue,
  EmmettAttributes,
  EmmettError,
  ExpectedVersionConflictError,
  MessagingAttributes,
  projections,
  setupEmmettObservability,
  type EmmettObservabilityConfig,
  type Event,
  type ReadEvent,
  type RecordedMessage,
} from '@event-driven-io/emmett';
import { pongoClient, type PongoClient } from '@event-driven-io/pongo';
import pg from 'pg';
import { v4 as uuid } from 'uuid';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  it,
  onTestFinished,
} from 'vitest';
import { pgEventStoreDriver } from '../pg';
import {
  pgBouncerConnectionModes,
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../testing/postgreSQLTestDatabase';
import {
  getPostgreSQLEventStore,
  type PostgresEventStore,
} from './postgreSQLEventStore';
import {
  postgreSQLProjection,
  postgreSQLRawSQLProjection,
} from './projections';
import { pongoSingleStreamProjection } from './projections/pongo/pongoProjections';

void describe('PostgreSQLEventStore', () => {
  const given = ObservabilitySpec.for({ naming: EmmettTelemetryNaming });
  let database: PostgreSQLTestDatabase;
  let eventStore: PostgresEventStore;
  let connectionString: string;
  let pongo: PongoClient;

  const productItem: PricedProductItem = {
    productId: '123',
    quantity: 10,
    price: 3,
  };
  let clientId: string;
  let shoppingCartId: string;
  let schemaHookCreationHookCalls = 0;

  beforeAll(async () => {
    database = await sharedPostgreSQLDatabase();
    connectionString = database.connectionString;
    pongo = pongoClient({
      connectionString,
      driver: pgEventStoreDriver.pongoDriver,
      connectionOptions: {
        transactionOptions: {
          allowNestedTransactions: true,
        },
      },
    });
  });

  beforeEach(() => {
    eventStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: connectionString,
      projections: projections.inline([
        shoppingCartShortInfoProjection,
        customProjection,
      ]),
      hooks: {
        onAfterSchemaCreated: () => {
          schemaHookCreationHookCalls++;
        },
      },
    });
    clientId = uuid();
    shoppingCartId = `shopping_cart-${clientId}`;
    schemaHookCreationHookCalls = 0;

    onTestFinished(() => eventStore?.close());
  });

  afterAll(async () => {
    await pongo?.close();
    await database?.close();
  });

  void it('should create schema only once ', async () => {
    await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
      {
        type: 'ProductItemAdded',
        data: { productItem },
        metadata: { clientId },
      },
    ]);
    await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
      {
        type: 'ProductItemAdded',
        data: { productItem },
        metadata: { clientId },
      },
    ]);

    assertEqual(1, schemaHookCreationHookCalls);
  });

  void it('should use a provided native PostgreSQL pool', async () => {
    const sharedPool = new pg.Pool({ connectionString });
    onTestFinished(() => sharedPool.end());

    await using store = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      // Ensure this test cannot pass through a driver registered by imports.
      connectionString: 'provided-by-native-pool',
      schema: {
        autoMigration: 'CreateOrUpdate',
      },
      connectionOptions: {
        pooled: true,
        pool: sharedPool,
      },
    });

    const result = await store.appendToStream<ShoppingCartEvent>(
      shoppingCartId,
      [
        {
          type: 'ProductItemAdded',
          data: { productItem },
          metadata: { clientId },
        },
      ],
    );

    assertEqual(1n, result.nextExpectedStreamVersion);
  });

  void it('keeps appending through a store when another store on the same connection string is closed twice', async () => {
    await using closedTwice = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString,
    });

    await closedTwice.close();
    await closedTwice.close();

    const result = await eventStore.appendToStream<ShoppingCartEvent>(
      shoppingCartId,
      [
        {
          type: 'ProductItemAdded',
          data: { productItem },
          metadata: { clientId },
        },
      ],
    );

    assertEqual(1n, result.nextExpectedStreamVersion);
  });

  void it('leaves a pool it was given open when it is closed', async () => {
    const ownConnectionString = `${connectionString}?application_name=${uuid()}`;
    const pool = dumbo({
      driver: pgDumboDriver,
      connectionString: ownConnectionString,
    });
    onTestFinished(() => pool.close());

    await using store = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: ownConnectionString,
      pool,
    });

    await store.close();

    const { rows } = await pool.execute.query<{ one: number }>(
      SQL`SELECT 1 AS one`,
    );
    assertDeepEqual([{ one: 1 }], rows);
  });

  void it('runs the close hook within the store close span when it is closed', async () => {
    let closeHookCalls = 0;

    await given((observability) =>
      getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString,
        observability,
        hooks: {
          onClose: () => {
            closeHookCalls++;
          },
        },
      }),
    )
      .when((store) => store.close())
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
      await using _store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString,
        hooks: {
          onClose: () => {
            closeHookCalls++;
          },
        },
      });
    }

    assertEqual(1, closeHookCalls);
  });

  void it('closes the consumers it created before it closes its pool', async () => {
    const calls: string[] = [];
    await using store = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString,
      hooks: {
        onClose: () => {
          calls.push('store');
        },
      },
    });
    const consumer = store.consumer({
      hooks: {
        onClose: async () => {
          await store.streamExists(uuid());
          calls.push('consumer');
        },
      },
    });
    await consumer.init();

    await store.close();

    assertDeepEqual(['consumer', 'store'], calls);
  });

  void it('should create schema only once with session', async () => {
    await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
      {
        type: 'ProductItemAdded',
        data: { productItem },
        metadata: { clientId },
      },
    ]);
    await eventStore.withSession(({ eventStore: session }) =>
      session.appendToStream<ShoppingCartEvent>(shoppingCartId, [
        {
          type: 'ProductItemAdded',
          data: { productItem },
          metadata: { clientId },
        },
      ]),
    );

    assertEqual(1, schemaHookCreationHookCalls);
  });

  void it('should create schema only once with session before a regular append', async () => {
    await eventStore.withSession(({ eventStore: session }) =>
      session.appendToStream<ShoppingCartEvent>(shoppingCartId, [
        {
          type: 'ProductItemAdded',
          data: { productItem },
          metadata: { clientId },
        },
      ]),
    );
    await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
      {
        type: 'ProductItemAdded',
        data: { productItem },
        metadata: { clientId },
      },
    ]);

    assertEqual(1, schemaHookCreationHookCalls);
  });

  void it('should create schema only once with two sessions', async () => {
    await eventStore.withSession(({ eventStore: session }) =>
      session.appendToStream<ShoppingCartEvent>(shoppingCartId, [
        {
          type: 'ProductItemAdded',
          data: { productItem },
          metadata: { clientId },
        },
      ]),
    );
    await eventStore.withSession(({ eventStore: session }) =>
      session.appendToStream<ShoppingCartEvent>(shoppingCartId, [
        {
          type: 'ProductItemAdded',
          data: { productItem },
          metadata: { clientId },
        },
      ]),
    );

    assertEqual(1, schemaHookCreationHookCalls);
  });

  void it('appends events to multiple streams with transaction from dumbo', async () => {
    // Given
    const pool = dumbo({
      driver: pgDumboDriver,
      connectionString,
      transactionOptions: { allowNestedTransactions: true },
    });

    const courseId = uuid();
    const studentId = uuid();

    const enrolled = {
      type: 'EnrolledToCourse',
      data: {
        courseId,
        studentId,
      },
    };

    // When
    onTestFinished(() => pool.close());

    await pool.withTransaction(async ({ connection }) => {
      await using transactionalEventStore = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionOptions: { connection },
      });

      await transactionalEventStore.appendToStream(courseId, [enrolled]);
      await transactionalEventStore.appendToStream(studentId, [enrolled]);
    });

    // Then
    const courseStream =
      await eventStore.readStream<ShoppingCartEvent>(courseId);
    const studentStream =
      await eventStore.readStream<ShoppingCartEvent>(studentId);

    assertMatches([enrolled], courseStream.events);
    assertMatches([enrolled], studentStream.events);
  });

  void it('rejects all appends when one append to multiple streams on any error within transaction', async () => {
    // Given
    const pool = dumbo({
      driver: pgDumboDriver,
      connectionString,
      transactionOptions: { allowNestedTransactions: true },
    });

    const courseId = uuid();
    const studentId = uuid();

    const enrolled = {
      type: 'EnrolledToCourse',
      data: {
        courseId,
        studentId,
      },
    };

    // When
    onTestFinished(() => pool.close());

    await assertThrowsAsync(
      () =>
        pool.withTransaction(async ({ connection }) => {
          await using transactionalEventStore = getPostgreSQLEventStore({
            driver: pgEventStoreDriver,
            connectionOptions: { connection },
          });

          await transactionalEventStore.appendToStream(courseId, [enrolled]);
          await transactionalEventStore.appendToStream(studentId, [enrolled]);

          throw new EmmettError('You shall not pass!');
        }),
      (error) => error.message === 'You shall not pass!',
    );

    // Then
    const courseStream =
      await eventStore.readStream<ShoppingCartEvent>(courseId);
    const studentStream =
      await eventStore.readStream<ShoppingCartEvent>(studentId);

    assertThatArray(courseStream.events).isEmpty();
    assertThatArray(studentStream.events).isEmpty();
  });

  void it('commits the appends of a session that joined a transaction together with that transaction', async () => {
    // Given
    const pool = dumbo({
      driver: pgDumboDriver,
      connectionString,
      transactionOptions: { allowNestedTransactions: true },
    });
    const courseId = uuid();
    const enrolled = {
      type: 'EnrolledToCourse',
      data: { courseId, studentId: uuid() },
    };

    // When
    onTestFinished(() => pool.close());

    await pool.withTransaction((transaction) =>
      eventStore.withSession(
        ({ eventStore: session }) =>
          session.appendToStream(courseId, [enrolled]),
        { transaction },
      ),
    );

    // Then
    const courseStream =
      await eventStore.readStream<ShoppingCartEvent>(courseId);

    assertMatches([enrolled], courseStream.events);
  });

  void it('rolls back the appends of a session that joined a transaction together with that transaction', async () => {
    // Given
    const pool = dumbo({
      driver: pgDumboDriver,
      connectionString,
      transactionOptions: { allowNestedTransactions: true },
    });
    const courseId = uuid();
    const enrolled = {
      type: 'EnrolledToCourse',
      data: { courseId, studentId: uuid() },
    };

    // When
    onTestFinished(() => pool.close());

    await assertThrowsAsync(
      () =>
        pool.withTransaction(async (transaction) => {
          await eventStore.withSession(
            ({ eventStore: session }) =>
              session.appendToStream(courseId, [enrolled]),
            { transaction },
          );

          throw new EmmettError('You shall not pass!');
        }),
      (error) => error.message === 'You shall not pass!',
    );

    // Then
    const courseStream =
      await eventStore.readStream<ShoppingCartEvent>(courseId);

    assertThatArray(courseStream.events).isEmpty();
  });

  void it('commits the appends to many streams of a session that opened its own transaction together', async () => {
    // Given
    const courseId = uuid();
    const studentId = uuid();
    const enrolled = {
      type: 'EnrolledToCourse',
      data: { courseId, studentId },
    };

    // When
    await eventStore.withSession(
      async ({ eventStore: session }) => {
        await session.appendToStream(courseId, [enrolled]);
        await session.appendToStream(studentId, [enrolled]);
      },
      { transaction: true },
    );

    // Then
    const courseStream =
      await eventStore.readStream<ShoppingCartEvent>(courseId);
    const studentStream =
      await eventStore.readStream<ShoppingCartEvent>(studentId);

    assertMatches([enrolled], courseStream.events);
    assertMatches([enrolled], studentStream.events);
  });

  void it('rolls back the appends to many streams of a session that opened its own transaction when it fails', async () => {
    // Given
    const courseId = uuid();
    const studentId = uuid();
    const enrolled = {
      type: 'EnrolledToCourse',
      data: { courseId, studentId },
    };

    // When
    await assertThrowsAsync(
      () =>
        eventStore.withSession(
          async ({ eventStore: session }) => {
            await session.appendToStream(courseId, [enrolled]);
            await session.appendToStream(studentId, [enrolled]);

            throw new EmmettError('You shall not pass!');
          },
          { transaction: true },
        ),
      (error) => error.message === 'You shall not pass!',
    );

    // Then
    const courseStream =
      await eventStore.readStream<ShoppingCartEvent>(courseId);
    const studentStream =
      await eventStore.readStream<ShoppingCartEvent>(studentId);

    assertThatArray(courseStream.events).isEmpty();
    assertThatArray(studentStream.events).isEmpty();
  });

  void it('should append events correctly using appendEvent function', async () => {
    const discount = 10;
    handledEventsInCustomProjection = [];

    await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
      {
        type: 'ProductItemAdded',
        data: { productItem },
        metadata: { clientId },
      },
    ]);
    await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
      {
        type: 'ProductItemAdded',
        data: { productItem },
        metadata: { clientId },
      },
    ]);
    await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
      {
        type: 'DiscountApplied',
        data: { percent: discount, couponId: uuid() },
        metadata: { clientId },
      },
    ]);

    const shoppingCartShortInfo = pongo
      .db()
      .collection<ShoppingCartShortInfo>(shoppingCartShortInfoCollectionName);

    const document = await shoppingCartShortInfo.findOne({
      _id: shoppingCartId,
    });
    assertIsNotNull(document);
    assertDeepEqual(
      {
        _id: shoppingCartId,
        productItemsCount: 20,
        totalAmount: 54,
        _version: 3n,
      },
      { ...document, _id: shoppingCartId },
    );

    assertEqual(3, handledEventsInCustomProjection.length);
  });

  void it('should allow events to be processed in the onBeforeCommit hook', async () => {
    const savedEvents: ReadEvent[] = [];
    await using hookedStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString,
      schema: { autoMigration: 'None' },
      hooks: {
        onBeforeCommit: (messages): void => {
          savedEvents.push(...messages);
        },
      },
    });

    await hookedStore.appendToStream<ShoppingCartEvent>(
      `shopping_cart-${uuid()}`,
      [
        {
          type: 'ProductItemAdded',
          data: { productItem },
          metadata: { clientId },
        },
      ],
    );

    assertEqual(1, savedEvents.length);
    assertEqual('ProductItemAdded', savedEvents[0]!.type);
  });

  void it('inline projections and the onBeforeCommit hook receive the appended messages with their top-level schema version', async () => {
    type ClientMetadata = { clientId: string; schemaVersion?: string };
    type ClientProductItemAdded = Event<
      'ProductItemAdded',
      { productItem: PricedProductItem },
      ClientMetadata
    >;
    type VersionedProductItemAdded = Event<
      'ProductItemAdded',
      { productItem: PricedProductItem },
      ClientMetadata,
      2
    >;
    const projected: RecordedMessage[] = [];
    const hooked: RecordedMessage[] = [];
    await using hookedStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString,
      projections: projections.inline([
        postgreSQLProjection<ClientProductItemAdded>({
          name: `schema_version_projection_${uuid().replaceAll('-', '_')}`,
          canHandle: ['ProductItemAdded'],
          handle: (events) => {
            projected.push(...events);
          },
        }),
      ]),
      hooks: {
        onBeforeCommit: (messages): void => {
          hooked.push(...messages);
        },
      },
    });
    const versioned: VersionedProductItemAdded = {
      type: 'ProductItemAdded',
      data: { productItem },
      metadata: { clientId: 'versioned' },
      schemaVersion: 2,
    };
    const unversioned: ClientProductItemAdded = {
      type: 'ProductItemAdded',
      data: { productItem },
      metadata: { clientId: 'unversioned' },
    };
    const versionedInMetadata: ClientProductItemAdded = {
      type: 'ProductItemAdded',
      data: { productItem },
      metadata: { clientId: 'metadata', schemaVersion: '2' },
    };
    const streamName = `shopping_cart-${uuid()}`;

    await hookedStore.appendToStream(streamName, [
      versioned,
      unversioned,
      versionedInMetadata,
    ]);
    const { events } = await hookedStore.readStream(streamName);

    assertDeepEqual(
      [2, 1, 2],
      events.map((event) => event.schemaVersion),
    );
    assertTrue(events.every((event) => !('schemaVersion' in event.metadata)));
    const beforeCommit = events.map(
      ({ metadata: { checkpoint: _checkpoint, ...metadata }, ...event }) => ({
        ...event,
        metadata,
      }),
    );
    assertDeepEqual(beforeCommit, projected);
    assertDeepEqual(beforeCommit, hooked);
  });

  void it('should record observability while appending', async () => {
    const observedShoppingCartId = `shopping_cart-${uuid()}`;

    await given((observability) =>
      getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        observability,
      }),
    )
      .when((eventStore) =>
        eventStore.appendToStream<ShoppingCartEvent>(observedShoppingCartId, [
          {
            type: 'ProductItemAdded',
            data: { productItem },
            metadata: { clientId },
          },
        ]),
      )
      .then(({ spans }) => {
        spans.hasSingleSpanNamed('emmett.stream.append').hasAttributes({
          [EmmettAttributes.stream.operation]: 'append',
          [EmmettAttributes.stream.name]: observedShoppingCartId,
          [EmmettAttributes.stream.append.message.count]: 1,
          [EmmettAttributes.stream.version.after]: 1,
        });
      });
  });

  void it('roots the persisted causationId on the correlationId when unset', async () => {
    const observedShoppingCartId = `shopping_cart-${uuid()}`;

    await given(
      async (observability) => {
        const eventStore = getPostgreSQLEventStore({
          driver: pgEventStoreDriver,
          connectionString: connectionString,
          observability,
        });
        await eventStore.appendToStream<ShoppingCartEvent>(
          observedShoppingCartId,
          [
            {
              type: 'ProductItemAdded',
              data: { productItem },
              metadata: { clientId },
            },
          ],
        );
        return eventStore;
      },
      {
        contextGenerator: testObservabilityContextGenerator({
          traceIds: 'append-trace',
          spanIds: 'append-span',
          messageIds: 'appended-message',
          correlationIds: 'generated-correlation',
        }),
      },
    )
      .when((eventStore) =>
        eventStore.readStream<ShoppingCartEvent>(observedShoppingCartId),
      )
      .then(({ result }) => {
        const { messageId, correlationId, causationId, traceId, spanId } =
          result.events[0]!.metadata;

        assertDeepEqual(
          {
            messageId: 'appended-message',
            correlationId: 'generated-correlation',
            // an unseeded causation roots itself on the correlation
            causationId: 'generated-correlation',
            traceId: 'append-trace',
            spanId: 'append-span',
          },
          { messageId, correlationId, causationId, traceId, spanId },
        );
      });
  });

  void it('persists the triggering messageId as causationId when seeded', async () => {
    const observedShoppingCartId = `shopping_cart-${uuid()}`;

    await given(async (observability) => {
      const eventStore = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        observability,
      });
      await eventStore.appendToStream<ShoppingCartEvent>(
        observedShoppingCartId,
        [
          {
            type: 'ProductItemAdded',
            data: { productItem },
            metadata: { clientId },
          },
        ],
        {
          observability: {
            context: {
              correlationId: 'seeded-correlation',
              causationId: 'triggering-message',
            },
          },
        },
      );
      return eventStore;
    })
      .when((eventStore) =>
        eventStore.readStream<ShoppingCartEvent>(observedShoppingCartId),
      )
      .then(({ result }) => {
        const { correlationId, causationId } = result.events[0]!.metadata;

        assertDeepEqual(
          {
            correlationId: 'seeded-correlation',
            causationId: 'triggering-message',
          },
          { correlationId, causationId },
        );
      });
  });

  void it('should record observability while reading', async () => {
    const observedShoppingCartId = `shopping_cart-${uuid()}`;

    await given(async (observability) => {
      const eventStore = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        observability,
      });
      await eventStore.appendToStream<ShoppingCartEvent>(
        observedShoppingCartId,
        [
          {
            type: 'ProductItemAdded',
            data: { productItem },
            metadata: { clientId },
          },
        ],
      );
      return eventStore;
    })
      .when((eventStore) =>
        eventStore.readStream<ShoppingCartEvent>(observedShoppingCartId),
      )
      .then(({ spans }) => {
        spans.hasSingleSpanNamed('emmett.stream.read').hasAttributes({
          [EmmettAttributes.stream.operation]: 'read',
          [EmmettAttributes.stream.name]: observedShoppingCartId,
          [EmmettAttributes.stream.read.message.count]: 1,
          [EmmettAttributes.stream.read.message.types]: ['ProductItemAdded'],
        });
      });
  });

  void it('should record observability while handling inline projections', async () => {
    const projectionName = `postgres_observability_projection_${uuid().replaceAll(
      '-',
      '_',
    )}`;
    const observedShoppingCartId = `shopping_cart-${uuid()}`;

    await given((observability) =>
      getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        observability,
        projections: projections.inline([
          postgreSQLProjection<ShoppingCartEvent>({
            name: projectionName,
            canHandle: ['ProductItemAdded'],
            handle: () => undefined,
          }),
        ]),
      }),
    )
      .when((eventStore) =>
        eventStore.appendToStream<ShoppingCartEvent>(observedShoppingCartId, [
          {
            type: 'ProductItemAdded',
            data: { productItem },
            metadata: { clientId },
          },
        ]),
      )
      .then(({ spans }) => {
        const appendSpan = spans
          .hasSingleSpanNamed('emmett.stream.append')
          .hasAttributes({
            [EmmettAttributes.scope.main]: true,
            [EmmettAttributes.stream.operation]: 'append',
            [EmmettAttributes.stream.name]: observedShoppingCartId,
            [EmmettAttributes.stream.append.message.count]: 1,
            [EmmettAttributes.stream.version.after]: 1,
          });

        appendSpan
          .hasChildNamed(`emmett.projection.handle ${projectionName}`)
          .hasAttributes({
            [EmmettAttributes.scope.main]: undefined,
            [EmmettAttributes.stream.name]: observedShoppingCartId,
          });
      });
  });

  void it('should record observability while aggregating stream', async () => {
    const observedShoppingCartId = `shopping_cart-${uuid()}`;

    await given(async (observability) => {
      const eventStore = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        observability,
      });
      await eventStore.appendToStream<ShoppingCartEvent>(
        observedShoppingCartId,
        [
          {
            type: 'ProductItemAdded',
            data: { productItem },
            metadata: { clientId },
          },
        ],
      );
      return eventStore;
    })
      .when((eventStore) =>
        eventStore.aggregateStream<
          { productItemsCount: number },
          ShoppingCartEvent
        >(observedShoppingCartId, {
          initialState: () => ({ productItemsCount: 0 }),
          evolve: (state: { productItemsCount: number }) => ({
            productItemsCount: state.productItemsCount + 1,
          }),
        }),
      )
      .then(({ spans }) => {
        const aggregateSpan = spans
          .hasSingleSpanNamed('emmett.stream.aggregate')
          .hasAttributes({
            [EmmettAttributes.scope.main]: true,
            [EmmettAttributes.stream.operation]: 'aggregate',
            [EmmettAttributes.stream.name]: observedShoppingCartId,
            [EmmettAttributes.stream.version.after]: 1,
          });

        aggregateSpan.hasChildNamed('emmett.stream.read').hasAttributes({
          [EmmettAttributes.scope.main]: undefined,
          [EmmettAttributes.stream.operation]: 'read',
          [EmmettAttributes.stream.name]: observedShoppingCartId,
          [EmmettAttributes.stream.read.message.count]: 1,
          [EmmettAttributes.stream.read.message.types]: ['ProductItemAdded'],
        });
      });
  });

  void describe('create spans', () => {
    type ProductAdded = Event<'ProductItemAdded', { productId: string }>;
    type ProductRemoved = Event<'ProductItemRemoved', { productId: string }>;
    const A = EmmettAttributes;
    const M = MessagingAttributes;

    const givenCreateSpans = ObservabilitySpec.for({
      naming: {
        ...EmmettTelemetryNaming,
        externalNames: ['shop.message.kind'],
      },
    });

    afterEach(() => setupEmmettObservability(undefined));

    const storeWith = (observability: EmmettObservabilityConfig) =>
      getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString,
        observability,
      });

    const appendTwo = (store: PostgresEventStore, streamName: string) =>
      store.appendToStream<ProductAdded | ProductRemoved>(streamName, [
        { type: 'ProductItemAdded', data: { productId: 'p-1' } },
        { type: 'ProductItemRemoved', data: { productId: 'p-1' } },
      ]);

    const traceContextsOf = (events: ReadEvent<Event>[]) =>
      events.map(({ metadata: { traceId, spanId } }) => ({ traceId, spanId }));

    void it('records a PRODUCER create span for each appended message, as a child of the append span and, by default, with no payload', async () => {
      const streamName = `shopping_cart-${uuid()}`;
      const [first, second] = [uuid(), uuid()];

      await givenCreateSpans((observability) =>
        storeWith({
          ...observability,
          contextGenerator: testObservabilityContextGenerator({
            traceIds: 'unused-trace',
            spanIds: 'unused-span',
            messageIds: [first, second],
          }),
        }),
      )
        .when((store) =>
          store.appendToStream<ProductAdded | ProductRemoved>(
            streamName,
            [
              { type: 'ProductItemAdded', data: { productId: 'p-1' } },
              { type: 'ProductItemRemoved', data: { productId: 'p-1' } },
            ],
            {
              observability: {
                context: { correlationId: 'corr-1', causationId: 'cmd-1' },
              },
            },
          ),
        )
        .then(({ spans }) => {
          for (const [type, messageId] of [
            ['ProductItemAdded', first],
            ['ProductItemRemoved', second],
          ] as const)
            spans
              .hasSingleSpanNamed(`emmett.stream.message.append ${type}`)
              .hasParentSpanNamed('emmett.stream.append')
              .hasKind('producer')
              .hasAttributes({
                [A.message.id]: messageId,
                [A.message.type]: type,
                [A.stream.name]: streamName,
                [A.message.correlationId]: 'corr-1',
                [A.message.causationId]: 'cmd-1',
                [M.system.name]: 'emmett',
                [M.operation.name]: 'append',
                [M.operation.type]: 'create',
                [M.message.id]: messageId,
                [M.destination.name]: 'emt_messages',
                [M.destination.partition.id]: 'emt:default',
              })
              .hasNoAttributeStartingWith('emmett.message.data.');
        });
    });

    void it('stores the trace and span id of its own create span in each message', async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await givenCreateSpans((observability) => storeWith(observability))
        .when(async (store, { tracer }) => {
          await appendTwo(store, streamName);
          const { events } = await store.readStream(streamName);
          return { events, spans: tracer.spans };
        })
        .then(({ result: { events, spans } }) => {
          const createSpanOf = (type: string) =>
            spans.find(
              (span) => span.name === `emmett.stream.message.append ${type}`,
            )!.ownContext;
          assertDeepEqual(
            [
              createSpanOf('ProductItemAdded'),
              createSpanOf('ProductItemRemoved'),
            ],
            traceContextsOf(events),
          );
        });
    });

    void it('keeps the trace context a message already holds and records no create span for it', async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await givenCreateSpans((observability) => storeWith(observability))
        .when(async (store) => {
          await store.appendToStream<
            Event<
              'ProductItemAdded',
              { productId: string },
              { traceId: string; spanId: string }
            >
          >(streamName, [
            {
              type: 'ProductItemAdded',
              data: { productId: 'p-1' },
              metadata: { traceId: 'user-trace', spanId: 'user-span' },
            },
          ]);
          return store.readStream(streamName);
        })
        .then(({ spans, result: { events } }) => {
          spans
            .haveSpansNamed('emmett.stream.message.append ProductItemAdded')
            .hasCount(0);
          assertDeepEqual(
            [{ traceId: 'user-trace', spanId: 'user-span' }],
            traceContextsOf(events),
          );
        });
    });

    void it("records no create spans and stores the append span's ids when Emmett's configuration turns them off", async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await givenCreateSpans((observability) => {
        setupEmmettObservability({ spanPerAppendedMessage: false });
        return storeWith(observability);
      })
        .when(async (store, { tracer }) => {
          await appendTwo(store, streamName);
          const { events } = await store.readStream(streamName);
          return { events, spans: tracer.spans };
        })
        .then(({ spans, result }) => {
          spans.containSpanNamed('emmett.stream.append');
          for (const type of ['ProductItemAdded', 'ProductItemRemoved'])
            spans
              .haveSpansNamed(`emmett.stream.message.append ${type}`)
              .hasCount(0);
          const append = result.spans.find(
            (span) => span.name === 'emmett.stream.append',
          )!.ownContext;
          assertDeepEqual([append, append], traceContextsOf(result.events));
        });
    });

    void it('records create spans when the store setup turns them on, whatever the instrumentation says', async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await givenCreateSpans((observability) => {
        setupEmmettObservability({ spanPerAppendedMessage: false });
        return storeWith({ ...observability, spanPerAppendedMessage: true });
      })
        .when((store) => appendTwo(store, streamName))
        .then(({ spans }) => {
          for (const type of ['ProductItemAdded', 'ProductItemRemoved'])
            spans
              .haveSpansNamed(`emmett.stream.message.append ${type}`)
              .hasCount(1);
        });
    });

    void it('records no create spans when the store setup turns them off, whatever the instrumentation says', async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await givenCreateSpans((observability) => {
        setupEmmettObservability({ spanPerAppendedMessage: true });
        return storeWith({ ...observability, spanPerAppendedMessage: false });
      })
        .when((store) => appendTwo(store, streamName))
        .then(({ spans }) => {
          for (const type of ['ProductItemAdded', 'ProductItemRemoved'])
            spans
              .haveSpansNamed(`emmett.stream.message.append ${type}`)
              .hasCount(0);
        });
    });

    void it('marks only the append span failed on a version conflict, leaving the create spans unset', async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await givenCreateSpans((observability) => storeWith(observability))
        .when((store) =>
          store
            .appendToStream<ProductAdded>(
              streamName,
              [{ type: 'ProductItemAdded', data: { productId: 'p-1' } }],
              { expectedStreamVersion: 5n },
            )
            .catch(() => undefined),
        )
        .then(({ spans }) => {
          spans
            .hasSingleSpanNamed('emmett.stream.append')
            .hasStatus('error')
            .hasAttribute('error.type', 'ExpectedVersionConflictError');
          spans
            .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
            .hasStatus('unset');
        });
    });

    void it('marks the append span failed on a version conflict with create spans off', async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await givenCreateSpans((observability) =>
        storeWith({ ...observability, spanPerAppendedMessage: false }),
      )
        .when((store) =>
          store
            .appendToStream<ProductAdded>(
              streamName,
              [{ type: 'ProductItemAdded', data: { productId: 'p-1' } }],
              { expectedStreamVersion: 5n },
            )
            .catch(() => undefined),
        )
        .then(({ spans }) =>
          spans
            .hasSingleSpanNamed('emmett.stream.append')
            .hasStatus('error')
            .hasAttribute('error.type', 'ExpectedVersionConflictError'),
        );
    });

    void it("puts the message fields and the messageAttributes output on its create span from the store's setup, with the instrumentation's off", async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await givenCreateSpans((observability) => {
        setupEmmettObservability({ includeMessagePayloads: false });
        return storeWith({
          ...observability,
          includeMessagePayloads: true,
          messageAttributes: (message) => ({
            'shop.message.kind': message.type,
          }),
        });
      })
        .when((store) =>
          store.appendToStream<ProductAdded>(streamName, [
            { type: 'ProductItemAdded', data: { productId: 'p-1' } },
          ]),
        )
        .then(({ spans }) => {
          spans
            .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
            .hasAttributes({
              'emmett.message.data.productId': 'p-1',
              'shop.message.kind': 'ProductItemAdded',
            });
        });
    });

    void it('records the schema-prefixed table and the default partition on the create spans of a store with a schema', async () => {
      const databaseSchemaName = `orders_${uuid().replaceAll('-', '_')}`;
      const streamName = `shopping_cart-${uuid()}`;

      await givenCreateSpans((observability) =>
        getPostgreSQLEventStore({
          driver: pgEventStoreDriver,
          connectionString,
          schema: { databaseSchemaName },
          observability,
        }),
      )
        .when((store) =>
          store.appendToStream<ProductAdded>(streamName, [
            { type: 'ProductItemAdded', data: { productId: 'p-1' } },
          ]),
        )
        .then(({ spans }) =>
          spans
            .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
            .hasAttributes({
              [M.destination.name]: `${databaseSchemaName}.emt_messages`,
              [M.destination.partition.id]: 'emt:default',
            }),
        );
    });

    void it('records the stored form of a downcast message on its create span, running downcast once', async () => {
      const streamName = `shopping_cart-${uuid()}`;
      const downcastMessageId = uuid();
      const downcastTimestamp = new Date('2026-12-01T08:00:00Z');
      let calls = 0;

      await givenCreateSpans((observability) =>
        getPostgreSQLEventStore({
          driver: pgEventStoreDriver,
          connectionString,
          clock: { now: () => new Date('2026-12-09T10:00:00Z').getTime() },
          observability: { ...observability, includeMessagePayloads: true },
        }),
      )
        .when(async (store) => {
          await store.appendToStream<ProductAdded>(
            streamName,
            [{ type: 'ProductItemAdded', data: { productId: 'p-1' } }],
            {
              schema: {
                versioning: {
                  downcast: (event: ProductAdded) => {
                    calls += 1;
                    event.data.productId = `stored-${event.data.productId}`;
                    return {
                      ...event,
                      metadata: {
                        messageId: downcastMessageId,
                        timestamp: downcastTimestamp,
                      },
                    };
                  },
                },
              },
            },
          );
          return store.readStream<ProductAdded>(streamName);
        })
        .then(({ spans, result: { events } }) => {
          assertEqual(1, calls);
          assertDeepEqual(
            [
              {
                productId: 'stored-p-1',
                messageId: downcastMessageId,
                timestamp: downcastTimestamp,
              },
            ],
            events.map((event) => ({
              productId: event.data.productId,
              messageId: event.metadata.messageId,
              timestamp: event.metadata.timestamp,
            })),
          );
          spans
            .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
            .hasAttributes({
              [A.message.id]: downcastMessageId,
              [M.message.id]: downcastMessageId,
              'emmett.message.data.productId': 'stored-p-1',
            });
        });
    });
  });

  void describe('timestamp', () => {
    const appendedAt = new Date('2026-12-09T10:00:00Z');

    const storeAt = (time: Date) =>
      getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString,
        clock: { now: () => time.getTime() },
      });

    const storedRows = async (streamName: string) => {
      const pool = dumbo({ connectionString, driver: pgDumboDriver });
      onTestFinished(() => pool.close());

      return (
        await pool.execute.query<{
          created: Date;
          message_metadata: Record<string, unknown>;
        }>(
          SQL`SELECT created, message_metadata FROM emt_messages WHERE stream_id = ${streamName} ORDER BY stream_position`,
        )
      ).rows.map(({ created, message_metadata }) => ({
        created: new Date(created),
        hasMetadataTimestamp: 'timestamp' in message_metadata,
      }));
    };

    void it('stores the store clock time as the created time and reads it back as the timestamp', async () => {
      await using store = storeAt(appendedAt);
      const streamName = `shopping_cart-${uuid()}`;

      await store.appendToStream(streamName, [
        { type: 'ProductItemAdded', data: { productItem } },
      ]);

      const { events } = await store.readStream(streamName);

      assertDeepEqual(
        [{ created: appendedAt, hasMetadataTimestamp: false }],
        await storedRows(streamName),
      );
      assertDeepEqual(
        [appendedAt],
        events.map((event) => event.metadata.timestamp),
      );
    });

    void it('stores the timestamp passed in the message metadata as the created time', async () => {
      const passedIn = new Date('2026-12-01T08:00:00Z');
      await using store = storeAt(appendedAt);
      const streamName = `shopping_cart-${uuid()}`;

      await store.appendToStream(streamName, [
        {
          type: 'ProductItemAdded',
          data: { productItem },
          metadata: { timestamp: passedIn },
        },
      ]);

      const { events } = await store.readStream(streamName);

      assertDeepEqual(
        [{ created: passedIn, hasMetadataTimestamp: false }],
        await storedRows(streamName),
      );
      assertDeepEqual(
        [passedIn],
        events.map((event) => event.metadata.timestamp),
      );
    });

    void it('stores an ISO 8601 string timestamp passed in the message metadata as the created time', async () => {
      const passedIn = new Date('2026-12-01T08:00:00Z');
      await using store = storeAt(appendedAt);
      const streamName = `shopping_cart-${uuid()}`;

      await store.appendToStream(streamName, [
        {
          type: 'ProductItemAdded',
          data: { productItem },
          metadata: { timestamp: '2026-12-01T08:00:00.000Z' },
        },
      ]);

      const { events } = await store.readStream(streamName);

      assertDeepEqual(
        [{ created: passedIn, hasMetadataTimestamp: false }],
        await storedRows(streamName),
      );
      assertDeepEqual(
        [passedIn],
        events.map((event) => event.metadata.timestamp),
      );
    });

    void it('stores the store clock time when the timestamp passed in the message metadata is not a date', async () => {
      await using store = storeAt(appendedAt);
      const streamName = `shopping_cart-${uuid()}`;

      await store.appendToStream(streamName, [
        {
          type: 'ProductItemAdded',
          data: { productItem },
          metadata: { timestamp: 'not a date' },
        },
      ]);

      const { events } = await store.readStream(streamName);

      assertDeepEqual(
        [{ created: appendedAt, hasMetadataTimestamp: false }],
        await storedRows(streamName),
      );
      assertDeepEqual(
        [appendedAt],
        events.map((event) => event.metadata.timestamp),
      );
    });
  });

  void describe('upcasting', () => {
    type ShoppingCartOpenedFromDB = Event<
      'ShoppingCartOpened',
      { openedAt: string; loyaltyPoints: string },
      ShoppingCartEventMetadata
    >;

    type ShoppingCartOpened = Event<
      'ShoppingCartOpened',
      { openedAt: Date; loyaltyPoints: bigint },
      ShoppingCartEventMetadata
    >;

    type ShoppingCartConfirmedFromDB = Event<
      'ShoppingCartConfirmed',
      { confirmedAt: string; totalCents: string },
      ShoppingCartEventMetadata
    >;

    type ShoppingCartConfirmedWithDateAndBigInt = Event<
      'ShoppingCartConfirmed',
      { confirmedAt: Date; totalCents: bigint },
      ShoppingCartEventMetadata
    >;

    type ShoppingCartEventFromDB =
      | ProductItemAdded
      | DiscountApplied
      | ShoppingCartOpenedFromDB
      | ShoppingCartConfirmedFromDB;

    type ShoppingCartEventWithDatesAndBigInt =
      | ProductItemAdded
      | DiscountApplied
      | ShoppingCartOpened
      | ShoppingCartConfirmedWithDateAndBigInt;

    type ShoppingCartState = {
      productItems: PricedProductItem[];
      totalAmount: number;
      openedAt: Date | null;
      confirmedAt: Date | null;
      loyaltyPoints: bigint;
      totalCents: bigint;
    };

    const upcast = (event: Event): ShoppingCartEventWithDatesAndBigInt => {
      switch (event.type) {
        case 'ShoppingCartOpened': {
          const e = event as ShoppingCartOpenedFromDB;
          return {
            ...e,
            data: {
              openedAt: new Date(e.data.openedAt),
              loyaltyPoints: BigInt(e.data.loyaltyPoints),
            },
          };
        }
        case 'ShoppingCartConfirmed': {
          const e = event as ShoppingCartConfirmedFromDB;
          return {
            ...e,
            data: {
              confirmedAt: new Date(e.data.confirmedAt),
              totalCents: BigInt(e.data.totalCents),
            },
          };
        }
        default:
          return event as ShoppingCartEventWithDatesAndBigInt;
      }
    };

    const evolveState = (
      state: ShoppingCartState,
      { type, data }: ShoppingCartEventWithDatesAndBigInt,
    ): ShoppingCartState => {
      switch (type) {
        case 'ShoppingCartOpened':
          return {
            ...state,
            openedAt: data.openedAt,
            loyaltyPoints: data.loyaltyPoints,
          };
        case 'ProductItemAdded':
          return {
            ...state,
            productItems: [...state.productItems, data.productItem],
            totalAmount:
              state.totalAmount +
              data.productItem.price * data.productItem.quantity,
          };
        case 'DiscountApplied':
          return {
            ...state,
            totalAmount: (state.totalAmount * (100 - data.percent)) / 100,
          };
        case 'ShoppingCartConfirmed':
          return {
            ...state,
            confirmedAt: data.confirmedAt,
            totalCents: data.totalCents,
          };
      }
    };

    const initialState = (): ShoppingCartState => ({
      productItems: [],
      totalAmount: 0,
      openedAt: null,
      confirmedAt: null,
      loyaltyPoints: 0n,
      totalCents: 0n,
    });

    void it('should upcast ISO string to Date and string to BigInt when aggregating', async () => {
      const openedAtString = '2024-01-15T10:30:00.000Z';
      const confirmedAtString = '2024-01-15T11:45:00.000Z';
      const loyaltyPointsString = '9007199254740993';
      const totalCentsString = '123456789012345678';

      await eventStore.appendToStream<ShoppingCartEventFromDB>(shoppingCartId, [
        {
          type: 'ShoppingCartOpened',
          data: {
            openedAt: openedAtString,
            loyaltyPoints: loyaltyPointsString,
          },
          metadata: { clientId },
        },
        {
          type: 'ProductItemAdded',
          data: { productItem },
          metadata: { clientId },
        },
        {
          type: 'ShoppingCartConfirmed',
          data: {
            confirmedAt: confirmedAtString,
            totalCents: totalCentsString,
          },
          metadata: { clientId },
        },
      ]);

      const { state, currentStreamVersion } = await eventStore.aggregateStream<
        ShoppingCartState,
        ShoppingCartEventWithDatesAndBigInt
      >(shoppingCartId, {
        evolve: evolveState,
        initialState,
        read: { schema: { versioning: { upcast } } },
      });

      assertEqual(3n, currentStreamVersion);
      assertDeepEqual(new Date(openedAtString), state.openedAt);
      assertDeepEqual(new Date(confirmedAtString), state.confirmedAt);
      assertEqual(BigInt(loyaltyPointsString), state.loyaltyPoints);
      assertEqual(BigInt(totalCentsString), state.totalCents);
      assertEqual(productItem.price * productItem.quantity, state.totalAmount);
    });
  });

  void describe.each(pgBouncerConnectionModes)('behind %s', (mode) => {
    let pooledDatabase: PostgreSQLTestDatabase;
    let pooledStore: PostgresEventStore;
    const inlineTable = `pooler_inline_${mode.replace(':', '_')}`;

    beforeAll(async () => {
      pooledDatabase = await sharedPostgreSQLDatabase(mode);
      pooledStore = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: pooledDatabase.connectionString,
        schema: { autoMigration: 'CreateOrUpdate' },
        projections: projections.inline([
          postgreSQLRawSQLProjection<ProductItemAdded>({
            name: inlineTable,
            canHandle: ['ProductItemAdded'],
            init: () =>
              SQL`CREATE TABLE IF NOT EXISTS ${SQL.identifier(inlineTable)} (product_id TEXT PRIMARY KEY)`,
            evolve: (event) =>
              SQL`INSERT INTO ${SQL.identifier(inlineTable)} (product_id) VALUES (${event.data.productItem.productId}) ON CONFLICT (product_id) DO NOTHING`,
          }),
        ]),
      });
      await pooledStore.schema.migrate();
    });

    afterAll(async () => {
      await pooledStore?.close();
      await pooledDatabase?.close();
    });

    void it('accepts one of 8 concurrent appends that expect a new stream, rejects the other 7 with a version conflict, and projects only the accepted one', async () => {
      // Given
      const streamId = `shopping_cart-race-${uuid()}`;
      const racePrefix = `race-${uuid()}`;
      const pool = dumbo({
        driver: pgDumboDriver,
        connectionString: pooledDatabase.connectionString,
      });
      onTestFinished(() => pool.close());

      // When
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, (_, index) =>
          pooledStore.appendToStream<ShoppingCartEvent>(
            streamId,
            [
              {
                type: 'ProductItemAdded',
                data: {
                  productItem: {
                    productId: `${racePrefix}-${index}`,
                    quantity: 1,
                    price: 10,
                  },
                },
                metadata: { clientId },
              },
            ],
            { expectedStreamVersion: 'STREAM_DOES_NOT_EXIST' },
          ),
        ),
      );

      // Then
      const winners = results.filter((r) => r.status === 'fulfilled');
      const conflicts = results.filter(
        (r) =>
          r.status === 'rejected' &&
          r.reason instanceof ExpectedVersionConflictError,
      );
      const projectedRows = await pool.execute.query<{ product_id: string }>(
        SQL`SELECT product_id FROM ${SQL.identifier(inlineTable)} WHERE product_id LIKE ${`${racePrefix}-%`}`,
      );

      assertEqual(1, winners.length);
      assertEqual(7, conflicts.length);
      assertEqual(1, projectedRows.rows.length);
    });

    void it('rolls back a failed nested savepoint without aborting the outer withSession transaction', async () => {
      // Given
      const streamId = `shopping_cart-savepoint-${uuid()}`;
      await using savepointStore = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: pooledDatabase.connectionString,
        connectionOptions: {
          transactionOptions: {
            allowNestedTransactions: true,
            useSavepoints: true,
          },
        },
        schema: { autoMigration: 'None' },
      });

      // When
      await savepointStore.withSession(
        async ({ eventStore: sessionStore }) => {
          await sessionStore.appendToStream<ShoppingCartEvent>(streamId, [
            {
              type: 'ProductItemAdded',
              data: { productItem: { ...productItem, productId: 'sp-1' } },
              metadata: { clientId },
            },
          ]);

          await assertRejects(
            sessionStore.appendToStream<ShoppingCartEvent>(
              streamId,
              [
                {
                  type: 'ProductItemAdded',
                  data: {
                    productItem: { ...productItem, productId: 'sp-conflict' },
                  },
                  metadata: { clientId },
                },
              ],
              { expectedStreamVersion: 'STREAM_DOES_NOT_EXIST' },
            ),
            (error: Error) => error instanceof ExpectedVersionConflictError,
          );

          await sessionStore.appendToStream<ShoppingCartEvent>(streamId, [
            {
              type: 'ProductItemAdded',
              data: { productItem: { ...productItem, productId: 'sp-2' } },
              metadata: { clientId },
            },
          ]);
        },
        { transaction: true },
      );

      // Then
      const stream =
        await savepointStore.readStream<ProductItemAdded>(streamId);
      assertDeepEqual(
        ['sp-1', 'sp-2'],
        stream.events.map((event) => event.data.productItem.productId),
      );
    });

    void it('rolls back the outer withSession transaction when its callback throws', async () => {
      // Given
      const streamId = `shopping_cart-abort-${uuid()}`;

      // When & Then
      await assertRejects(
        pooledStore.withSession(
          async ({ eventStore: sessionStore }) => {
            await sessionStore.appendToStream<ShoppingCartEvent>(streamId, [
              {
                type: 'ProductItemAdded',
                data: { productItem },
                metadata: { clientId },
              },
            ]);
            throw new Error('abort outer transaction');
          },
          { transaction: true },
        ),
        (error: Error) => error.message === 'abort outer transaction',
      );

      const stream = await pooledStore.readStream<ShoppingCartEvent>(streamId);
      assertFalse(stream.streamExists);
    });
  });
});

type ShoppingCartShortInfo = {
  productItemsCount: number;
  totalAmount: number;
};

const shoppingCartShortInfoCollectionName = 'shoppingCartShortInfo';

const evolve = (
  document: ShoppingCartShortInfo | null,
  { type, data: event }: ProductItemAdded | DiscountApplied,
): ShoppingCartShortInfo => {
  document = document ?? { productItemsCount: 0, totalAmount: 0 };

  switch (type) {
    case 'ProductItemAdded':
      return {
        totalAmount:
          document.totalAmount +
          event.productItem.price * event.productItem.quantity,
        productItemsCount:
          document.productItemsCount + event.productItem.quantity,
      };
    case 'DiscountApplied':
      return {
        ...document,
        totalAmount: (document.totalAmount * (100 - event.percent)) / 100,
      };
    default:
      return document;
  }
};

type PricedProductItem = {
  productId: string;
  quantity: number;
  price: number;
};

type ShoppingCartEventMetadata = { clientId: string };

type ProductItemAdded = Event<
  'ProductItemAdded',
  { productItem: PricedProductItem },
  ShoppingCartEventMetadata
>;
type DiscountApplied = Event<
  'DiscountApplied',
  { percent: number; couponId: string },
  ShoppingCartEventMetadata
>;
type ShoppingCartConfirmed = Event<
  'ShoppingCartConfirmed',
  { confirmedAt: Date },
  ShoppingCartEventMetadata
>;

type ShoppingCartEvent =
  ProductItemAdded | DiscountApplied | ShoppingCartConfirmed;

const shoppingCartShortInfoProjection = pongoSingleStreamProjection({
  collectionName: shoppingCartShortInfoCollectionName,
  evolve,
  canHandle: ['ProductItemAdded', 'DiscountApplied'],
});

let handledEventsInCustomProjection: ReadEvent<ShoppingCartEvent>[] = [];

const customProjection = postgreSQLProjection<ShoppingCartEvent>({
  name: 'customProjection',
  canHandle: ['ProductItemAdded', 'DiscountApplied'],
  handle: (events) => {
    handledEventsInCustomProjection.push(...events);
  },
});
