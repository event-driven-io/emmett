import { dumbo, single, SQL, type Dumbo } from '@event-driven-io/dumbo';
import { pgDumboDriver } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertEqual,
  assertRejects,
  asyncAwaiter,
  projections,
  type ReadEvent,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  it,
  onTestFinished,
} from 'vitest';
import { pgEventStoreDriver } from '../../pg';
import {
  countAdvisoryLocks,
  isolatedPostgreSQLCluster,
  postgreSQLConnectionModes,
  type IsolatedPostgreSQLCluster,
  type PostgreSQLTestDatabase,
} from '../../testing/postgreSQLTestDatabase';
import type { ProductItemAdded } from '../../testing/shoppingCart.domain';
import {
  getPostgreSQLEventStore,
  type PostgresEventStore,
} from '../postgreSQLEventStore';
import {
  isInlineProjectionNotActiveError,
  postgreSQLRawSQLProjection,
} from '../projections';
import { rebuildPostgreSQLProjections } from './rebuildPostgreSQLProjections';

const withDeadline = { timeout: 10000 };

void describe('PostgreSQL projection rebuild with advisory locking', () => {
  let cluster: IsolatedPostgreSQLCluster;

  beforeAll(async () => {
    cluster = await isolatedPostgreSQLCluster();
  });

  afterAll(async () => {
    await cluster?.close();
  });

  void describe.each(postgreSQLConnectionModes)('%s', (mode) => {
    let database: PostgreSQLTestDatabase;
    let connectionString: string;
    let eventStore: PostgresEventStore;
    let pool: Dumbo;

    beforeAll(async () => {
      database = await cluster.createDatabase(mode);
      connectionString = database.connectionString;

      eventStore = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString,
        projections: projections.inline([]),
      });
      await eventStore.schema.migrate();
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
      try {
        await eventStore?.close();
        await pool?.close();
        await database?.close();
      } catch (error) {
        console.log(error);
      }
    });

    void describe('Projection setup and recovery', () => {
      void it(
        'creates projection status row when projection does not exist',
        withDeadline,
        async () => {
          // Given
          const streamName = `product-stream-${uuid()}`;
          const productIds = Array.from({ length: 3 }, () => uuid());
          const events: ProductItemAdded[] = productIds.map(
            (productId, i): ProductItemAdded => ({
              type: 'ProductItemAdded',
              data: { productItem: { productId, quantity: i, price: i } },
            }),
          );

          await eventStore.appendToStream(streamName, events);

          const { projection, rowCount, getProductIds } =
            createRebuildTestProjection(
              'new-projection-test',
              'new_projection_test_events',
            );

          const beforeRebuild = await pool.execute.query<{
            name: string;
            status: string;
          }>(
            SQL`SELECT name, status FROM emt_projections WHERE name = 'new-projection-test'`,
          );
          assertDeepEqual(beforeRebuild.rows.length, 0);

          const consumer = rebuildPostgreSQLProjections({
            connectionString,
            projection,
          });
          onTestFinished(() => consumer.close());

          // When
          await consumer.start();

          // Then
          const afterRebuild = await single<{ status: string }>(
            pool.execute.query(
              SQL`SELECT status FROM emt_projections WHERE name = 'new-projection-test'`,
            ),
          );

          assertDeepEqual(afterRebuild.status, 'active');
          assertDeepEqual(await rowCount(pool), 3);
          assertDeepEqual(
            (await getProductIds(pool)).sort(),
            productIds.sort(),
          );
          assertEqual(
            await countAdvisoryLocks(database.directConnectionString),
            0,
          );
        },
      );

      void it(
        'continues rebuild from checkpoint after process restart',
        withDeadline,
        async () => {
          // Given
          const streamName = `product-stream-${uuid()}`;
          const productIds = Array.from({ length: 10 }, () => uuid());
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
              'checkpoint-recovery-test',
              'checkpoint_test_events',
              {
                onEvolve: (count) => {
                  if (shouldCrash && count === 6) {
                    throw new Error('Simulated crash during rebuild');
                  }
                },
              },
            );

          const consumer1 = rebuildPostgreSQLProjections({
            connectionString,
            projection,
            pulling: { batchSize: 1 },
          });
          onTestFinished(() => consumer1.close());

          try {
            await consumer1.start();
          } catch {
            // Expected crash
          }

          assertDeepEqual(processedCount(), 5);
          assertDeepEqual(await rowCount(pool), 5);

          const checkpointAfterCrash = await pool.execute.query<{
            last_processed_checkpoint: string;
          }>(
            SQL`SELECT last_processed_checkpoint FROM emt_processors 
                WHERE processor_id = 'emt:processor:projector:checkpoint-recovery-test'`,
          );
          assertDeepEqual(checkpointAfterCrash.rows.length, 1);

          reset();
          shouldCrash = false;

          const consumer2 = rebuildPostgreSQLProjections({
            connectionString,
            projection,
            pulling: { batchSize: 1 },
          });
          onTestFinished(() => consumer2.close());

          // When
          await consumer2.start();

          // Then
          assertDeepEqual(processedCount(), 5);
          assertDeepEqual(await rowCount(pool), 10);
          assertDeepEqual(
            (await getProductIds(pool)).sort(),
            productIds.sort(),
          );
          assertEqual(
            await countAdvisoryLocks(database.directConnectionString),
            0,
          );
        },
      );
    });

    void describe('Inline projection and rebuild coordination', () => {
      void it(
        'enforces skip and fail inline projection policies during rebuild and reactivates after rebuild',
        withDeadline,
        async () => {
          // Given
          const projectionName = 'inline-rebuild-coordination';
          const tableName = 'inline_rebuild_coordination_events';
          const streamName = `product-stream-${uuid()}`;
          const initialProductId = `rebuild-initial-${uuid()}`;
          const skippedProductId = `rebuild-skip-${uuid()}`;
          const failedProductId = `rebuild-fail-${uuid()}`;
          const afterProductId = `rebuild-after-${uuid()}`;

          const rebuildEntered = asyncAwaiter<void>();
          const releaseRebuild = asyncAwaiter<void>();

          const rebuildProjection = createRebuildTestProjection(
            projectionName,
            tableName,
            {
              onEvolve: async (count) => {
                if (count === 1) {
                  rebuildEntered.resolve();
                  await releaseRebuild.wait;
                }
              },
            },
          );
          const inlineProjection = createRebuildTestProjection(
            projectionName,
            tableName,
          );

          const skipStore = getPostgreSQLEventStore({
            driver: pgEventStoreDriver,
            connectionString: database.connectionStringFor({
              applicationName: 'rebuild-inline-skip',
            }),
            schema: { autoMigration: 'None' },
            projections: {
              register: projections.inline([inlineProjection.projection]),
              onInlineProjectionRefused: 'skip',
            },
          });
          const failStore = getPostgreSQLEventStore({
            driver: pgEventStoreDriver,
            connectionString: database.connectionStringFor({
              applicationName: 'rebuild-inline-fail',
            }),
            schema: { autoMigration: 'None' },
            projections: {
              register: projections.inline([inlineProjection.projection]),
              onInlineProjectionRefused: 'fail',
            },
          });
          const rebuildConsumer = rebuildPostgreSQLProjections({
            connectionString: database.connectionStringFor({
              applicationName: 'rebuild-worker',
            }),
            projection: rebuildProjection.projection,
          });
          onTestFinished(async () => {
            releaseRebuild.resolve();
            await rebuildConsumer.close();
            await skipStore.close();
            await failStore.close();
          });

          await eventStore.appendToStream<ProductItemAdded>(streamName, [
            {
              type: 'ProductItemAdded',
              data: {
                productItem: {
                  productId: initialProductId,
                  quantity: 1,
                  price: 10,
                },
              },
            },
          ]);

          const rebuildRun = rebuildConsumer.start();
          await rebuildEntered.wait;

          // When
          await skipStore.appendToStream<ProductItemAdded>(streamName, [
            {
              type: 'ProductItemAdded',
              data: {
                productItem: {
                  productId: skippedProductId,
                  quantity: 1,
                  price: 10,
                },
              },
            },
          ]);
          await assertRejects(
            failStore.appendToStream<ProductItemAdded>(streamName, [
              {
                type: 'ProductItemAdded',
                data: {
                  productItem: {
                    productId: failedProductId,
                    quantity: 1,
                    price: 10,
                  },
                },
              },
            ]),
            (error: Error) => isInlineProjectionNotActiveError(error),
          );

          releaseRebuild.resolve();
          await rebuildRun;

          await failStore.appendToStream<ProductItemAdded>(streamName, [
            {
              type: 'ProductItemAdded',
              data: {
                productItem: {
                  productId: afterProductId,
                  quantity: 1,
                  price: 10,
                },
              },
            },
          ]);

          // Then
          const statusAfterRebuild = await single<{ status: string }>(
            pool.execute.query(
              SQL`SELECT status FROM emt_projections WHERE name = ${projectionName}`,
            ),
          );

          assertEqual(statusAfterRebuild.status, 'active');
          assertDeepEqual(
            (await rebuildProjection.getProductIds(pool)).sort(),
            [initialProductId, afterProductId].sort(),
          );
          assertEqual(
            await countAdvisoryLocks(database.directConnectionString),
            0,
          );
        },
      );
    });
  });
});

const createRebuildTestProjection = (
  name: string,
  tableName: string,
  options: {
    onEvolve?: (processedCount: number) => void | Promise<void>;
  } = {},
) => {
  let processed = 0;

  return {
    projection: postgreSQLRawSQLProjection<ProductItemAdded>({
      name,
      canHandle: ['ProductItemAdded'],

      init: () =>
        SQL`CREATE TABLE IF NOT EXISTS ${SQL.identifier(tableName)} 
            (event_id TEXT PRIMARY KEY, product_id TEXT, quantity INT)`,
      evolve: async (event) => {
        if (options.onEvolve) {
          await options.onEvolve(processed + 1);
        }
        processed++;
        return SQL`
           INSERT INTO ${SQL.identifier(tableName)} (event_id, product_id, quantity) 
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
          SQL`SELECT COUNT(*) as count FROM ${SQL.identifier(tableName)}`,
        ),
      );
      return Number(result.count);
    },
    getProductIds: async (p: Dumbo) => {
      const result = await p.execute.query<{ product_id: string }>(
        SQL`SELECT product_id FROM ${SQL.identifier(tableName)}`,
      );
      return result.rows.map((row) => row.product_id);
    },
  };
};
