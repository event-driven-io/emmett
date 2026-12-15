import type { D1Database } from '@cloudflare/workers-types';
import { mapRows, SQL, SQLTableReference } from '@event-driven-io/dumbo';
import {
  d1Pool,
  indexExists,
  sqliteIndexName,
  sqliteTableName,
  tableExists,
  type D1ConnectionPool,
} from '@event-driven-io/dumbo/cloudflare';
import {
  assertDeepEqual,
  assertFalse,
  assertIsNull,
  assertRejects,
  assertTrue,
  type Event,
} from '@event-driven-io/emmett';
import { Miniflare } from 'miniflare';
import { v4 as uuid } from 'uuid';
import { beforeEach, describe, it, onTestFinished } from 'vitest';
import { d1EventStoreDriver } from '../../..';
import { getSQLiteEventStore } from '../../../../../eventStore/SQLiteEventStore';
import { SQLiteProjectionSpec } from '../../../../../eventStore/projections/sqliteProjectionSpec';
import {
  pongoClient,
  pongoSchema,
  type PongoCollection,
  type PongoDBCollectionOptions,
} from '@event-driven-io/pongo';
import { pongoSingleStreamProjection } from '../../../../../eventStore/projections/pongo/pongoProjections';
import { expectPongoDocuments } from '../../../../../eventStore/projections/pongo/pongoProjectionSpec';
import { pongoDriverOf } from '../../../../../eventStore/eventStoreDriver';

const withDeadline = { timeout: 30000 };

void describe('SQLite Pongo projection schema configuration', () => {
  const databaseSchemaName = 'events';
  const projectionsDatabaseSchemaName = 'read_models';
  const migrationSchemaName = 'infrastructure';
  const migrationTableName = 'emmett_migrations';
  const collectionName = 'shopping_cart_summary';

  let mf: Miniflare;
  let database: D1Database;
  let pool: D1ConnectionPool;

  beforeEach(async () => {
    mf = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } }',
      d1Databases: { DB: 'test-db-id' },
    });
    database = await mf.getD1Database('DB');
    pool = d1Pool({
      database,
      transactionOptions: {
        allowNestedTransactions: true,
        mode: 'session_based',
      },
    });

    onTestFinished(async () => {
      await pool.close();
      await mf.dispose();
    });
  });

  void it(
    'stores Pongo projection documents in the configured projection schema',
    withDeadline,
    async () => {
      const streamName = `shopping_cart-${uuid()}`;
      const eventStore = getSQLiteEventStore({
        driver: d1EventStoreDriver,
        database,
        schema: {
          autoMigration: 'CreateOrUpdate',
          databaseSchemaName,
          projectionsDatabaseSchemaName,
          migrationTable: {
            schemaName: migrationSchemaName,
            tableName: migrationTableName,
          },
        },
        projections: [
          {
            type: 'inline',
            projection: shoppingCartProjection(collectionName),
          },
        ],
      });

      onTestFinished(() => eventStore.close());

      await eventStore.appendToStream(streamName, [
        { type: 'ProductItemAdded', data: { quantity: 3 } },
      ]);

      assertDeepEqual(
        {
          _id: streamName,
          _version: 1n,
          productItemsCount: 3,
        },
        await summaryIn(projectionsDatabaseSchemaName, streamName),
      );
      assertFalse(await tableExists(pool.execute, collectionName));
      assertFalse(
        await tableExists(
          pool.execute,
          sqliteTableName({ databaseSchemaName, tableName: collectionName }),
        ),
      );
      assertTrue(
        (await migrationNames(migrationSchemaName, migrationTableName)).some(
          (name) => name.includes(collectionName),
        ),
      );
    },
  );

  void it(
    'stores Pongo projection documents in the event schema when no projection schema is configured',
    withDeadline,
    async () => {
      const streamName = `shopping_cart-${uuid()}`;
      const eventStore = getSQLiteEventStore({
        driver: d1EventStoreDriver,
        database,
        schema: {
          autoMigration: 'CreateOrUpdate',
          databaseSchemaName,
        },
        projections: [
          {
            type: 'inline',
            projection: shoppingCartProjection(collectionName),
          },
        ],
      });

      onTestFinished(() => eventStore.close());

      await eventStore.appendToStream(streamName, [
        { type: 'ProductItemAdded', data: { quantity: 2 } },
      ]);

      assertDeepEqual(
        {
          _id: streamName,
          _version: 1n,
          productItemsCount: 2,
        },
        await summaryIn(databaseSchemaName, streamName),
      );
      assertFalse(await tableExists(pool.execute, collectionName));
    },
  );

  void it(
    'uses the collection schema configured by the user instead of the projection default',
    withDeadline,
    async () => {
      const collectionSchemaName = 'custom_read_models';
      const streamName = `shopping_cart-${uuid()}`;
      const eventStore = getSQLiteEventStore({
        driver: d1EventStoreDriver,
        database,
        schema: {
          autoMigration: 'CreateOrUpdate',
          databaseSchemaName,
          projectionsDatabaseSchemaName,
        },
        projections: [
          {
            type: 'inline',
            projection: shoppingCartProjection(collectionName, {
              databaseSchemaName: collectionSchemaName,
            }),
          },
        ],
      });

      onTestFinished(() => eventStore.close());

      await eventStore.appendToStream(streamName, [
        { type: 'ProductItemAdded', data: { quantity: 4 } },
      ]);

      assertDeepEqual(
        {
          _id: streamName,
          _version: 1n,
          productItemsCount: 4,
        },
        await summaryIn(collectionSchemaName, streamName),
      );
      assertFalse(
        await tableExists(
          pool.execute,
          sqliteTableName({
            databaseSchemaName: projectionsDatabaseSchemaName,
            tableName: collectionName,
          }),
        ),
      );
      assertFalse(
        await tableExists(
          pool.execute,
          sqliteTableName({ databaseSchemaName, tableName: collectionName }),
        ),
      );
    },
  );

  void it(
    'uses the configured schema names in SQLite projection specs',
    withDeadline,
    async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await SQLiteProjectionSpec.for({
        driver: d1EventStoreDriver,
        database,
        pool,
        projection: shoppingCartProjection(collectionName),
        schema: {
          autoMigration: 'CreateOrUpdate',
          databaseSchemaName,
          projectionsDatabaseSchemaName,
          migrationTable: {
            schemaName: migrationSchemaName,
            tableName: migrationTableName,
          },
        },
      })([])
        .when([
          {
            type: 'ProductItemAdded',
            data: { quantity: 5 },
            metadata: { streamName },
          },
        ])
        .then(async () => {
          assertDeepEqual(
            { _id: streamName, _version: 1n, productItemsCount: 5 },
            await summaryIn(projectionsDatabaseSchemaName, streamName),
          );
          assertTrue(
            (
              await migrationNames(migrationSchemaName, migrationTableName)
            ).some((name) => name.includes(collectionName)),
          );
        });
    },
  );

  void it(
    'reads Pongo projection documents from the configured projection schema in assertions',
    withDeadline,
    async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await SQLiteProjectionSpec.for({
        driver: d1EventStoreDriver,
        database,
        pool,
        projection: shoppingCartProjection(collectionName),
        schema: {
          autoMigration: 'CreateOrUpdate',
          databaseSchemaName,
          projectionsDatabaseSchemaName,
        },
      })([])
        .when([
          {
            type: 'ProductItemAdded',
            data: { quantity: 7 },
            metadata: { streamName },
          },
        ])
        .then(
          expectPongoDocuments
            .fromCollection<ShoppingCartSummary>(collectionName)
            .withId(streamName)
            .toBeEqual({ productItemsCount: 7 }),
        );
    },
  );

  void it(
    'truncates Pongo projection documents in the configured projection schema',
    withDeadline,
    async () => {
      const streamName = `shopping_cart-${uuid()}`;
      const eventStore = getSQLiteEventStore({
        driver: d1EventStoreDriver,
        database,
        schema: {
          autoMigration: 'CreateOrUpdate',
          databaseSchemaName,
          projectionsDatabaseSchemaName,
        },
        projections: [
          {
            type: 'inline',
            projection: shoppingCartProjection(collectionName),
          },
        ],
      });

      onTestFinished(() => eventStore.close());

      await eventStore.appendToStream(streamName, [
        { type: 'ProductItemAdded', data: { quantity: 6 } },
      ]);

      assertDeepEqual(
        {
          _id: streamName,
          _version: 1n,
          productItemsCount: 6,
        },
        await summaryIn(projectionsDatabaseSchemaName, streamName),
      );

      await eventStore.schema.dangerous.truncate({
        truncateProjections: true,
      });

      assertIsNull(await summaryIn(projectionsDatabaseSchemaName, streamName));
    },
  );

  void it(
    'ignores a Pongo collection migration hash mismatch when the user asks for it',
    withDeadline,
    async () => {
      const streamName = `shopping_cart-${uuid()}`;
      const eventStore = () =>
        getSQLiteEventStore({
          driver: d1EventStoreDriver,
          database,
          schema: {
            autoMigration: 'CreateOrUpdate',
            databaseSchemaName,
            projectionsDatabaseSchemaName,
            migrationTable: {
              schemaName: migrationSchemaName,
              tableName: migrationTableName,
            },
          },
          projections: [
            {
              type: 'inline',
              projection: shoppingCartProjection(collectionName),
            },
          ],
        });

      const migrated = eventStore();
      onTestFinished(() => migrated.close());

      await migrated.schema.migrate();

      await changeCollectionMigrationHash();

      const rejecting = eventStore();
      onTestFinished(() => rejecting.close());

      await assertRejects(rejecting.schema.migrate(), (error: Error) =>
        error.message.includes('Migration hash mismatch'),
      );

      const ignoring = eventStore();
      onTestFinished(() => ignoring.close());

      await ignoring.schema.migrate({ ignoreMigrationHashMismatch: true });

      await ignoring.appendToStream(streamName, [
        { type: 'ProductItemAdded', data: { quantity: 8 } },
      ]);

      assertDeepEqual(
        {
          _id: streamName,
          _version: 1n,
          productItemsCount: 8,
        },
        await summaryIn(projectionsDatabaseSchemaName, streamName),
      );
    },
  );

  void it(
    'creates the indexes from the Pongo collection definition when the event store schema is migrated',
    withDeadline,
    async () => {
      const indexName = 'shopping_cart_summary_items_count_idx';
      const eventStore = getSQLiteEventStore({
        driver: d1EventStoreDriver,
        database,
        schema: {
          databaseSchemaName,
          projectionsDatabaseSchemaName,
        },
        projections: [
          {
            type: 'inline',
            projection: shoppingCartProjection(collectionName, {
              definition: pongoSchema.collection<ShoppingCartSummary>(
                collectionName,
                {
                  indexes: {
                    productItemsCount: pongoSchema.index(
                      indexName,
                      'productItemsCount',
                    ),
                  },
                },
              ),
            }),
          },
        ],
      });

      onTestFinished(() => eventStore.close());

      await eventStore.schema.migrate();

      assertTrue(
        await indexExists(
          pool.execute,
          sqliteIndexName({
            databaseSchemaName: projectionsDatabaseSchemaName,
            indexName,
          }),
        ),
      );
    },
  );

  const changeCollectionMigrationHash = () =>
    pool.execute.command(
      SQL`UPDATE ${SQLTableReference.from({
        databaseSchemaName: migrationSchemaName,
        tableName: migrationTableName,
      })} SET sql_hash = ${'changed'} WHERE name LIKE ${`%${collectionName}%`}`,
    );

  const withSummaries = <Result>(
    databaseSchemaName: string,
    handle: (
      collection: PongoCollection<ShoppingCartSummary>,
    ) => Promise<Result>,
  ): Promise<Result> =>
    pool.withConnection(async (connection) => {
      const driver = pongoDriverOf(d1EventStoreDriver);
      const pongo = pongoClient({
        driver,
        connectionOptions: { connection },
        defaultSchemaName: databaseSchemaName,
      });
      try {
        return await handle(
          pongo.db().collection<ShoppingCartSummary>(collectionName),
        );
      } finally {
        await pongo.close();
      }
    });

  const summaryIn = (databaseSchemaName: string, streamName: string) =>
    withSummaries(databaseSchemaName, (summaries) =>
      summaries.findOne({ _id: streamName }),
    );

  const migrationNames = (
    databaseSchemaName: string,
    tableName: string,
  ): Promise<string[]> =>
    mapRows(
      pool.execute.query<{ name: string }>(
        SQL`SELECT name FROM ${SQLTableReference.from({
          databaseSchemaName,
          tableName,
        })}`,
      ),
      ({ name }) => name,
    );
});

type ProductItemAdded = Event<'ProductItemAdded', { quantity: number }>;

type ShoppingCartSummary = {
  productItemsCount: number;
};

const shoppingCartProjection = (
  collectionName: string,
  collectionOptions?: PongoDBCollectionOptions<ShoppingCartSummary>,
) =>
  pongoSingleStreamProjection<ShoppingCartSummary, ProductItemAdded>({
    collectionName,
    collectionOptions,
    canHandle: ['ProductItemAdded'],
    evolve: (document: ShoppingCartSummary, event: ProductItemAdded) => ({
      productItemsCount: document.productItemsCount + event.data.quantity,
    }),
    initialState: () => ({ productItemsCount: 0 }),
  });
