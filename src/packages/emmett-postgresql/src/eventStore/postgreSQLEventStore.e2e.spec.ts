import {
  MessagingAttributes,
  ObservabilitySpec,
  testObservabilityContextGenerator,
  type MessageIdGenerationContext,
} from '@event-driven-io/almanac';
import { dumbo } from '@event-driven-io/dumbo';
import { pgDumboDriver } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertEqual,
  assertIsNotNull,
  assertMatches,
  assertThatArray,
  assertThrowsAsync,
  assertTrue,
  EmmettAttributes,
  EmmettError,
  MessagingSystemName,
  projections,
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
} from 'vitest';
import { pgEventStoreDriver } from '../pg';
import {
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../testing/postgreSQLTestDatabase';
import {
  getPostgreSQLEventStore,
  type PostgresEventStore,
} from './postgreSQLEventStore';
import { postgreSQLProjection } from './projections';
import { pongoSingleStreamProjection } from './projections/pongo/pongoProjections';

void describe('PostgreSQLEventStore', () => {
  it('generates each appended id from its stream and original message', async () => {
    type AmountRecorded = Event<
      'AmountRecorded',
      { amount: number },
      { tenant: string },
      2
    >;
    type StoredAmountRecorded = Event<
      'AmountRecorded',
      { amount: string },
      { tenant: string }
    >;
    const streamName = `account-${uuid()}`;
    const firstEvent: AmountRecorded = {
      type: 'AmountRecorded',
      data: { amount: 10 },
      metadata: { tenant: 'tenant-1' },
      schemaVersion: 2,
    };
    const secondEvent: AmountRecorded = {
      type: 'AmountRecorded',
      data: { amount: 20 },
      metadata: { tenant: 'tenant-2' },
      schemaVersion: 2,
    };
    const receivedContexts: (MessageIdGenerationContext | undefined)[] = [];
    const observability = {
      contextGenerator: {
        ...testObservabilityContextGenerator({
          traceIds: 'trace',
          spanIds: 'span',
        }),
        generateMessageId: (context?: MessageIdGenerationContext) => {
          receivedContexts.push(context);
          return `${context?.streamName}-${String(context?.message.metadata?.tenant)}`;
        },
      },
    };
    const store = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString,
      observability,
    });

    try {
      await store.appendToStream<AmountRecorded, StoredAmountRecorded>(
        streamName,
        [firstEvent, secondEvent],
        {
          schema: {
            versioning: {
              downcast: (message) => ({
                ...message,
                data: { amount: String(message.data.amount) },
                metadata: { ...message.metadata, tenant: 'stored-tenant' },
                schemaVersion: 1,
              }),
            },
          },
        },
      );

      const { events } = await store.readStream(streamName);
      assertDeepEqual(
        events.map((event) => event.metadata.messageId),
        [`${streamName}-tenant-1`, `${streamName}-tenant-2`],
      );
      assertDeepEqual(receivedContexts, [
        { streamName, message: firstEvent },
        { streamName, message: secondEvent },
      ]);
    } finally {
      await store.close();
    }
  });

  const M = MessagingAttributes;
  const given = ObservabilitySpec.for();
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
  });

  afterEach(async () => {
    try {
      await eventStore?.close();
    } catch (error) {
      console.log(error);
    }
  });

  afterAll(async () => {
    try {
      await pongo?.close();
      await database?.close();
    } catch (error) {
      console.log(error);
    }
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
    let store: PostgresEventStore | undefined;

    try {
      store = getPostgreSQLEventStore({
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
    } finally {
      await store?.close();
      await sharedPool.end();
    }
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
    try {
      await pool.withTransaction(async ({ connection }) => {
        const transactionalEventStore = getPostgreSQLEventStore({
          driver: pgEventStoreDriver,
          connectionOptions: { connection },
        });

        await transactionalEventStore.appendToStream(courseId, [enrolled]);
        await transactionalEventStore.appendToStream(studentId, [enrolled]);
      });
    } finally {
      await pool.close();
    }

    // Then
    const courseStream =
      await eventStore.readStream<ShoppingCartEvent>(courseId);
    const studentStream =
      await eventStore.readStream<ShoppingCartEvent>(studentId);

    assertMatches(courseStream.events, [enrolled]);
    assertMatches(studentStream.events, [enrolled]);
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
    try {
      await assertThrowsAsync(
        () =>
          pool.withTransaction(async ({ connection }) => {
            const transactionalEventStore = getPostgreSQLEventStore({
              driver: pgEventStoreDriver,
              connectionOptions: { connection },
            });

            await transactionalEventStore.appendToStream(courseId, [enrolled]);
            await transactionalEventStore.appendToStream(studentId, [enrolled]);

            throw new EmmettError('You shall not pass!');
          }),
        (error) => error.message === 'You shall not pass!',
      );
    } finally {
      await pool.close();
    }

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
    try {
      await pool.withTransaction((transaction) =>
        eventStore.withSession(
          ({ eventStore: session }) =>
            session.appendToStream(courseId, [enrolled]),
          { transaction },
        ),
      );
    } finally {
      await pool.close();
    }

    // Then
    const courseStream =
      await eventStore.readStream<ShoppingCartEvent>(courseId);

    assertMatches(courseStream.events, [enrolled]);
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
    try {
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
    } finally {
      await pool.close();
    }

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

    assertMatches(courseStream.events, [enrolled]);
    assertMatches(studentStream.events, [enrolled]);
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
      { ...document, _id: shoppingCartId },
      {
        _id: shoppingCartId,
        productItemsCount: 20,
        totalAmount: 54,
        _version: 3n,
      },
    );

    assertEqual(3, handledEventsInCustomProjection.length);
  });

  void it('should allow events to be processed in the onBeforeCommit hook', async () => {
    const savedEvents: ReadEvent[] = [];
    const hookedStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString,
      schema: { autoMigration: 'None' },
      hooks: {
        onBeforeCommit: (messages): void => {
          savedEvents.push(...messages);
        },
      },
    });

    try {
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

      assertEqual(savedEvents.length, 1);
      assertEqual(savedEvents[0]!.type, 'ProductItemAdded');
    } finally {
      await hookedStore.close();
    }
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
    const hookedStore = getPostgreSQLEventStore({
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

    try {
      await hookedStore.appendToStream(streamName, [
        versioned,
        unversioned,
        versionedInMetadata,
      ]);
      const { events } = await hookedStore.readStream(streamName);

      assertDeepEqual(
        events.map((event) => event.schemaVersion),
        [2, 1, 2],
      );
      assertTrue(events.every((event) => !('schemaVersion' in event.metadata)));
      const beforeCommit = events.map(
        ({ metadata: { checkpoint: _checkpoint, ...metadata }, ...event }) => ({
          ...event,
          metadata,
        }),
      );
      assertDeepEqual(projected, beforeCommit);
      assertDeepEqual(hooked, beforeCommit);
    } finally {
      await hookedStore.close();
    }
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
        spans.hasSingleSpanNamed('eventStore.appendToStream').hasAttributes({
          [EmmettAttributes.eventStore.operation]: 'appendToStream',
          [EmmettAttributes.stream.name]: observedShoppingCartId,
          [EmmettAttributes.eventStore.append.batchSize]: 1,
          [EmmettAttributes.eventStore.append.status]: 'success',
          [EmmettAttributes.stream.versionAfter]: 1,
          [M.operation.type]: 'send',
          [M.batch.messageCount]: 1,
          [M.destination.name]: observedShoppingCartId,
          [M.system]: MessagingSystemName,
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
          { messageId, correlationId, causationId, traceId, spanId },
          {
            messageId: 'appended-message',
            correlationId: 'generated-correlation',
            // an unseeded causation roots itself on the correlation
            causationId: 'generated-correlation',
            traceId: 'append-trace',
            spanId: 'append-span',
          },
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
          { correlationId, causationId },
          {
            correlationId: 'seeded-correlation',
            causationId: 'triggering-message',
          },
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
        spans.hasSingleSpanNamed('eventStore.readStream').hasAttributes({
          [EmmettAttributes.eventStore.operation]: 'readStream',
          [EmmettAttributes.stream.name]: observedShoppingCartId,
          [EmmettAttributes.eventStore.read.status]: 'success',
          [EmmettAttributes.eventStore.read.eventCount]: 1,
          [EmmettAttributes.eventStore.read.eventTypes]: ['ProductItemAdded'],
          [M.operation.type]: 'receive',
          [M.destination.name]: observedShoppingCartId,
          [M.system]: MessagingSystemName,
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
          .hasSingleSpanNamed('eventStore.appendToStream')
          .hasAttributes({
            [EmmettAttributes.scope.main]: true,
            [EmmettAttributes.eventStore.operation]: 'appendToStream',
            [EmmettAttributes.stream.name]: observedShoppingCartId,
            [EmmettAttributes.eventStore.append.batchSize]: 1,
            [EmmettAttributes.eventStore.append.status]: 'success',
            [EmmettAttributes.stream.versionAfter]: 1,
            [M.operation.type]: 'send',
            [M.batch.messageCount]: 1,
            [M.destination.name]: observedShoppingCartId,
            [M.system]: MessagingSystemName,
          });

        appendSpan.hasChildNamed('eventStore.inlineProjection').hasAttributes({
          [EmmettAttributes.scope.main]: undefined,
          [EmmettAttributes.eventStore.operation]: 'inlineProjection',
          [EmmettAttributes.stream.name]: observedShoppingCartId,
          [M.operation.type]: 'process',
          [M.destination.name]: observedShoppingCartId,
          [M.system]: MessagingSystemName,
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
          .hasSingleSpanNamed('eventStore.aggregateStream')
          .hasAttributes({
            [EmmettAttributes.scope.main]: true,
            [EmmettAttributes.eventStore.operation]: 'aggregateStream',
            [EmmettAttributes.stream.name]: observedShoppingCartId,
            [M.operation.type]: 'process',
            [M.destination.name]: observedShoppingCartId,
            [M.system]: MessagingSystemName,
            [EmmettAttributes.eventStore.aggregate.status]: 'success',
            [EmmettAttributes.stream.versionAfter]: 1,
          });

        aggregateSpan.hasChildNamed('eventStore.readStream').hasAttributes({
          [EmmettAttributes.scope.main]: undefined,
          [EmmettAttributes.eventStore.operation]: 'readStream',
          [EmmettAttributes.stream.name]: observedShoppingCartId,
          [EmmettAttributes.eventStore.read.status]: 'success',
          [EmmettAttributes.eventStore.read.eventCount]: 1,
          [EmmettAttributes.eventStore.read.eventTypes]: ['ProductItemAdded'],
          [M.operation.type]: 'receive',
          [M.destination.name]: observedShoppingCartId,
          [M.system]: MessagingSystemName,
        });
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

      assertEqual(currentStreamVersion, 3n);
      assertDeepEqual(state.openedAt, new Date(openedAtString));
      assertDeepEqual(state.confirmedAt, new Date(confirmedAtString));
      assertEqual(state.loyaltyPoints, BigInt(loyaltyPointsString));
      assertEqual(state.totalCents, BigInt(totalCentsString));
      assertEqual(state.totalAmount, productItem.price * productItem.quantity);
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
