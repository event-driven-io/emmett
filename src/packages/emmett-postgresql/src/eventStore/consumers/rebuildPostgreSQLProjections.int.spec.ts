import {
  count,
  dumbo,
  single,
  SQL,
  SQLTableReference,
  type Dumbo,
} from '@event-driven-io/dumbo';
import { pgDumboDriver } from '@event-driven-io/dumbo/pg';
import {
  fastPolling,
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertTrue,
  asyncAwaiter,
  Clock,
  defaultTag,
  getProjectorId,
  projections,
  Scheduler,
  type ReadEvent,
} from '@event-driven-io/emmett';
import {
  pongoClient,
  type PongoClient,
  type PongoCollection,
  type PongoDb,
} from '@event-driven-io/pongo';
import { v4 as uuid } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import {
  isolatedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../../testing/postgreSQLTestDatabase';
import { tableExists } from '../../testing/schemaObjects';
import type {
  ProductItemAdded,
  ShoppingCartConfirmed,
} from '../../testing/shoppingCart.domain';
import {
  getPostgreSQLEventStore,
  type PostgresEventStore,
} from '../postgreSQLEventStore';
import {
  pongoSingleStreamProjection,
  postgreSQLProcessorLock,
  postgreSQLRawSQLProjection,
} from '../projections';
import { rebuildPostgreSQLProjections } from './rebuildPostgreSQLProjections';
import { pgEventStoreDriver } from '../../pg';

const withDeadline = { timeout: 30000 };

void describe('Rebuilding PostgreSQL Projections', () => {
  let database: PostgreSQLTestDatabase;
  let connectionString: string;
  let eventStore: PostgresEventStore;
  let pongo: PongoClient;
  let summaries: PongoCollection<ShoppingCartSummary>;
  let otherSummaries: PongoCollection<ShoppingCartSummary>;
  let summariesV2: PongoCollection<ShoppingCartSummary>;
  let otherSummariesV2: PongoCollection<ShoppingCartSummary>;
  const productItem = { price: 10, productId: uuid(), quantity: 10 };
  const confirmedAt = Clock.nowDate();
  let db: PongoDb;
  let pool: Dumbo;

  beforeAll(async () => {
    database = await isolatedPostgreSQLDatabase();
    connectionString = database.connectionString;

    eventStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: connectionString,
      projections: projections.inline([
        shoppingCartsSummaryProjection,
        otherShoppingCartsSummaryProjection,
      ]),
    });
    pongo = pongoClient({
      connectionString,
      driver: pgEventStoreDriver.pongoDriver,
      connectionOptions: {
        transactionOptions: {
          allowNestedTransactions: true,
        },
      },
    });
    db = pongo.db();
    summaries = db.collection(shoppingCartsSummaryCollectionName);
    otherSummaries = db.collection(otherShoppingCartsSummaryCollectionName);
    summariesV2 = db.collection(`${shoppingCartsSummaryCollectionName}_v2`);
    otherSummariesV2 = db.collection(
      `${otherShoppingCartsSummaryCollectionName}_v2`,
    );
    pool = dumbo({
      driver: pgDumboDriver,
      connectionString,
      transactionOptions: {
        allowNestedTransactions: true,
      },
    });
  });

  beforeEach(async () => {
    await eventStore.schema.dangerous.truncate({ truncateProjections: true });
  });

  afterAll(async () => {
    await eventStore?.close();
    await pongo?.close();
    await pool?.close();
    await database?.close();
  });

  void describe('rebuildPostgreSQLProjections', () => {
    void it(
      'reads events from the event-store schema and rebuilds Pongo projections in the projection schema',
      withDeadline,
      async () => {
        const eventSchemaName = schemaName('events');
        const projectionSchemaName = schemaName('read_models');
        const collectionName = schemaName('shopping_cart_summary');
        const shoppingCartId = `shoppingCart:${uuid()}`;
        const streamName = `shopping_cart-${shoppingCartId}`;
        await using schemaStore = getPostgreSQLEventStore({
          driver: pgEventStoreDriver,
          connectionString: connectionString,
          schema: {
            autoMigration: 'None',
            databaseSchemaName: eventSchemaName,
            projectionsDatabaseSchemaName: projectionSchemaName,
          },
        });

        await schemaStore.schema.migrate();
        await schemaStore.appendToStream(streamName, [
          { type: 'ProductItemAdded', data: { productItem } },
        ]);

        await using consumer = rebuildPostgreSQLProjections({
          pulling: fastPolling,
          connectionString,
          schema: {
            databaseSchemaName: eventSchemaName,
            projectionsDatabaseSchemaName: projectionSchemaName,
          },
          projection: pongoSingleStreamProjection<
            ShoppingCartSummary,
            ProductItemAdded
          >({
            collectionName,
            canHandle: ['ProductItemAdded'],
            evolve: (
              document: ShoppingCartSummary,
              event: ReadEvent<ProductItemAdded>,
            ): ShoppingCartSummary => ({
              ...document,
              productItemsCount:
                document.productItemsCount + event.data.productItem.quantity,
            }),
            initialState: () => ({
              status: 'pending',
              productItemsCount: 0,
            }),
          }),
        });

        await consumer.start();

        assertEqual(
          1,
          await count(
            pool.execute.query<{ count: number }>(
              SQL`SELECT COUNT(*)::integer AS count FROM ${SQLTableReference.from({ databaseSchemaName: projectionSchemaName, tableName: collectionName })}`,
            ),
          ),
        );
        assertFalse(
          await tableExists(pool.execute, collectionName, eventSchemaName),
        );
        assertFalse(await tableExists(pool.execute, collectionName));
      },
    );

    void it('rebuilds single inline projections', withDeadline, async () => {
      // Given
      const shoppingCartId = `shoppingCart:${uuid()}`;
      const otherShoppingCartId = `shoppingCart:${uuid()}`;
      const streamName = `shopping_cart-${shoppingCartId}`;
      const otherStreamName = `shopping_cart-${otherShoppingCartId}`;
      const events: ShoppingCartSummaryEvent[] = [
        { type: 'ProductItemAdded', data: { productItem } },
        { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
      ];

      await eventStore.appendToStream(streamName, events);
      await eventStore.appendToStream(otherStreamName, events);

      let summary = await summaries.findOne({ _id: streamName });
      let otherSummary = await summaries.findOne({ _id: otherStreamName });

      assertDeepEqual(
        {
          _id: streamName,
          status: 'confirmed',
          _version: 1n, // because it captures the whole batch of events as one operation
          productItemsCount: productItem.quantity,
        },
        summary,
      );
      assertDeepEqual(
        {
          _id: otherStreamName,
          status: 'confirmed',
          _version: 1n, // because it captures the whole batch of events as one operation
          productItemsCount: productItem.quantity,
        },
        otherSummary,
      );

      // When
      // #region rebuild-projection
      await using consumer = rebuildPostgreSQLProjections({
        pulling: fastPolling,
        connectionString,
        projection: shoppingCartsSummaryProjectionNew,
      });

      await consumer.start();

      await consumer.close();

      // #endregion rebuild-projection

      summary = await summaries.findOne({ _id: streamName });
      otherSummary = await summaries.findOne({ _id: otherStreamName });

      assertDeepEqual(
        {
          _id: streamName,
          status: 'confirmed',
          _version: 1n, // because it captures the whole batch of events as one operation
          productItemsCount: productItem.quantity * v2QuantityMultiplier,
        },
        summary,
      );
      assertDeepEqual(
        {
          _id: otherStreamName,
          status: 'confirmed',
          _version: 1n, // because it captures the whole batch of events as one operation
          productItemsCount: productItem.quantity * v2QuantityMultiplier,
        },
        otherSummary,
      );
    });

    void it('rebuilds multiple inline projection', withDeadline, async () => {
      // Given
      const shoppingCartId = `shoppingCart:${uuid()}`;
      const otherShoppingCartId = `shoppingCart:${uuid()}`;
      const streamName = `shopping_cart-${shoppingCartId}`;
      const otherStreamName = `shopping_cart-${otherShoppingCartId}`;
      const events: ShoppingCartSummaryEvent[] = [
        { type: 'ProductItemAdded', data: { productItem } },
        { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
      ];

      await eventStore.appendToStream(streamName, events);
      await eventStore.appendToStream(otherStreamName, events);

      let p1Summary = await summaries.findOne({ _id: streamName });
      let p1OtherSummary = await summaries.findOne({ _id: otherStreamName });
      let p2Summary = await otherSummaries.findOne({ _id: streamName });
      let p2OtherSummary = await otherSummaries.findOne({
        _id: otherStreamName,
      });

      assertDeepEqual(
        {
          _id: streamName,
          status: 'confirmed',
          _version: 1n, // because it captures the whole batch of events as one operation
          productItemsCount: productItem.quantity,
        },
        p1Summary,
      );
      assertDeepEqual(
        {
          _id: otherStreamName,
          status: 'confirmed',
          _version: 1n, // because it captures the whole batch of events as one operation
          productItemsCount: productItem.quantity,
        },
        p1OtherSummary,
      );

      assertDeepEqual(p2Summary, p1Summary);
      assertDeepEqual(p2OtherSummary, p1OtherSummary);

      // When
      await using consumer = rebuildPostgreSQLProjections({
        pulling: fastPolling,
        connectionString,
        projections: [
          shoppingCartsSummaryProjectionNew,
          otherShoppingCartsSummaryProjectionNew,
        ],
      });

      await consumer.start();

      p1Summary = await summaries.findOne({ _id: streamName });
      p1OtherSummary = await summaries.findOne({ _id: otherStreamName });
      p2Summary = await otherSummaries.findOne({ _id: streamName });
      p2OtherSummary = await otherSummaries.findOne({
        _id: otherStreamName,
      });

      assertDeepEqual(
        {
          _id: streamName,
          status: 'confirmed',
          _version: 1n, // because it captures the whole batch of events as one operation
          productItemsCount: productItem.quantity * v2QuantityMultiplier,
        },
        p1Summary,
      );
      assertDeepEqual(
        {
          _id: otherStreamName,
          status: 'confirmed',
          _version: 1n, // because it captures the whole batch of events as one operation
          productItemsCount: productItem.quantity * v2QuantityMultiplier,
        },
        p1OtherSummary,
      );
      assertDeepEqual(p2Summary, p1Summary);
      assertDeepEqual(p2OtherSummary, p1OtherSummary);
    });

    void it(
      'rebuilds multiple inline projection to new version',
      withDeadline,
      async () => {
        // Given
        const shoppingCartId = `shoppingCart:${uuid()}`;
        const otherShoppingCartId = `shoppingCart:${uuid()}`;
        const streamName = `shopping_cart-${shoppingCartId}`;
        const otherStreamName = `shopping_cart-${otherShoppingCartId}`;
        const events: ShoppingCartSummaryEvent[] = [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
        ];

        await eventStore.appendToStream(streamName, events);
        await eventStore.appendToStream(otherStreamName, events);

        const p1Summary = await summaries.findOne({ _id: streamName });
        const p1OtherSummary = await summaries.findOne({
          _id: otherStreamName,
        });
        const p2Summary = await otherSummaries.findOne({ _id: streamName });
        const p2OtherSummary = await otherSummaries.findOne({
          _id: otherStreamName,
        });

        assertDeepEqual(
          {
            _id: streamName,
            status: 'confirmed',
            _version: 1n, // because it captures the whole batch of events as one operation
            productItemsCount: productItem.quantity,
          },
          p1Summary,
        );
        assertDeepEqual(
          {
            _id: otherStreamName,
            status: 'confirmed',
            _version: 1n, // because it captures the whole batch of events as one operation
            productItemsCount: productItem.quantity,
          },
          p1OtherSummary,
        );

        assertDeepEqual(p2Summary, p1Summary);
        assertDeepEqual(p2OtherSummary, p1OtherSummary);

        // When
        await using consumer = rebuildPostgreSQLProjections({
          pulling: fastPolling,
          connectionString,
          projections: [
            shoppingCartsSummaryProjectionV2,
            otherShoppingCartsSummaryProjectionV2,
          ],
        });

        await consumer.start();

        const p1SummaryV2 = await summariesV2.findOne({ _id: streamName });
        const p1OtherSummaryV2 = await summariesV2.findOne({
          _id: otherStreamName,
        });
        const p2SummaryV2 = await otherSummariesV2.findOne({
          _id: streamName,
        });
        const p2OtherSummaryV2 = await otherSummariesV2.findOne({
          _id: otherStreamName,
        });

        assertDeepEqual(
          {
            _id: streamName,
            status: 'confirmed',
            _version: 1n, // because it captures the whole batch of events as one operation
            productItemsCount: productItem.quantity * v2QuantityMultiplier,
          },
          p1SummaryV2,
        );
        assertDeepEqual(
          {
            _id: otherStreamName,
            status: 'confirmed',
            _version: 1n, // because it captures the whole batch of events as one operation
            productItemsCount: productItem.quantity * v2QuantityMultiplier,
          },
          p1OtherSummaryV2,
        );
        assertDeepEqual(p2SummaryV2, p1SummaryV2);
        assertDeepEqual(p2OtherSummaryV2, p1OtherSummaryV2);

        // Ensure old is not touched

        assertDeepEqual(
          p1Summary,
          await summaries.findOne({ _id: streamName }),
        );
        assertDeepEqual(
          p1OtherSummary,
          await summaries.findOne({
            _id: otherStreamName,
          }),
        );
        assertDeepEqual(
          p2Summary,
          await otherSummaries.findOne({ _id: streamName }),
        );
        assertDeepEqual(
          p2OtherSummary,
          await otherSummaries.findOne({
            _id: otherStreamName,
          }),
        );
      },
    );

    void it(
      'continues rebuilding from checkpoint after crash',
      withDeadline,
      async () => {
        const streamName = `product-stream-${uuid()}`;
        const productIds = Array.from({ length: 5 }, () => it.toString());
        const events: ProductItemAdded[] = productIds.map(
          (productId, i): ProductItemAdded => ({
            type: 'ProductItemAdded',
            data: { productItem: { productId, quantity: i, price: i } },
          }),
        );

        await eventStore.appendToStream(streamName, events);

        let shouldCrash = true;
        const { projection, processedCount, reset, rowCount, getProductIds } =
          createRebuildTestProjection(
            'crash-recovery-test',
            'rebuild_test_events',
            1,
            {
              onEvolve: (count) => {
                if (shouldCrash && count === 3) {
                  throw new Error('Simulated crash during rebuild');
                }
              },
            },
          );

        await using consumer1 = rebuildPostgreSQLProjections({
          connectionString,
          projection,
          pulling: { batchSize: 1 },
        });

        try {
          await consumer1.start();
        } catch {
          // Expected crash
        } finally {
          await consumer1.close();
        }

        assertDeepEqual(2, processedCount());
        assertDeepEqual(2, await rowCount(pool));

        reset();
        shouldCrash = false;

        await using consumer2 = rebuildPostgreSQLProjections({
          pulling: fastPolling,
          connectionString,
          projection,
        });

        await consumer2.start();

        assertDeepEqual(3, processedCount());
        assertDeepEqual(5, await rowCount(pool));
        assertDeepEqual(productIds.sort(), (await getProductIds(pool)).sort());
      },
    );

    void it(
      'acquires a crashed instance expired lock without explicit acquisitionPolicy',
      withDeadline,
      async () => {
        // Given
        const projectionName = `crashed-rebuild-${uuid()}`;
        const tableName = `crashed_rebuild_${uuid().replaceAll('-', '_')}`;
        const streamName = `product-stream-${uuid()}`;
        const productId = uuid();
        const clock = Clock.fixed('2026-12-14T10:00:00.000Z');
        const scheduler = Scheduler.fixed(clock);

        await eventStore.appendToStream<ProductItemAdded>(streamName, [
          {
            type: 'ProductItemAdded',
            data: { productItem: { productId, quantity: 2, price: 10 } },
          },
        ]);

        const crashedLock = postgreSQLProcessorLock({
          processorId: getProjectorId({ projectionName }),
          partition: defaultTag,
          version: 1,
          processorInstanceId: 'crashed-instance',
          projection: {
            name: projectionName,
            handlingType: 'async',
            kind: 'async',
            version: 1,
          },
          clock,
        });
        assertTrue(await crashedLock.tryAcquire({ execute: pool.execute }));

        clock.advanceBy(5_000);

        const { projection, rowCount, getProductIds } =
          createRebuildTestProjection(projectionName, tableName, 1);

        await using consumer = rebuildPostgreSQLProjections({
          pulling: fastPolling,
          connectionString,
          clock,
          projections: [{ projection, scheduler }],
        });

        // When
        const rebuildRun = consumer.start();
        await scheduler.whenPending();

        clock.advanceBy(24_000);
        await scheduler.advanceToNext();
        await scheduler.whenPending();
        assertEqual('starting', consumer.status);

        clock.advanceBy(2_000);
        await scheduler.advanceToNext();
        await rebuildRun;

        // Then
        assertEqual(1, await rowCount(pool));
        assertDeepEqual([productId], await getProductIds(pool));
      },
    );

    void it.skip(
      'allows takeover after timeout when processor is stuck',
      withDeadline,
      async () => {
        const streamName = `product-stream-${uuid()}`;
        const productIds = Array.from({ length: 5 }, () => uuid());
        const events: ProductItemAdded[] = productIds.map(
          (productId, i): ProductItemAdded => ({
            type: 'ProductItemAdded',
            data: { productItem: { productId, quantity: i, price: i } },
          }),
        );

        await eventStore.appendToStream(streamName, events);

        const reachedTwo = asyncAwaiter();
        const waitBeforeProcessing = asyncAwaiter();
        const { projection, rowCount, getProductIds } =
          createRebuildTestProjection(
            'timeout-takeover-test',
            'timeout_test_events',
            1,
            {
              onEvolve: async (count) => {
                if (count === 2) {
                  reachedTwo.resolve();
                }
                if (count > 2) {
                  await waitBeforeProcessing.wait;
                }
              },
            },
          );

        await using consumer1 = rebuildPostgreSQLProjections({
          connectionString,
          projection,
          pulling: { batchSize: 1 },
        });

        const consumer1Promise = consumer1.start();

        await reachedTwo.wait;

        await pool.execute.command(
          SQL`UPDATE emt_processors
             SET last_updated = now() - interval '400 seconds'
             WHERE processor_id = ${getProjectorId({ projectionName: 'timeout-takeover-test' })}`,
        );

        waitBeforeProcessing.resolve();

        await using consumer2 = rebuildPostgreSQLProjections({
          pulling: fastPolling,
          connectionString,
          projection,
        });

        await consumer2.start();
        await consumer2.close();
        // TODO:Simulate releasing lock without closing the consumer
        await consumer1Promise.catch(() => {
          // Expected error from first consumer
        });

        assertDeepEqual(5, await rowCount(pool));
        assertDeepEqual(productIds.sort(), (await getProductIds(pool)).sort());

        const projectionStatus = await single<{ status: string }>(
          pool.execute.query(
            SQL`SELECT status FROM emt_projections WHERE name = 'timeout-takeover-test'`,
          ),
        );
        assertDeepEqual('active', projectionStatus.status);
      },
    );
  });
});

type ShoppingCartSummary = {
  _id?: string;
  productItemsCount: number;
  status: string;
};

const shoppingCartsSummaryCollectionName = 'shoppingCartsSummary';
const otherShoppingCartsSummaryCollectionName = 'otherShoppingCartsSummary';

export type ShoppingCartSummaryEvent = ProductItemAdded | ShoppingCartConfirmed;

const evolve = (
  document: ShoppingCartSummary,
  { type, data }: ReadEvent<ShoppingCartSummaryEvent>,
): ShoppingCartSummary => {
  switch (type) {
    case 'ProductItemAdded':
      return {
        ...document,
        productItemsCount:
          document.productItemsCount + data.productItem.quantity,
      };
    case 'ShoppingCartConfirmed':
      return {
        ...document,
        status: 'confirmed',
      };
    default:
      return document;
  }
};

const v2QuantityMultiplier = 1.76;

const evolveV2 = (
  document: ShoppingCartSummary,
  { type, data }: ReadEvent<ShoppingCartSummaryEvent>,
): ShoppingCartSummary => {
  switch (type) {
    case 'ProductItemAdded':
      return {
        ...document,
        productItemsCount:
          // Multiply the quantity of product items to show differenece between v1 and v2
          document.productItemsCount +
          data.productItem.quantity * v2QuantityMultiplier,
      };
    case 'ShoppingCartConfirmed':
      return {
        ...document,
        status: 'confirmed',
      };
    default:
      return document;
  }
};

const shoppingCartsSummaryProjection = pongoSingleStreamProjection({
  collectionName: shoppingCartsSummaryCollectionName,
  evolve,
  canHandle: ['ProductItemAdded', 'ShoppingCartConfirmed'],
  initialState: () => ({
    status: 'pending',
    productItemsCount: 0,
  }),
});

const shoppingCartsSummaryProjectionNew = pongoSingleStreamProjection({
  collectionName: shoppingCartsSummaryCollectionName,
  evolve: evolveV2,
  canHandle: ['ProductItemAdded', 'ShoppingCartConfirmed'],
  initialState: () => ({
    status: 'pending',
    productItemsCount: 0,
  }),
});
const shoppingCartsSummaryProjectionV2 = pongoSingleStreamProjection({
  collectionName: shoppingCartsSummaryCollectionName,
  version: 2,
  evolve: evolveV2,
  canHandle: ['ProductItemAdded', 'ShoppingCartConfirmed'],
  initialState: () => ({
    status: 'pending',
    productItemsCount: 0,
  }),
});

const otherShoppingCartsSummaryProjection = pongoSingleStreamProjection({
  collectionName: otherShoppingCartsSummaryCollectionName,
  evolve,
  canHandle: ['ProductItemAdded', 'ShoppingCartConfirmed'],
  initialState: () => ({
    status: 'pending',
    productItemsCount: 0,
  }),
});

const otherShoppingCartsSummaryProjectionNew = pongoSingleStreamProjection({
  collectionName: otherShoppingCartsSummaryCollectionName,
  evolve: evolveV2,
  canHandle: ['ProductItemAdded', 'ShoppingCartConfirmed'],
  initialState: () => ({
    status: 'pending',
    productItemsCount: 0,
  }),
});

const otherShoppingCartsSummaryProjectionV2 = pongoSingleStreamProjection({
  collectionName: otherShoppingCartsSummaryCollectionName,
  version: 2,
  evolve: evolveV2,
  canHandle: ['ProductItemAdded', 'ShoppingCartConfirmed'],
  initialState: () => ({
    status: 'pending',
    productItemsCount: 0,
  }),
});

const getTableFullName = (name: string, version: number) =>
  version === 1 ? name : `${name}_v${version}`;

const schemaName = (prefix: string): string =>
  `${prefix}_${uuid().replaceAll('-', '_')}`;

const createRebuildTestProjection = (
  name: string,
  tableName: string,
  version: number,
  options: {
    onEvolve?: (processedCount: number) => void | Promise<void>;
  } = {},
) => {
  let processed = 0;

  const tableFullName = getTableFullName(tableName, version);

  return {
    projection: postgreSQLRawSQLProjection<ProductItemAdded>({
      name,
      canHandle: ['ProductItemAdded'],
      init: () =>
        SQL`CREATE TABLE IF NOT EXISTS ${SQL.identifier(tableFullName)} (event_id TEXT PRIMARY KEY, product_id TEXT, quantity INT)`,
      evolve: async (event) => {
        if (options.onEvolve) {
          await options.onEvolve(processed + 1);
        }
        processed++;
        return SQL`
          INSERT INTO ${SQL.identifier(tableFullName)} (event_id, product_id, quantity) 
          VALUES (${(event as ReadEvent<ProductItemAdded>).metadata.messageId}, ${event.data.productItem.productId}, ${event.data.productItem.quantity})`;
      },
    }),
    processedCount: () => processed,
    reset: () => {
      processed = 0;
    },
    rowCount: async (p: Dumbo) => {
      const result = await single<{ count: string }>(
        p.execute.query(
          SQL`SELECT COUNT(*) as count FROM ${SQL.identifier(tableFullName)}`,
        ),
      );
      return Number(result.count);
    },
    getProductIds: async (p: Dumbo) => {
      const result = await p.execute.query<{ product_id: string }>(
        SQL`SELECT product_id FROM ${SQL.identifier(tableFullName)}`,
      );
      return result.rows.map((row) => row.product_id);
    },
  };
};
