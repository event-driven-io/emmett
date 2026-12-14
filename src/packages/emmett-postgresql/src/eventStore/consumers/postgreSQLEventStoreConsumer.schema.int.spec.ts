import {
  count,
  dumbo,
  dumboSchema,
  mapRows,
  PendingMigrationsError,
  SQL,
  sqlMigration,
  SQLTableReference,
} from '@event-driven-io/dumbo';
import { pgDumboDriver, type PgPool } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertIsNotNull,
  assertOk,
  assertRejects,
  assertTrue,
  assertThrows,
  EmmettError,
  inMemoryReactor,
  type Event,
  type WorkflowOptions,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, it, onTestFinished } from 'vitest';
import {
  pgBouncerConnectionModes,
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../../testing/postgreSQLTestDatabase';
import { tableExists } from '../../testing/schemaObjects';
import type { ProductItemAdded } from '../../testing/shoppingCart.domain';
import {
  GroupCheckoutWorkflow,
  type GroupCheckout,
  type GroupCheckoutInput,
  type GroupCheckoutOutput,
} from '../../testing/groupCheckout.domain';
import { getPostgreSQLEventStore } from '../postgreSQLEventStore';
import {
  pongoSingleStreamProjection,
  postgreSQLProjection,
  postgreSQLRawSQLProjection,
  readProjectionInfo,
} from '../projections';
import { readProcessorCheckpoint } from '../schema';
import {
  messagesTable,
  processorsTable,
  projectionsTable,
  tableReference,
} from '../schema/typing';
import { postgreSQLEventStoreConsumer } from './postgreSQLEventStoreConsumer';
import { postgreSQLProjector } from './postgreSQLProcessor';
import { pgEventStoreDriver } from '../../pg';

const withDeadline = { timeout: 30000 };

const { column, table } = dumboSchema;
const { Text } = SQL.column.type;

const workflowProcessorOptions: WorkflowOptions<
  GroupCheckoutInput,
  GroupCheckout,
  GroupCheckoutOutput
> = {
  workflow: GroupCheckoutWorkflow,
  getWorkflowId: (input) =>
    (input.data as { groupCheckoutId?: string }).groupCheckoutId ?? null,
  inputs: {
    commands: ['InitiateGroupCheckout', 'TimeoutGroupCheckout'],
    events: ['GuestCheckedOut', 'GuestCheckoutFailed'],
  },
  outputs: {
    commands: ['CheckOut'],
    events: [
      'GroupCheckoutCompleted',
      'GroupCheckoutFailed',
      'GroupCheckoutTimedOut',
    ],
  },
};

void describe('PostgreSQL event store consumer schema configuration', () => {
  let database: PostgreSQLTestDatabase;
  let connectionString: string;
  let pool: PgPool;
  const productItem = { price: 10, productId: uuid(), quantity: 10 };

  beforeAll(async () => {
    database = await sharedPostgreSQLDatabase();
    connectionString = database.connectionString;
    pool = dumbo({
      connectionString,
      driver: pgDumboDriver,
      transactionOptions: {
        allowNestedTransactions: true,
      },
    });
  });

  afterAll(async () => {
    try {
      await pool?.close();
      await database?.close();
    } catch (error) {
      console.log(error);
    }
  });

  void it(
    'passes the configured schema names to inline PostgreSQL projection handlers',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      let migrationTableSchemaName: string | undefined;
      let projectionsDatabaseSchemaName: string | undefined;
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: {
          autoMigration: 'CreateOrUpdate',
          databaseSchemaName: eventSchemaName,
          migrationTable: {
            tableName: 'custom_migrations',
          },
        },
        projections: [
          {
            type: 'inline',
            projection: postgreSQLProjection<ProductItemAdded>({
              name: schemaName('projection'),
              canHandle: ['ProductItemAdded'],
              handle: (_events, context) => {
                migrationTableSchemaName =
                  context.migrationOptions?.migrationTable?.schemaName;
                projectionsDatabaseSchemaName =
                  context.migrationOptions?.projectionsDatabaseSchemaName;
              },
            }),
          },
        ],
      });

      try {
        await store.appendToStream(`shopping_cart-${uuid()}`, [
          { type: 'ProductItemAdded', data: { productItem } },
        ]);

        assertEqual(migrationTableSchemaName, eventSchemaName);
        assertEqual(projectionsDatabaseSchemaName, eventSchemaName);
      } finally {
        await store.close();
      }
    },
  );

  void it(
    'keeps processor checkpoints and projection registrations in the configured event-store schema',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const projectionSchemaName = schemaName('read_models');
      const processorId = `processor:${uuid()}`;
      const projectionName = schemaName('projection');
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: {
          autoMigration: 'None',
          databaseSchemaName: eventSchemaName,
          projectionsDatabaseSchemaName: projectionSchemaName,
          migrationTable: {
            schemaName: schemaName('infrastructure'),
            tableName: 'emmett_migrations',
          },
        },
      });

      try {
        await store.schema.migrate();

        const consumer = store.consumer<ProductItemAdded>();
        consumer.projector({
          processorId,
          projection: postgreSQLProjection<ProductItemAdded>({
            name: projectionName,
            canHandle: ['ProductItemAdded'],
            handle: () => {},
          }),
        });

        const { lastEventGlobalPosition } = await store.appendToStream(
          `shopping_cart-${uuid()}`,
          [{ type: 'ProductItemAdded', data: { productItem } }],
        );
        try {
          void consumer.start();
          await consumer.whenProcessed(lastEventGlobalPosition);
        } finally {
          await consumer.close();
        }

        const checkpoint = await readProcessorCheckpoint(pool.execute, {
          processorId,
          databaseSchemaName: eventSchemaName,
        });
        const registration = await readProjectionInfo(pool.execute, {
          databaseSchemaName: eventSchemaName,
          name: projectionName,
          partition: 'emt:default',
          version: 1,
        });

        assertIsNotNull(checkpoint);
        assertIsNotNull(registration);
        assertFalse(
          await tableExists(
            pool.execute,
            processorsTable.name,
            projectionSchemaName,
          ),
        );
        assertFalse(await tableExists(pool.execute, processorsTable.name));
        assertFalse(
          await tableExists(
            pool.execute,
            projectionsTable.name,
            projectionSchemaName,
          ),
        );
        assertFalse(await tableExists(pool.execute, projectionsTable.name));
      } finally {
        await store.close();
      }
    },
  );

  void it(
    'passes the configured schema names to PostgreSQL projection initialization',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const processorId = `processor:${uuid()}`;
      const projectionName = schemaName('projection');
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: {
          autoMigration: 'None',
          databaseSchemaName: eventSchemaName,
          migrationTable: {
            tableName: 'custom_migrations',
          },
        },
      });

      try {
        await store.schema.migrate();

        let migrationTableSchemaName: string | undefined;
        let projectionsDatabaseSchemaName: string | undefined;

        const consumer = store.consumer<ProductItemAdded>({
          stopWhen: { noMessagesLeft: true },
        });
        consumer.projector({
          processorId,
          projection: postgreSQLProjection<ProductItemAdded>({
            name: projectionName,
            canHandle: ['ProductItemAdded'],
            handle: () => {},
            init: ({ context }) => {
              migrationTableSchemaName =
                context.migrationOptions?.migrationTable?.schemaName;
              projectionsDatabaseSchemaName =
                context.migrationOptions?.projectionsDatabaseSchemaName;
            },
          }),
        });

        await consumer.start();

        assertEqual(migrationTableSchemaName, eventSchemaName);
        assertEqual(projectionsDatabaseSchemaName, eventSchemaName);
      } finally {
        await store.close();
      }
    },
  );

  void it(
    'keeps events appended by consumer handlers in the configured event-store schema',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const guestId = uuid();
      const sourceStreamName = `guestStay-${guestId}`;
      const reactionStreamName = `reaction-${guestId}`;
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: {
          autoMigration: 'None',
          databaseSchemaName: eventSchemaName,
        },
      });

      try {
        await store.schema.migrate();
        const consumer = store.consumer<GuestStayEvent>();
        consumer.reactor({
          processorId: `processor:${uuid()}`,
          startFrom: 'CURRENT',
          canHandle: ['GuestCheckedIn'],
          eachMessage: async (event, context) => {
            await context.session.messageStore.appendToStream(
              reactionStreamName,
              [
                {
                  type: 'GuestCheckedOut',
                  data: { guestId: event.data.guestId },
                },
              ],
            );
          },
        });

        try {
          void consumer.start();
          await consumer.whenStarted();
          await store.appendToStream(sourceStreamName, [
            { type: 'GuestCheckedIn', data: { guestId } },
          ]);
          await consumer.whenCaughtUp();
        } finally {
          await consumer.close();
        }

        assertEqual(
          1,
          await messagesInStream(eventSchemaName, reactionStreamName),
        );
        assertFalse(await tableExists(pool.execute, messagesTable.name));
      } finally {
        await store.close();
      }
    },
  );

  void it(
    'keeps events appended by direct consumer handlers in the configured event-store schema',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const guestId = uuid();
      const sourceStreamName = `guestStay-${guestId}`;
      const reactionStreamName = `reaction-${guestId}`;
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: {
          autoMigration: 'None',
          databaseSchemaName: eventSchemaName,
        },
      });

      try {
        await store.schema.migrate();
        const consumer = postgreSQLEventStoreConsumer<GuestStayEvent>({
          connectionString,
          schema: {
            databaseSchemaName: eventSchemaName,
          },
        });
        consumer.reactor({
          processorId: `processor:${uuid()}`,
          startFrom: 'CURRENT',
          canHandle: ['GuestCheckedIn'],
          eachMessage: async (event, context) => {
            await context.session.messageStore.appendToStream(
              reactionStreamName,
              [
                {
                  type: 'GuestCheckedOut',
                  data: { guestId: event.data.guestId },
                },
              ],
            );
          },
        });

        try {
          void consumer.start();
          await consumer.whenStarted();
          await store.appendToStream(sourceStreamName, [
            { type: 'GuestCheckedIn', data: { guestId } },
          ]);
          await consumer.whenCaughtUp();
        } finally {
          await consumer.close();
        }

        assertEqual(
          1,
          await messagesInStream(eventSchemaName, reactionStreamName),
        );
        assertFalse(await tableExists(pool.execute, messagesTable.name));
      } finally {
        await store.close();
      }
    },
  );

  void it(
    'keeps events appended through a session in the configured event-store schema',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const guestId = uuid();
      const streamName = `guestStay-${guestId}`;
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: {
          autoMigration: 'CreateOrUpdate',
          databaseSchemaName: eventSchemaName,
        },
      });

      try {
        await store.withSession(({ eventStore }) =>
          eventStore.appendToStream(streamName, [
            { type: 'GuestCheckedIn', data: { guestId } },
          ]),
        );

        assertEqual(1, await messagesInStream(eventSchemaName, streamName));
        assertFalse(await tableExists(pool.execute, messagesTable.name));
      } finally {
        await store.close();
      }
    },
  );

  void it(
    'keeps events appended through a supplied Dumbo pool in the configured event-store schema',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const guestId = uuid();
      const streamName = `guestStay-${guestId}`;
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        pool: pool,
        schema: {
          autoMigration: 'CreateOrUpdate',
          databaseSchemaName: eventSchemaName,
        },
      });

      await store.appendToStream(streamName, [
        { type: 'GuestCheckedIn', data: { guestId } },
      ]);

      assertEqual(1, await messagesInStream(eventSchemaName, streamName));
      assertFalse(await tableExists(pool.execute, messagesTable.name));
    },
  );

  void it(
    'reads events from the event-store schema and stores async Pongo projections in the projection schema',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const projectionSchemaName = schemaName('read_models');
      const collectionName = schemaName('shopping_cart_summary');
      const streamName = `shopping_cart-${uuid()}`;
      const projection = shoppingCartSummaryProjection(collectionName);
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: {
          autoMigration: 'None',
          databaseSchemaName: eventSchemaName,
          projectionsDatabaseSchemaName: projectionSchemaName,
        },
        projections: [{ type: 'async', projection }],
      });

      try {
        await store.schema.migrate();

        const consumer = store.consumer<ProductItemAdded>({
          includeAsyncProjections: true,
        });

        void consumer.start();
        try {
          await consumer.whenStarted();

          await store.appendToStream(streamName, [
            { type: 'ProductItemAdded', data: { productItem } },
          ]);

          await consumer.whenCaughtUp();
        } finally {
          await consumer.close();
        }

        assertEqual(1, await rowsInTable(projectionSchemaName, collectionName));
        assertEqual(1, await messagesInStream(eventSchemaName, streamName));
        assertFalse(
          await tableExists(pool.execute, collectionName, eventSchemaName),
        );
        assertFalse(await tableExists(pool.execute, collectionName));
      } finally {
        await store.close();
      }
    },
  );

  void it(
    'records projector migrations in the event-store schema when the projector sets its own schema names and autoMigration',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const projectionSchemaName = schemaName('read_models');
      const collectionName = schemaName('shopping_cart_summary');
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
      });

      try {
        await store.schema.migrate();

        const consumer = store.consumer<ProductItemAdded>({
          stopWhen: { noMessagesLeft: true },
        });
        consumer.projector({
          processorId: `processor:${uuid()}`,
          projection: shoppingCartSummaryProjection(collectionName),
          migrationOptions: {
            databaseSchemaName: eventSchemaName,
            projectionsDatabaseSchemaName: projectionSchemaName,
            autoMigration: 'CreateOrUpdate',
          },
        });

        await consumer.start();

        assertTrue(
          await tableExists(pool.execute, collectionName, projectionSchemaName),
        );
        assertTrue(
          (await migrationNames(eventSchemaName)).some((name) =>
            name.includes(collectionName),
          ),
        );
      } finally {
        await store.close();
      }
    },
  );

  void it(
    'creates no projection tables when the projector sets its own schema names without autoMigration and the event store skips migrations',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const projectionSchemaName = schemaName('read_models');
      const collectionName = schemaName('shopping_cart_summary');
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
      });

      try {
        await store.schema.migrate();

        const consumer = store.consumer<ProductItemAdded>({
          stopWhen: { noMessagesLeft: true },
        });
        consumer.projector({
          processorId: `processor:${uuid()}`,
          projection: shoppingCartSummaryProjection(collectionName),
          migrationOptions: {
            databaseSchemaName: eventSchemaName,
            projectionsDatabaseSchemaName: projectionSchemaName,
          },
        });

        await consumer.start();

        assertFalse(
          await tableExists(pool.execute, collectionName, projectionSchemaName),
        );
      } finally {
        await store.close();
      }
    },
  );

  void it(
    "creates the projection in the projector's own projections schema when the projector sets its own schema names without autoMigration",
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const projectionSchemaName = schemaName('read_models');
      const collectionName = schemaName('shopping_cart_summary');
      const consumer = postgreSQLEventStoreConsumer<ProductItemAdded>({
        connectionString,
        stopWhen: { noMessagesLeft: true },
        schema: { databaseSchemaName: eventSchemaName },
      });
      consumer.projector({
        processorId: `processor:${uuid()}`,
        projection: shoppingCartSummaryProjection(collectionName),
        migrationOptions: {
          databaseSchemaName: eventSchemaName,
          projectionsDatabaseSchemaName: projectionSchemaName,
        },
      });

      try {
        await consumer.start();
      } finally {
        await consumer.close();
      }

      assertTrue(
        await tableExists(pool.execute, collectionName, projectionSchemaName),
      );
      assertTrue(
        (await migrationNames(eventSchemaName)).some((name) =>
          name.includes(collectionName),
        ),
      );
    },
  );

  void it(
    'creates no projection tables in projector initialization when the consumer skips migrations',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const collectionName = schemaName('shopping_cart_summary');
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
      });

      try {
        await store.schema.migrate();

        const consumer = store.consumer<ProductItemAdded>({
          stopWhen: { noMessagesLeft: true },
          schema: { autoMigration: 'None' },
        });
        consumer.projector({
          processorId: `processor:${uuid()}`,
          projection: shoppingCartSummaryProjection(collectionName),
        });

        await consumer.start();

        assertFalse(
          await tableExists(pool.execute, collectionName, eventSchemaName),
        );
        assertIsNotNull(
          await readProjectionInfo(pool.execute, {
            databaseSchemaName: eventSchemaName,
            name: collectionName,
            partition: 'emt:default',
            version: 1,
          }),
        );
      } finally {
        await store.close();
      }
    },
  );

  void it(
    'creates no projection tables in projector initialization when the event store skips migrations',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const collectionName = schemaName('shopping_cart_summary');
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
      });

      try {
        await store.schema.migrate();

        const consumer = store.consumer<ProductItemAdded>({
          stopWhen: { noMessagesLeft: true },
        });
        consumer.projector({
          processorId: `processor:${uuid()}`,
          projection: shoppingCartSummaryProjection(collectionName),
        });

        await consumer.start();

        assertFalse(
          await tableExists(pool.execute, collectionName, eventSchemaName),
        );
      } finally {
        await store.close();
      }
    },
  );

  void it(
    'fails to start the consumer when projection migrations are pending and the consumer ensures migrations',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const collectionName = schemaName('shopping_cart_summary');
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
      });

      try {
        await store.schema.migrate();

        const consumer = store.consumer<ProductItemAdded>({
          stopWhen: { noMessagesLeft: true },
          schema: { autoMigration: 'EnsureMigrated' },
        });
        consumer.projector({
          processorId: `processor:${uuid()}`,
          projection: shoppingCartSummaryProjection(collectionName),
        });

        await assertRejects(
          consumer.start(),
          (error) =>
            error instanceof PendingMigrationsError &&
            error.pendingMigrations.some(({ name }) =>
              name.includes(collectionName),
            ),
        );
        assertFalse(
          await tableExists(pool.execute, collectionName, eventSchemaName),
        );
      } finally {
        await store.close();
      }
    },
  );

  void it(
    'projects events when the user migrated the projection and the consumer ensures migrations',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const collectionName = schemaName('shopping_cart_summary');
      const projection = shoppingCartSummaryProjection(collectionName);
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
        projections: [{ type: 'async', projection }],
      });

      try {
        await store.schema.migrate();

        const consumer = store.consumer<ProductItemAdded>({
          includeAsyncProjections: true,
          schema: { autoMigration: 'EnsureMigrated' },
        });

        void consumer.start();
        try {
          await consumer.whenStarted();

          await store.appendToStream(`shopping_cart-${uuid()}`, [
            { type: 'ProductItemAdded', data: { productItem } },
          ]);

          await consumer.whenCaughtUp();
        } finally {
          await consumer.close();
        }

        assertEqual(1, await rowsInTable(eventSchemaName, collectionName));
      } finally {
        await store.close();
      }
    },
  );

  void it(
    'rejects registering a projector for an event store async projection that the consumer already includes',
    withDeadline,
    async () => {
      const projection = shoppingCartSummaryProjection(
        schemaName('shopping_cart_summary'),
      );
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: {
          autoMigration: 'None',
          databaseSchemaName: schemaName('events'),
        },
        projections: [{ type: 'async', projection }],
      });

      try {
        const consumer = store.consumer<ProductItemAdded>({
          includeAsyncProjections: true,
        });

        assertThrows(
          () => consumer.projector({ projection }),
          (error) => error instanceof EmmettError,
        );
      } finally {
        await store.close();
      }
    },
  );

  void it(
    'rejects creating a consumer that includes the event store async projections and gets a projector for one of them',
    withDeadline,
    async () => {
      const projection = shoppingCartSummaryProjection(
        schemaName('shopping_cart_summary'),
      );
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: {
          autoMigration: 'None',
          databaseSchemaName: schemaName('events'),
        },
        projections: [{ type: 'async', projection }],
      });

      try {
        assertThrows(
          () =>
            store.consumer<ProductItemAdded>({
              includeAsyncProjections: true,
              processors: [postgreSQLProjector({ projection })],
            }),
          (error) => error instanceof EmmettError,
        );
      } finally {
        await store.close();
      }
    },
  );

  void it(
    'projects events once when the user registers the event store async projection in the consumer',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const collectionName = schemaName('shopping_cart_summary');
      const projection = shoppingCartSummaryProjection(collectionName);
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
        projections: [{ type: 'async', projection }],
      });

      try {
        await store.schema.migrate();

        const consumer = store.consumer<ProductItemAdded>();
        consumer.projector({ projection });

        void consumer.start();
        try {
          await consumer.whenStarted();

          await store.appendToStream(`shopping_cart-${uuid()}`, [
            { type: 'ProductItemAdded', data: { productItem } },
          ]);

          await consumer.whenCaughtUp();
        } finally {
          await consumer.close();
        }

        assertEqual(1, consumer.processors.length);
        assertEqual(1, await rowsInTable(eventSchemaName, collectionName));
      } finally {
        await store.close();
      }
    },
  );

  void it(
    'does not run the event store async projections when the consumer does not include them',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const collectionName = schemaName('shopping_cart_summary');
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
        projections: [
          {
            type: 'async',
            projection: shoppingCartSummaryProjection(collectionName),
          },
        ],
      });

      try {
        await store.schema.migrate();

        const consumer = store.consumer<ProductItemAdded>();
        consumer.reactor({
          processorId: `processor:${uuid()}`,
          eachMessage: () => {},
        });

        void consumer.start();
        try {
          await consumer.whenStarted();

          await store.appendToStream(`shopping_cart-${uuid()}`, [
            { type: 'ProductItemAdded', data: { productItem } },
          ]);

          await consumer.whenCaughtUp();
        } finally {
          await consumer.close();
        }

        assertEqual(0, await rowsInTable(eventSchemaName, collectionName));
      } finally {
        await store.close();
      }
    },
  );

  void it(
    'runs the event store async projections next to the processors passed to the consumer when it includes them',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const collectionName = schemaName('shopping_cart_summary');
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
        projections: [
          {
            type: 'async',
            projection: shoppingCartSummaryProjection(collectionName),
          },
        ],
      });

      try {
        await store.schema.migrate();

        const consumer = store.consumer<ProductItemAdded>({
          includeAsyncProjections: true,
          processors: [
            inMemoryReactor<ProductItemAdded>({
              processorId: `processor:${uuid()}`,
              eachMessage: () => {},
            }),
          ],
        });

        void consumer.start();
        try {
          await consumer.whenStarted();

          await store.appendToStream(`shopping_cart-${uuid()}`, [
            { type: 'ProductItemAdded', data: { productItem } },
          ]);

          await consumer.whenCaughtUp();
        } finally {
          await consumer.close();
        }

        assertEqual(1, await rowsInTable(eventSchemaName, collectionName));
      } finally {
        await store.close();
      }
    },
  );

  void it(
    "does not migrate the store's projections again when its consumer starts after the store migrated",
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const collectionName = schemaName('shopping_cart_summary');
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: {
          autoMigration: 'CreateOrUpdate',
          databaseSchemaName: eventSchemaName,
        },
        projections: [
          {
            type: 'async',
            projection: shoppingCartSummaryProjection(collectionName),
          },
        ],
      });

      try {
        await store.schema.migrate();
        await dropTableWithMigrations(eventSchemaName, collectionName);

        const consumer = store.consumer<ProductItemAdded>({
          includeAsyncProjections: true,
          stopWhen: { noMessagesLeft: true },
        });
        try {
          await consumer.start();
        } finally {
          await consumer.close();
        }

        assertFalse(
          await tableExists(pool.execute, collectionName, eventSchemaName),
        );
      } finally {
        await store.close();
      }
    },
  );

  void it(
    "migrates the store's projections when its consumer starts before the store migrated",
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const collectionName = schemaName('shopping_cart_summary');
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: {
          autoMigration: 'CreateOrUpdate',
          databaseSchemaName: eventSchemaName,
        },
        projections: [
          {
            type: 'async',
            projection: shoppingCartSummaryProjection(collectionName),
          },
        ],
      });

      try {
        const consumer = store.consumer<ProductItemAdded>({
          includeAsyncProjections: true,
          stopWhen: { noMessagesLeft: true },
        });
        try {
          await consumer.start();
        } finally {
          await consumer.close();
        }

        assertTrue(
          await tableExists(pool.execute, collectionName, eventSchemaName),
        );
        assertDeepEqual((await store.schema.migrate()).applied, []);
      } finally {
        await store.close();
      }
    },
  );

  void it(
    "migrates the store's projections when the consumer sets its own autoMigration and the store skips migrations",
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const collectionName = schemaName('shopping_cart_summary');
      const storeWithoutProjections = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
      });
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
        projections: [
          {
            type: 'async',
            projection: shoppingCartSummaryProjection(collectionName),
          },
        ],
      });

      try {
        await storeWithoutProjections.schema.migrate();

        const consumer = store.consumer<ProductItemAdded>({
          includeAsyncProjections: true,
          stopWhen: { noMessagesLeft: true },
          schema: { autoMigration: 'CreateOrUpdate' },
        });
        try {
          await consumer.start();
        } finally {
          await consumer.close();
        }

        assertTrue(
          await tableExists(pool.execute, collectionName, eventSchemaName),
        );
      } finally {
        await storeWithoutProjections.close();
        await store.close();
      }
    },
  );

  void it(
    "fails to start the consumer when the store's projection migrations are pending and the store ensures migrations",
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const collectionName = schemaName('shopping_cart_summary');
      const storeWithoutProjections = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
      });
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: {
          autoMigration: 'EnsureMigrated',
          databaseSchemaName: eventSchemaName,
        },
        projections: [
          {
            type: 'async',
            projection: shoppingCartSummaryProjection(collectionName),
          },
        ],
      });

      try {
        await storeWithoutProjections.schema.migrate();

        const consumer = store.consumer<ProductItemAdded>({
          includeAsyncProjections: true,
          stopWhen: { noMessagesLeft: true },
        });

        try {
          await assertRejects(
            consumer.start(),
            (error) =>
              error instanceof PendingMigrationsError &&
              error.pendingMigrations.some(({ name }) =>
                name.includes(collectionName),
              ),
          );
        } finally {
          await consumer.close();
        }
        assertFalse(
          await tableExists(pool.execute, collectionName, eventSchemaName),
        );
      } finally {
        await storeWithoutProjections.close();
        await store.close();
      }
    },
  );

  void it(
    "migrates the store's projections when its consumer runs only the user's own processors",
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const collectionName = schemaName('shopping_cart_summary');
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: {
          autoMigration: 'CreateOrUpdate',
          databaseSchemaName: eventSchemaName,
        },
        projections: [
          {
            type: 'async',
            projection: shoppingCartSummaryProjection(collectionName),
          },
        ],
      });

      try {
        const consumer = store.consumer<ProductItemAdded>({
          stopWhen: { noMessagesLeft: true },
          processors: [
            inMemoryReactor<ProductItemAdded>({
              processorId: `processor:${uuid()}`,
              eachMessage: () => {},
            }),
          ],
        });
        try {
          await consumer.start();
        } finally {
          await consumer.close();
        }

        assertTrue(
          await tableExists(pool.execute, collectionName, eventSchemaName),
        );
        assertDeepEqual((await store.schema.migrate()).applied, []);
      } finally {
        await store.close();
      }
    },
  );

  void it(
    "appends through the session's message store into the consumer's event schema",
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: {
          autoMigration: 'CreateOrUpdate',
          databaseSchemaName: eventSchemaName,
        },
      });
      const streamName = `shopping_cart-${uuid()}`;
      const orderStreamName = `order-${uuid()}`;

      try {
        const { lastEventGlobalPosition } = await store.appendToStream(
          streamName,
          [
            { type: 'ProductItemAdded', data: { productItem } },
          ] as ProductItemAdded[],
        );

        const consumer = postgreSQLEventStoreConsumer({
          connectionString,
          schema: { databaseSchemaName: eventSchemaName },
          processors: [
            inMemoryReactor<ProductItemAdded>({
              processorId: `processor:${uuid()}`,
              eachMessage: async (message, context) => {
                const messageStore = context.session.messageStore;
                await messageStore.appendToStream(orderStreamName, [
                  {
                    type: 'ProductItemAdded',
                    data: { productItem: message.data.productItem },
                  },
                ]);
              },
              stopAfter: (event) =>
                event.metadata.globalPosition === lastEventGlobalPosition,
            }),
          ],
        });
        try {
          await consumer.start();
        } finally {
          await consumer.close();
        }

        const {
          events: [handled],
        } = await store.readStream<ProductItemAdded>(streamName);
        const { events } =
          await store.readStream<ProductItemAdded>(orderStreamName);
        assertOk(handled);
        assertDeepEqual(
          events.map(({ type, kind, schemaVersion, data, metadata }) => ({
            type,
            kind,
            schemaVersion,
            data,
            streamName: metadata.streamName,
            streamPosition: metadata.streamPosition,
            isAfterHandled:
              metadata.globalPosition > handled.metadata.globalPosition,
            isCheckpointAtGlobalPosition:
              metadata.checkpoint === metadata.globalPosition,
            correlationId: metadata.correlationId,
            causationId: metadata.causationId,
          })),
          [
            {
              type: 'ProductItemAdded',
              kind: 'Event',
              schemaVersion: 1,
              data: { productItem },
              streamName: orderStreamName,
              streamPosition: 1n,
              isAfterHandled: true,
              isCheckpointAtGlobalPosition: true,
              correlationId: handled.metadata.correlationId,
              causationId: handled.metadata.messageId,
            },
          ],
        );
      } finally {
        await store.close();
      }
    },
  );

  void it(
    "creates the event store schema and its projectors' projections when a consumer created without the store starts",
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const collectionName = schemaName('shopping_cart_summary');
      const consumer = postgreSQLEventStoreConsumer<ProductItemAdded>({
        connectionString,
        stopWhen: { noMessagesLeft: true },
        schema: { databaseSchemaName: eventSchemaName },
      });
      consumer.projector({
        processorId: `processor:${uuid()}`,
        projection: shoppingCartSummaryProjection(collectionName),
      });

      try {
        await consumer.start();
      } finally {
        await consumer.close();
      }

      assertTrue(
        await tableExists(pool.execute, messagesTable.name, eventSchemaName),
      );
      assertTrue(
        await tableExists(pool.execute, collectionName, eventSchemaName),
      );
    },
  );

  void it(
    "creates no event store schema when one of its projectors' projections fails to migrate",
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const tableName = schemaName('product_sales');
      const consumer = postgreSQLEventStoreConsumer<ProductItemAdded>({
        connectionString,
        stopWhen: { noMessagesLeft: true },
        schema: { databaseSchemaName: eventSchemaName },
      });
      consumer.projector({
        processorId: `processor:${uuid()}`,
        projection: postgreSQLRawSQLProjection<ProductItemAdded>({
          name: tableName,
          canHandle: ['ProductItemAdded'],
          migrations: [
            sqlMigration(`test:${tableName}:invalid`, [
              SQL`CREATE TABLE ${SQLTableReference.from({ databaseSchemaName: eventSchemaName, tableName })} (`,
            ]),
          ],
          evolve: () => SQL`SELECT 1;`,
        }),
      });

      try {
        await assertRejects(consumer.start());
      } finally {
        await consumer.close();
      }

      assertFalse(
        await tableExists(pool.execute, messagesTable.name, eventSchemaName),
      );
    },
  );

  void it(
    'creates no event store schema when a projector with its own migration options fails to migrate its projection',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const projectionSchemaName = schemaName('read_models');
      const tableName = schemaName('product_sales');
      const consumer = postgreSQLEventStoreConsumer<ProductItemAdded>({
        connectionString,
        stopWhen: { noMessagesLeft: true },
        schema: { databaseSchemaName: eventSchemaName },
      });
      consumer.projector({
        processorId: `processor:${uuid()}`,
        projection: postgreSQLRawSQLProjection<ProductItemAdded>({
          name: tableName,
          canHandle: ['ProductItemAdded'],
          migrations: [
            sqlMigration(`test:${tableName}:invalid`, [
              SQL`CREATE TABLE ${SQLTableReference.from({ databaseSchemaName: projectionSchemaName, tableName })} (`,
            ]),
          ],
          evolve: () => SQL`SELECT 1;`,
        }),
        migrationOptions: {
          databaseSchemaName: eventSchemaName,
          projectionsDatabaseSchemaName: projectionSchemaName,
        },
      });

      try {
        await assertRejects(consumer.start());
      } finally {
        await consumer.close();
      }

      assertFalse(
        await tableExists(pool.execute, messagesTable.name, eventSchemaName),
      );
    },
  );

  void it(
    'fails to start the consumer when a projector ensures migrations with its own migration options and its projection is not migrated',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const collectionName = schemaName('shopping_cart_summary');
      const consumer = postgreSQLEventStoreConsumer<ProductItemAdded>({
        connectionString,
        stopWhen: { noMessagesLeft: true },
        schema: { databaseSchemaName: eventSchemaName },
      });
      consumer.projector({
        processorId: `processor:${uuid()}`,
        projection: shoppingCartSummaryProjection(collectionName),
        migrationOptions: {
          databaseSchemaName: eventSchemaName,
          autoMigration: 'EnsureMigrated',
        },
      });

      try {
        await assertRejects(
          consumer.start(),
          (error) =>
            error instanceof PendingMigrationsError &&
            error.pendingMigrations.some(({ name }) =>
              name.includes(collectionName),
            ),
        );
      } finally {
        await consumer.close();
      }

      assertFalse(
        await tableExists(pool.execute, collectionName, eventSchemaName),
      );
    },
  );

  void it(
    'projects events when a projector ensures migrations with its own migration options and its projection is migrated',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const collectionName = schemaName('shopping_cart_summary');
      const projection = shoppingCartSummaryProjection(collectionName);
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
        projections: [{ type: 'async', projection }],
      });

      try {
        await store.schema.migrate();

        const consumer = postgreSQLEventStoreConsumer<ProductItemAdded>({
          connectionString,
          schema: { databaseSchemaName: eventSchemaName },
        });
        consumer.projector({
          processorId: `processor:${uuid()}`,
          projection,
          migrationOptions: {
            databaseSchemaName: eventSchemaName,
            autoMigration: 'EnsureMigrated',
          },
        });

        void consumer.start();
        try {
          await consumer.whenStarted();

          await store.appendToStream(`shopping_cart-${uuid()}`, [
            { type: 'ProductItemAdded', data: { productItem } },
          ]);

          await consumer.whenCaughtUp();
        } finally {
          await consumer.close();
        }

        assertEqual(1, await rowsInTable(eventSchemaName, collectionName));
      } finally {
        await store.close();
      }
    },
  );

  void it(
    "creates the reactor's tables in the event store schema when the event store's consumer starts",
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const tableName = schemaName('sent_emails');
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: {
          autoMigration: 'CreateOrUpdate',
          databaseSchemaName: eventSchemaName,
        },
      });

      try {
        const consumer = store.consumer<ProductItemAdded>({
          stopWhen: { noMessagesLeft: true },
        });
        consumer.reactor({
          processorId: `processor:${uuid()}`,
          schema: { definition: sentEmailsSchema(tableName) },
          eachMessage: () => {},
        });
        try {
          await consumer.start();
        } finally {
          await consumer.close();
        }
      } finally {
        await store.close();
      }

      assertTrue(await tableExists(pool.execute, tableName, eventSchemaName));
      assertFalse(await tableExists(pool.execute, tableName));
    },
  );

  void it(
    "creates the reactor's tables in the event store schema together with it when a consumer created without the store starts",
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const tableName = schemaName('sent_emails');
      const consumer = postgreSQLEventStoreConsumer<ProductItemAdded>({
        connectionString,
        stopWhen: { noMessagesLeft: true },
        schema: { databaseSchemaName: eventSchemaName },
      });
      consumer.reactor({
        processorId: `processor:${uuid()}`,
        schema: { definition: sentEmailsSchema(tableName) },
        eachMessage: () => {},
      });

      try {
        await consumer.start();
      } finally {
        await consumer.close();
      }

      assertTrue(
        await tableExists(pool.execute, messagesTable.name, eventSchemaName),
      );
      assertTrue(await tableExists(pool.execute, tableName, eventSchemaName));
    },
  );

  void it(
    "creates the reactor's tables in the schema that its component names",
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const emailsSchemaName = schemaName('emails');
      const tableName = schemaName('sent_emails');
      const consumer = postgreSQLEventStoreConsumer<ProductItemAdded>({
        connectionString,
        stopWhen: { noMessagesLeft: true },
        schema: { databaseSchemaName: eventSchemaName },
      });
      consumer.reactor({
        processorId: `processor:${uuid()}`,
        schema: {
          definition: sentEmailsSchemaIn(emailsSchemaName, tableName),
        },
        eachMessage: () => {},
      });

      try {
        await consumer.start();
      } finally {
        await consumer.close();
      }

      assertTrue(await tableExists(pool.execute, tableName, emailsSchemaName));
      assertFalse(await tableExists(pool.execute, tableName, eventSchemaName));
    },
  );

  void it(
    "creates the reactor's tables from the migrations the user provided",
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const tableName = schemaName('sent_emails');
      const migrationName = `test:${tableName}:create`;
      const consumer = postgreSQLEventStoreConsumer<ProductItemAdded>({
        connectionString,
        stopWhen: { noMessagesLeft: true },
        schema: { databaseSchemaName: eventSchemaName },
      });
      consumer.reactor({
        processorId: `processor:${uuid()}`,
        migrations: [
          sqlMigration(migrationName, [
            SQL`CREATE TABLE ${SQLTableReference.from({ databaseSchemaName: eventSchemaName, tableName })} (id TEXT PRIMARY KEY)`,
          ]),
        ],
        eachMessage: () => {},
      });

      try {
        await consumer.start();
      } finally {
        await consumer.close();
      }

      assertTrue(await tableExists(pool.execute, tableName, eventSchemaName));
      assertTrue(
        (await migrationNames(eventSchemaName)).includes(migrationName),
      );
    },
  );

  void it(
    'creates no reactor tables when the consumer skips migrations',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const tableName = schemaName('sent_emails');
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
      });

      try {
        await store.schema.migrate();

        const consumer = store.consumer<ProductItemAdded>({
          stopWhen: { noMessagesLeft: true },
          schema: { autoMigration: 'None' },
        });
        consumer.reactor({
          processorId: `processor:${uuid()}`,
          schema: { definition: sentEmailsSchema(tableName) },
          eachMessage: () => {},
        });
        try {
          await consumer.start();
        } finally {
          await consumer.close();
        }
      } finally {
        await store.close();
      }

      assertFalse(await tableExists(pool.execute, tableName, eventSchemaName));
    },
  );

  void it(
    "creates the reactor's tables when the reactor sets its own autoMigration and the event store skips migrations",
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const tableName = schemaName('sent_emails');
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
      });

      try {
        await store.schema.migrate();

        const consumer = store.consumer<ProductItemAdded>({
          stopWhen: { noMessagesLeft: true },
        });
        consumer.reactor({
          processorId: `processor:${uuid()}`,
          schema: { definition: sentEmailsSchema(tableName) },
          migrationOptions: {
            databaseSchemaName: eventSchemaName,
            autoMigration: 'CreateOrUpdate',
          },
          eachMessage: () => {},
        });
        try {
          await consumer.start();
        } finally {
          await consumer.close();
        }
      } finally {
        await store.close();
      }

      assertTrue(await tableExists(pool.execute, tableName, eventSchemaName));
    },
  );

  void it(
    'fails to start the consumer when a reactor ensures migrations and its tables are not migrated',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const tableName = schemaName('sent_emails');
      const migrationName = `test:${tableName}:create`;
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
      });

      try {
        await store.schema.migrate();

        const consumer = store.consumer<ProductItemAdded>({
          stopWhen: { noMessagesLeft: true },
          schema: { autoMigration: 'EnsureMigrated' },
        });
        consumer.reactor({
          processorId: `processor:${uuid()}`,
          migrations: [
            sqlMigration(migrationName, [
              SQL`CREATE TABLE ${SQLTableReference.from({ databaseSchemaName: eventSchemaName, tableName })} (id TEXT PRIMARY KEY)`,
            ]),
          ],
          eachMessage: () => {},
        });
        try {
          await assertRejects(
            consumer.start(),
            (error) =>
              error instanceof PendingMigrationsError &&
              error.pendingMigrations.some(
                ({ name }) => name === migrationName,
              ),
          );
        } finally {
          await consumer.close();
        }
      } finally {
        await store.close();
      }

      assertFalse(await tableExists(pool.execute, tableName, eventSchemaName));
    },
  );

  void it(
    "creates no event store schema when a reactor's tables fail to migrate",
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const tableName = schemaName('sent_emails');
      const consumer = postgreSQLEventStoreConsumer<ProductItemAdded>({
        connectionString,
        stopWhen: { noMessagesLeft: true },
        schema: { databaseSchemaName: eventSchemaName },
      });
      consumer.reactor({
        processorId: `processor:${uuid()}`,
        migrations: [
          sqlMigration(`test:${tableName}:invalid`, [
            SQL`CREATE TABLE ${SQLTableReference.from({ databaseSchemaName: eventSchemaName, tableName })} (`,
          ]),
        ],
        eachMessage: () => {},
      });

      try {
        await assertRejects(consumer.start());
      } finally {
        await consumer.close();
      }

      assertFalse(
        await tableExists(pool.execute, messagesTable.name, eventSchemaName),
      );
    },
  );

  void it(
    "creates the workflow processor's tables in the event store schema together with it when a consumer created without the store starts",
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const tableName = schemaName('group_checkouts');
      const consumer = postgreSQLEventStoreConsumer({
        connectionString,
        stopWhen: { noMessagesLeft: true },
        schema: { databaseSchemaName: eventSchemaName },
      });
      consumer.workflowProcessor<
        GroupCheckoutInput,
        GroupCheckout,
        GroupCheckoutOutput
      >({
        ...workflowProcessorOptions,
        schema: { definition: sentEmailsSchema(tableName) },
      });

      try {
        await consumer.start();
      } finally {
        await consumer.close();
      }

      assertTrue(
        await tableExists(pool.execute, messagesTable.name, eventSchemaName),
      );
      assertTrue(await tableExists(pool.execute, tableName, eventSchemaName));
    },
  );

  void it(
    'creates no workflow processor tables when the consumer skips migrations',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const tableName = schemaName('group_checkouts');
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
      });

      try {
        await store.schema.migrate();

        const consumer = store.consumer({
          stopWhen: { noMessagesLeft: true },
          schema: { autoMigration: 'None' },
        });
        consumer.workflowProcessor<
          GroupCheckoutInput,
          GroupCheckout,
          GroupCheckoutOutput
        >({
          ...workflowProcessorOptions,
          schema: { definition: sentEmailsSchema(tableName) },
        });
        try {
          await consumer.start();
        } finally {
          await consumer.close();
        }
      } finally {
        await store.close();
      }

      assertFalse(await tableExists(pool.execute, tableName, eventSchemaName));
    },
  );

  const dropTableWithMigrations = async (
    databaseSchemaName: string,
    tableName: string,
  ): Promise<void> => {
    await pool.execute.command(
      SQL`DROP TABLE ${SQLTableReference.from({ databaseSchemaName, tableName })}`,
    );
    await pool.execute.command(
      SQL`DELETE FROM ${SQLTableReference.from({ databaseSchemaName, tableName: 'dmb_migrations' })} WHERE name LIKE ${`%${tableName}%`}`,
    );
  };

  const messagesInStream = (
    databaseSchemaName: string,
    streamName: string,
  ): Promise<number> =>
    count(
      pool.execute.query<{ count: number }>(
        SQL`
          SELECT COUNT(*)::integer AS count
          FROM ${tableReference(databaseSchemaName, messagesTable.name)}
          WHERE stream_id = ${streamName}
        `,
      ),
    );

  const migrationNames = (databaseSchemaName: string): Promise<string[]> =>
    mapRows(
      pool.execute.query<{ name: string }>(
        SQL`SELECT name FROM ${SQLTableReference.from({ databaseSchemaName, tableName: 'dmb_migrations' })}`,
      ),
      ({ name }) => name,
    );

  const rowsInTable = (
    databaseSchemaName: string,
    tableName: string,
  ): Promise<number> =>
    count(
      pool.execute.query<{ count: number }>(
        SQL`
          SELECT COUNT(*)::integer AS count
          FROM ${SQLTableReference.from({ databaseSchemaName, tableName })}
        `,
      ),
    );

  void describe.each(pgBouncerConnectionModes)('behind %s', (mode) => {
    void it(
      'isolates event stores and processor locks across custom database schemas on pooled connections',
      withDeadline,
      async () => {
        // Given
        const pooledDatabase = await sharedPostgreSQLDatabase(mode);
        const sharedProcessorId = `shared-proc-${uuid()}`;
        const storeA = getPostgreSQLEventStore({
          driver: pgEventStoreDriver,
          connectionString: pooledDatabase.connectionStringFor({
            applicationName: 'schema-a-client',
          }),
          schema: {
            databaseSchemaName: schemaName('pooled_a'),
            autoMigration: 'CreateOrUpdate',
          },
        });
        const storeB = getPostgreSQLEventStore({
          driver: pgEventStoreDriver,
          connectionString: pooledDatabase.connectionStringFor({
            applicationName: 'schema-b-client',
          }),
          schema: {
            databaseSchemaName: schemaName('pooled_b'),
            autoMigration: 'CreateOrUpdate',
          },
        });
        const consumerA = storeA.consumer<GuestStayEvent>({
          pulling: { pullingFrequencyInMs: 20 },
        });
        const consumerB = storeB.consumer<GuestStayEvent>({
          pulling: { pullingFrequencyInMs: 20 },
        });
        onTestFinished(async () => {
          await Promise.all([
            consumerA.close(),
            consumerB.close(),
            storeA.close(),
            storeB.close(),
          ]);
          await pooledDatabase.close();
        });

        await Promise.all([storeA.schema.migrate(), storeB.schema.migrate()]);
        await Promise.all([
          storeA.appendToStream<GuestStayEvent>('guest-a', [
            { type: 'GuestCheckedIn', data: { guestId: 'from-schema-a' } },
          ]),
          storeB.appendToStream<GuestStayEvent>('guest-b', [
            { type: 'GuestCheckedIn', data: { guestId: 'from-schema-b' } },
          ]),
        ]);

        const seenA: string[] = [];
        const seenB: string[] = [];
        const procA = consumerA.reactor({
          processorId: sharedProcessorId,
          lock: { acquisitionPolicy: { type: 'fail' } },
          eachMessage: (event) => {
            seenA.push(event.data.guestId);
          },
        });
        const procB = consumerB.reactor({
          processorId: sharedProcessorId,
          lock: { acquisitionPolicy: { type: 'fail' } },
          eachMessage: (event) => {
            seenB.push(event.data.guestId);
          },
        });

        // When
        const runA = consumerA.start();
        const runB = consumerB.start();
        await Promise.all([consumerA.whenStarted(), consumerB.whenStarted()]);
        const bothActive = procA.isActive && procB.isActive;

        await Promise.all([consumerA.whenCaughtUp(), consumerB.whenCaughtUp()]);
        await Promise.all([consumerA.stop(), consumerB.stop()]);
        await Promise.all([runA, runB]);

        // Then
        assertTrue(bothActive);
        assertDeepEqual(seenA, ['from-schema-a']);
        assertDeepEqual(seenB, ['from-schema-b']);
      },
    );
  });
});

type GuestCheckedIn = Event<'GuestCheckedIn', { guestId: string }>;

type GuestCheckedOut = Event<'GuestCheckedOut', { guestId: string }>;

type GuestStayEvent = GuestCheckedIn | GuestCheckedOut;

type ShoppingCartSummary = {
  productItemsCount: number;
};

const shoppingCartSummaryProjection = (collectionName: string) =>
  pongoSingleStreamProjection<ShoppingCartSummary, ProductItemAdded>({
    collectionName,
    canHandle: ['ProductItemAdded'],
    evolve: (
      document: ShoppingCartSummary,
      event: ProductItemAdded,
    ): ShoppingCartSummary => ({
      productItemsCount:
        document.productItemsCount + event.data.productItem.quantity,
    }),
    initialState: () => ({ productItemsCount: 0 }),
  });

const sentEmailsTables = (tableName: string) => ({
  sentEmails: table(tableName, {
    columns: {
      id: column('id', Text, { primaryKey: true, notNull: true }),
    },
  }),
});

const sentEmailsSchema = (tableName: string) =>
  dumboSchema.database({ tables: sentEmailsTables(tableName) });

const sentEmailsSchemaIn = (databaseSchemaName: string, tableName: string) =>
  dumboSchema.schema(databaseSchemaName, sentEmailsTables(tableName));

const schemaName = (prefix: string): string =>
  `${prefix}_${uuid().replaceAll('-', '_')}`;
