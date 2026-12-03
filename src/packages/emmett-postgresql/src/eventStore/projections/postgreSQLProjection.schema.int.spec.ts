import {
  count,
  dumbo,
  dumboSchema,
  mapRows,
  PendingMigrationsError,
  schemaComponent,
  SQL,
  sqlMigration,
  SQLTableReference,
} from '@event-driven-io/dumbo';
import { pgDumboDriver, type PgPool } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertRejects,
  assertTrue,
  type Event,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import { pgEventStoreDriver } from '../../pg';
import {
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../../testing/postgreSQLTestDatabase';
import { tableExists } from '../../testing/schemaObjects';
import {
  getPostgreSQLEventStore,
  type PostgresEventStoreOptions,
} from '../postgreSQLEventStore';
import { pongoSingleStreamProjection } from './pongo';
import {
  isPostgreSQLProjectionWithSchema,
  postgreSQLRawSQLProjection,
} from './postgreSQLProjection';

const withDeadline = { timeout: 30000 };

const { column, table } = dumboSchema;
const { Integer, Text } = SQL.column.type;

void describe('PostgreSQL projection schema', () => {
  let database: PostgreSQLTestDatabase;
  let connectionString: string;
  let pool: PgPool;

  beforeAll(async () => {
    database = await sharedPostgreSQLDatabase();
    connectionString = database.connectionString;
    pool = dumbo({ driver: pgDumboDriver, connectionString });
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
    'populates a country codes table defined by an additional schema component',
    withDeadline,
    async () => {
      const countryCodes = table('country_codes', {
        columns: {
          code: column('code', Text, { primaryKey: true }),
          name: column('name', Text),
        },
      });
      // #region postgresql-schema-components
      const eventStore = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString,
        schema: {
          autoMigration: 'None',
          components: [countryCodes],
          migrations: [
            sqlMigration('country_codes:initial_data', [
              SQL`INSERT INTO country_codes (code, name) VALUES ('PL', 'Poland'), ('DE', 'Germany')`,
            ]),
          ],
        },
      });
      // #endregion postgresql-schema-components

      try {
        await eventStore.schema.migrate();
        assertDeepEqual(
          [
            { code: 'DE', name: 'Germany' },
            { code: 'PL', name: 'Poland' },
          ],
          (
            await pool.execute.query<{ code: string; name: string }>(
              SQL`SELECT code, name FROM country_codes ORDER BY code`,
            )
          ).rows,
        );
      } finally {
        await eventStore.close();
      }
    },
  );

  void it(
    'creates the Pongo collection of an async projection when the user migrates the event store schema',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const collectionName = schemaName('shopping_cart_summary');
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
        projections: [
          { type: 'async', projection: shoppingCartProjection(collectionName) },
        ],
      });

      try {
        await store.schema.migrate();

        assertTrue(
          await tableExists(pool.execute, collectionName, eventSchemaName),
        );
      } finally {
        await store.close();
      }
    },
  );

  void it(
    'migrates the schema on the next call after a failed migration',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const collectionName = schemaName('shopping_cart_summary');
      const failure = new Error('Transient failure');
      let attempts = 0;
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
        projections: [
          { type: 'async', projection: shoppingCartProjection(collectionName) },
        ],
        hooks: {
          onBeforeSchemaCreated: () => {
            attempts++;
            if (attempts === 1) throw failure;
          },
        },
      });

      try {
        await assertRejects(store.schema.migrate(), failure);

        await store.schema.migrate();

        assertTrue(
          await tableExists(pool.execute, collectionName, eventSchemaName),
        );
      } finally {
        await store.close();
      }
    },
  );

  void it(
    'creates the raw SQL projection table from the migrations the user provided',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const tableName = schemaName('product_sales');
      const migrationName = `test:${tableName}:create`;
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
        projections: [
          {
            type: 'inline',
            projection: postgreSQLRawSQLProjection<ProductItemAdded>({
              name: tableName,
              canHandle: ['ProductItemAdded'],
              migrations: [
                sqlMigration(migrationName, [
                  SQL`CREATE TABLE ${SQLTableReference.from({ databaseSchemaName: eventSchemaName, tableName })} (id TEXT PRIMARY KEY)`,
                ]),
              ],
              evolve: () => SQL`SELECT 1;`,
            }),
          },
        ],
      });

      try {
        await store.schema.migrate();

        assertTrue(await tableExists(pool.execute, tableName, eventSchemaName));
        assertTrue(
          (await migrationNames(eventSchemaName)).includes(migrationName),
        );
      } finally {
        await store.close();
      }
    },
  );

  void it(
    'creates the raw SQL projection tables from the schema the user provided',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const projectionSchemaName = schemaName('read_models');
      const salesTableName = schemaName('product_sales');
      const totalsTableName = schemaName('product_totals');
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
        projections: [
          {
            type: 'inline',
            projection: postgreSQLRawSQLProjection<ProductItemAdded>({
              name: salesTableName,
              canHandle: ['ProductItemAdded'],
              schema: {
                definition: dumboSchema.schema(projectionSchemaName, {
                  sales: table(salesTableName, {
                    columns: {
                      productId: column('product_id', Text, {
                        primaryKey: true,
                        notNull: true,
                      }),
                      totalAmount: column('total_amount', Integer),
                    },
                  }),
                  totals: table(totalsTableName, {
                    columns: {
                      productId: column('product_id', Text, {
                        primaryKey: true,
                        notNull: true,
                      }),
                    },
                  }),
                }),
              },
              evolve: () => SQL`SELECT 1;`,
            }),
          },
        ],
      });

      try {
        await store.schema.migrate();

        assertTrue(
          await tableExists(pool.execute, salesTableName, projectionSchemaName),
        );
        assertTrue(
          await tableExists(
            pool.execute,
            totalsTableName,
            projectionSchemaName,
          ),
        );
      } finally {
        await store.close();
      }
    },
  );

  void it(
    'creates the raw SQL projection tables in the projections schema when the user provides a database component',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const projectionSchemaName = schemaName('read_models');
      const salesTableName = schemaName('product_sales');
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString,
        schema: {
          autoMigration: 'None',
          databaseSchemaName: eventSchemaName,
          projectionsDatabaseSchemaName: projectionSchemaName,
        },
        projections: [
          {
            type: 'inline',
            projection: postgreSQLRawSQLProjection<ProductItemAdded>({
              name: salesTableName,
              canHandle: ['ProductItemAdded'],
              schema: {
                definition: dumboSchema.database({
                  tables: {
                    sales: table(salesTableName, {
                      columns: {
                        productId: column('product_id', Text, {
                          primaryKey: true,
                          notNull: true,
                        }),
                      },
                    }),
                  },
                }),
              },
              evolve: () => SQL`SELECT 1;`,
            }),
          },
        ],
      });

      try {
        await store.schema.migrate();

        assertTrue(
          await tableExists(pool.execute, salesTableName, projectionSchemaName),
        );
        assertFalse(
          await tableExists(pool.execute, salesTableName, eventSchemaName),
        );
      } finally {
        await store.close();
      }
    },
  );

  void it(
    'rejects migrating when the user changes the SQL returned by init after it was applied',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const tableName = schemaName('product_sales');
      const storeWith = (columns: SQL) =>
        getPostgreSQLEventStore({
          driver: pgEventStoreDriver,
          connectionString,
          schema: {
            autoMigration: 'None',
            databaseSchemaName: eventSchemaName,
          },
          projections: [
            {
              type: 'inline',
              projection: postgreSQLRawSQLProjection<ProductItemAdded>({
                name: tableName,
                canHandle: ['ProductItemAdded'],
                init: () =>
                  SQL`CREATE TABLE IF NOT EXISTS ${SQLTableReference.from({ databaseSchemaName: eventSchemaName, tableName })} (${columns})`,
                evolve: () => SQL`SELECT 1;`,
              }),
            },
          ],
        });

      const migrated = storeWith(SQL`id TEXT PRIMARY KEY`);
      try {
        await migrated.schema.migrate();
      } finally {
        await migrated.close();
      }

      const changed = storeWith(SQL`id TEXT PRIMARY KEY, total INT`);
      try {
        await assertRejects(changed.schema.migrate(), (error: Error) =>
          error.message.includes('Migration hash mismatch'),
        );
      } finally {
        await changed.close();
      }
    },
  );

  void it(
    'migrates when the user changes the SQL returned by init after it was applied and overrides migration hashes',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const tableName = schemaName('product_sales');
      const storeWith = (columns: SQL) =>
        getPostgreSQLEventStore({
          driver: pgEventStoreDriver,
          connectionString,
          schema: {
            autoMigration: 'None',
            databaseSchemaName: eventSchemaName,
          },
          projections: [
            {
              type: 'inline',
              projection: postgreSQLRawSQLProjection<ProductItemAdded>({
                name: tableName,
                canHandle: ['ProductItemAdded'],
                init: () =>
                  SQL`CREATE TABLE IF NOT EXISTS ${SQLTableReference.from({ databaseSchemaName: eventSchemaName, tableName })} (${columns})`,
                evolve: () => SQL`SELECT 1;`,
              }),
            },
          ],
        });

      const migrated = storeWith(SQL`id TEXT PRIMARY KEY`);
      try {
        await migrated.schema.migrate();
      } finally {
        await migrated.close();
      }

      const overridden = storeWith(SQL`id TEXT PRIMARY KEY, total INT`);
      try {
        await overridden.schema.migrate({ overrideMigrationHashes: true });
      } finally {
        await overridden.close();
      }

      const changed = storeWith(SQL`id TEXT PRIMARY KEY, total INT`);
      try {
        await changed.schema.migrate();
      } finally {
        await changed.close();
      }
    },
  );

  void it(
    'rejects appending events when projection migrations are pending and the store ensures migrations',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const collectionName = schemaName('shopping_cart_summary');
      const provisioning = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
      });
      try {
        await provisioning.schema.migrate();
      } finally {
        await provisioning.close();
      }

      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString,
        schema: {
          autoMigration: 'EnsureMigrated',
          databaseSchemaName: eventSchemaName,
        },
        projections: [
          {
            type: 'inline',
            projection: shoppingCartProjection(collectionName),
          },
        ],
      });

      try {
        await assertRejects(
          store.appendToStream(`shopping_cart-${uuid()}`, [
            { type: 'ProductItemAdded', data: { quantity: 1 } },
          ]),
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
    'describes the projection tables in the projection and event store schema SQL',
    withDeadline,
    async () => {
      const eventSchemaName = schemaName('events');
      const collectionName = schemaName('shopping_cart_summary');
      const projection = shoppingCartProjection(collectionName);
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString,
        schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
        projections: [{ type: 'async', projection }],
      });

      try {
        assertTrue(isPostgreSQLProjectionWithSchema(projection));
        assertTrue(projection.schema.sql().includes(collectionName));
        assertFalse(projection.schema.sql().includes(eventSchemaName));
        assertTrue(
          projection.schema
            .withDatabaseSchemaName(eventSchemaName)
            .sql()
            .includes(eventSchemaName),
        );
        assertTrue(store.schema.sql().includes(collectionName));
        assertTrue(store.schema.sql().includes('emt_messages'));
      } finally {
        await store.close();
      }
    },
  );

  void describe('custom event store migrations', () => {
    let eventSchemaName: string;
    beforeEach(() => {
      eventSchemaName = schemaName('custom_events');
    });
    const eventStore = (
      options: Pick<PostgresEventStoreOptions, 'schema' | 'projections'>,
    ) =>
      getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString,
        ...options,
        schema: { ...options.schema, databaseSchemaName: eventSchemaName },
      });
    const reference = (tableName: string) =>
      SQLTableReference.from({
        databaseSchemaName: eventSchemaName,
        tableName,
      });
    const settingsTable = () => reference('app_settings');
    const messagesTable = () => reference('emt_messages');
    const projectionTable = () => reference('custom_projection');
    const dependencyTable = () =>
      SQL.identifier(`app_dependency_${eventSchemaName}`);
    const settingsExist = () =>
      tableExists(pool.execute, 'app_settings', eventSchemaName);

    void it(
      'applies custom migrations after the event store and projection tables and skips them after reopening',
      withDeadline,
      async () => {
        const migration = sqlMigration('app:settings:create', [
          SQL`CREATE TABLE ${settingsTable()} (id TEXT PRIMARY KEY, value TEXT)`,
          SQL`INSERT INTO ${settingsTable()} (id, value) SELECT 'initial', 'ready' WHERE (SELECT COUNT(*) FROM ${messagesTable()}) = 0 AND (SELECT COUNT(*) FROM ${projectionTable()}) = 0`,
        ]);
        const projection = postgreSQLRawSQLProjection<ProductItemAdded>({
          name: 'custom_projection',
          canHandle: ['ProductItemAdded'],
          migrations: [
            sqlMigration('app:projection:create', [
              SQL`CREATE TABLE ${projectionTable()} (id TEXT PRIMARY KEY)`,
            ]),
          ],
          evolve: () => SQL`SELECT 1`,
        });
        const first = eventStore({
          schema: { autoMigration: 'None', migrations: [migration] },
          projections: [{ type: 'inline', projection }],
        });
        try {
          const result = await first.schema.migrate();
          assertEqual('app:settings:create', result.applied.at(-1)?.name);
        } finally {
          await first.close();
        }

        const next = sqlMigration('app:settings:next', [
          SQL`INSERT INTO ${settingsTable()} (id, value) VALUES ('next', 'ready')`,
        ]);
        const reopened = eventStore({
          schema: { autoMigration: 'None', migrations: [migration, next] },
        });
        try {
          const result = await reopened.schema.migrate();
          assertEqual(1, result.applied.length);
          assertEqual(next.name, result.applied[0]?.name);
          assertTrue(
            result.skipped.some(({ name }) => name === migration.name),
          );
          await reopened.schema.ensureMigrated();
          assertEqual(
            2,
            await count(
              pool.execute.query<{ count: number }>(
                SQL`SELECT COUNT(*) AS count FROM ${settingsTable()}`,
              ),
            ),
          );
        } finally {
          await reopened.close();
        }
      },
    );

    void it.each(['CreateOrUpdate', 'EnsureMigrated', 'None'] as const)(
      'handles pending custom migrations on the first read with %s',
      withDeadline,
      async (autoMigration) => {
        const provisioningStore = eventStore({
          schema: { autoMigration: 'None' },
        });
        try {
          await provisioningStore.schema.migrate();
        } finally {
          await provisioningStore.close();
        }
        const store = eventStore({
          schema: { autoMigration, migrations: [createSettings()] },
        });
        try {
          if (autoMigration === 'EnsureMigrated') {
            await assertRejects(
              store.readStream('missing'),
              isCustomMigrationPending,
            );
          } else {
            await store.readStream('missing');
          }
          assertEqual(
            autoMigration === 'CreateOrUpdate',
            await settingsExist(),
          );
        } finally {
          await store.close();
        }
      },
    );

    void it(
      'lists pending custom migrations in a diff dry run and applies them afterwards',
      withDeadline,
      async () => {
        const migration = createSettings();
        const store = eventStore({
          schema: { autoMigration: 'None', migrations: [migration] },
        });
        try {
          const pending = await store.schema.migrate({ dryRun: 'diff' });
          assertTrue(
            pending.applied.some(({ name }) => name === migration.name),
          );
          assertFalse(await settingsExist());
          await assertRejects(
            store.schema.ensureMigrated(),
            isCustomMigrationPending,
          );
          await store.schema.migrate();
          await store.schema.ensureMigrated();
          assertTrue(await settingsExist());
        } finally {
          await store.close();
        }
      },
    );

    void it(
      'rejects changing an already applied custom migration',
      withDeadline,
      async () => {
        const migration = createSettings();
        const first = eventStore({
          schema: { autoMigration: 'None', migrations: [migration] },
        });
        try {
          await first.schema.migrate();
        } finally {
          await first.close();
        }
        const store = eventStore({
          schema: {
            autoMigration: 'None',
            migrations: [
              sqlMigration(migration.name, [
                SQL`CREATE TABLE ${settingsTable()} (id INTEGER PRIMARY KEY)`,
              ]),
            ],
          },
        });
        try {
          await assertRejects(
            store.schema.migrate(),
            (error) =>
              error instanceof Error &&
              error.message.includes('Migration hash mismatch'),
          );
        } finally {
          await store.close();
        }
      },
    );

    void it(
      'retries a failed custom migration without retaining its partial changes',
      withDeadline,
      async () => {
        const store = eventStore({
          schema: {
            autoMigration: 'None',
            migrations: [
              sqlMigration('app:settings:create', [
                SQL`CREATE TABLE ${settingsTable()} (id TEXT PRIMARY KEY, value TEXT)`,
                SQL`INSERT INTO ${settingsTable()} (id) SELECT id FROM ${dependencyTable()}`,
              ]),
            ],
          },
        });
        try {
          await assertRejects(
            store.schema.migrate(),
            (error) =>
              error instanceof Error &&
              error.message.includes('app_dependency'),
          );
          assertFalse(await settingsExist());
          await pool.execute.command(
            SQL`CREATE TABLE ${dependencyTable()} (id TEXT PRIMARY KEY)`,
          );
          const result = await store.schema.migrate();
          assertTrue(
            result.applied.some(({ name }) => name === 'app:settings:create'),
          );
          assertTrue(await settingsExist());
        } finally {
          await store.close();
        }
      },
    );

    void it.each([
      undefined,
      'CreateOrUpdate',
      'EnsureMigrated',
      'None',
    ] as const)(
      'inherits custom migrations when a consumer starts with %s',
      withDeadline,
      async (autoMigration) => {
        const provisioningStore = eventStore({
          schema: { autoMigration: 'None' },
        });
        try {
          await provisioningStore.schema.migrate();
        } finally {
          await provisioningStore.close();
        }
        const store = eventStore({
          schema: { migrations: [createSettings()] },
        });
        const consumer = store.consumer({
          stopWhen: { noMessagesLeft: true },
          schema: { autoMigration },
        });
        consumer.reactor<ProductItemAdded>({
          processorId: 'custom-migrations',
          eachMessage: () => {},
        });
        try {
          if (autoMigration === 'EnsureMigrated') {
            await assertRejects(consumer.start(), isCustomMigrationPending);
          } else {
            await consumer.start();
          }
          assertEqual(
            autoMigration === undefined || autoMigration === 'CreateOrUpdate',
            await settingsExist(),
          );
        } finally {
          await consumer.close();
          await store.close();
        }
      },
    );

    void it(
      'migrates nested schema components in order before custom SQL and skips them after reopening',
      withDeadline,
      async () => {
        const applicationSchemaName = schemaName('application');
        const applicationTable = SQLTableReference.from({
          databaseSchemaName: applicationSchemaName,
          tableName: 'settings',
        });
        const application = dumboSchema.schema(applicationSchemaName, {
          settings: table('settings', {
            columns: {
              id: column('id', Text, { primaryKey: true }),
              value: column('value', Text),
            },
          }),
        });
        const seed = sqlMigration('app:components:seed', [
          SQL`INSERT INTO ${applicationTable} (id, value) SELECT 'initial', 'ready' WHERE (SELECT COUNT(*) FROM ${messagesTable()}) = 0 AND (SELECT COUNT(*) FROM ${projectionTable()}) = 0`,
        ]);
        const components = Object.freeze([
          schemaComponent('app:parent', { components: [application] }),
          schemaComponent('app:seed', { migrations: () => [seed] }),
        ]);
        const migration = sqlMigration('app:components:finish', [
          SQL`UPDATE ${applicationTable} SET value = 'finished' WHERE id = 'initial'`,
        ]);
        const projection = postgreSQLRawSQLProjection<ProductItemAdded>({
          name: 'custom_projection',
          canHandle: ['ProductItemAdded'],
          migrations: [
            sqlMigration('app:projection:create', [
              SQL`CREATE TABLE ${projectionTable()} (id TEXT PRIMARY KEY)`,
            ]),
          ],
          evolve: () => SQL`SELECT 1`,
        });
        const options = {
          schema: {
            autoMigration: 'None' as const,
            components,
            migrations: [migration],
          },
          projections: [{ type: 'inline' as const, projection }],
        };
        const store = eventStore(options);
        try {
          const pending = await store.schema.migrate({ dryRun: 'diff' });
          assertTrue(pending.applied.some(({ name }) => name === seed.name));
          assertFalse(
            await tableExists(pool.execute, 'settings', applicationSchemaName),
          );
          await assertRejects(
            store.schema.ensureMigrated(),
            (error) =>
              error instanceof PendingMigrationsError &&
              error.pendingMigrations.some(({ name }) => name === seed.name),
          );
          await store.schema.migrate();
          await store.schema.ensureMigrated();
          assertEqual(
            'finished',
            (
              await pool.execute.query<{ value: string }>(
                SQL`SELECT value FROM ${applicationTable} WHERE id = 'initial'`,
              )
            ).rows[0]?.value,
          );
        } finally {
          await store.close();
        }
        const reopened = eventStore(options);
        try {
          const result = await reopened.schema.migrate();
          assertEqual(0, result.applied.length);
          assertTrue(result.skipped.some(({ name }) => name === seed.name));
          assertTrue(
            await tableExists(pool.execute, 'settings', applicationSchemaName),
          );
        } finally {
          await reopened.close();
        }
      },
    );

    void it.each(['CreateOrUpdate', 'EnsureMigrated', 'None'] as const)(
      'handles pending schema components on the first read with %s',
      withDeadline,
      async (autoMigration) => {
        const provisioningStore = eventStore({
          schema: { autoMigration: 'None' },
        });
        try {
          await provisioningStore.schema.migrate();
        } finally {
          await provisioningStore.close();
        }
        const store = eventStore({
          schema: {
            autoMigration,
            components: [
              schemaComponent('app:settings', {
                migrations: () => [createSettings()],
              }),
            ],
          },
        });
        try {
          if (autoMigration === 'EnsureMigrated') {
            await assertRejects(
              store.readStream('missing'),
              isCustomMigrationPending,
            );
          } else {
            await store.readStream('missing');
          }
          assertEqual(
            autoMigration === 'CreateOrUpdate',
            await settingsExist(),
          );
        } finally {
          await store.close();
        }
      },
    );

    void it.each([
      undefined,
      'CreateOrUpdate',
      'EnsureMigrated',
      'None',
    ] as const)(
      'inherits schema components when a consumer starts with %s',
      withDeadline,
      async (autoMigration) => {
        const provisioningStore = eventStore({
          schema: { autoMigration: 'None' },
        });
        try {
          await provisioningStore.schema.migrate();
        } finally {
          await provisioningStore.close();
        }
        const store = eventStore({
          schema: {
            components: [
              schemaComponent('app:settings', {
                migrations: () => [createSettings()],
              }),
            ],
          },
        });
        const consumer = store.consumer({
          stopWhen: { noMessagesLeft: true },
          schema: { autoMigration },
        });
        consumer.reactor<ProductItemAdded>({
          processorId: 'custom-components',
          eachMessage: () => {},
        });
        try {
          if (autoMigration === 'EnsureMigrated') {
            await assertRejects(consumer.start(), isCustomMigrationPending);
          } else {
            await consumer.start();
          }
          assertEqual(
            autoMigration === undefined || autoMigration === 'CreateOrUpdate',
            await settingsExist(),
          );
        } finally {
          await consumer.close();
          await store.close();
        }
      },
    );

    const createSettings = () =>
      sqlMigration('app:settings:create', [
        SQL`CREATE TABLE ${settingsTable()} (id TEXT PRIMARY KEY, value TEXT)`,
      ]);
    const isCustomMigrationPending = (error: unknown) =>
      error instanceof PendingMigrationsError &&
      error.pendingMigrations.some(
        ({ name }) => name === 'app:settings:create',
      );
  });

  const migrationNames = (databaseSchemaName: string): Promise<string[]> =>
    mapRows(
      pool.execute.query<{ name: string }>(
        SQL`SELECT name FROM ${SQLTableReference.from({ databaseSchemaName, tableName: 'dmb_migrations' })}`,
      ),
      ({ name }) => name,
    );
});

type ProductItemAdded = Event<'ProductItemAdded', { quantity: number }>;

type ShoppingCartSummary = {
  productItemsCount: number;
};

const shoppingCartProjection = (collectionName: string) =>
  pongoSingleStreamProjection<ShoppingCartSummary, ProductItemAdded>({
    collectionName,
    canHandle: ['ProductItemAdded'],
    evolve: (document: ShoppingCartSummary, event: ProductItemAdded) => ({
      productItemsCount: document.productItemsCount + event.data.quantity,
    }),
    initialState: () => ({ productItemsCount: 0 }),
  });

const schemaName = (prefix: string): string =>
  `${prefix}_${uuid().replaceAll('-', '_')}`;
