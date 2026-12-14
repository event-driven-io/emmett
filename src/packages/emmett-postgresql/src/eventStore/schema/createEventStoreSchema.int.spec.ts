import {
  count,
  dumbo,
  PendingMigrationsError,
  SQL,
  SQLTableReference,
} from '@event-driven-io/dumbo';
import { pgDumboDriver, type PgPool } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertThrowsAsync,
  assertTrue,
  type Event,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, it, onTestFinished } from 'vitest';
import {
  countAdvisoryLocks,
  pgBouncerConnectionModes,
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../../testing/postgreSQLTestDatabase';
import {
  functionExists,
  schemaExists,
  tableExists,
} from '../../testing/schemaObjects';
import { getPostgreSQLEventStore } from '../postgreSQLEventStore';
import { createEventStoreSchema } from '../schema';
import type { EventStoreDatabaseSchemaOptions } from './eventStoreDatabaseSchema';
import {
  migration_1_0_0_processorLockFencingFor,
  schemaMigrationFor,
} from './migrations';
import {
  migration_0_43_0_addMessageTimestampsAppendFor,
  migration_0_43_0_addNumericSchemaVersionAppendFor,
  migration_0_43_0_enforceStreamExistenceFor,
} from './migrations/0_43_0/0_43_0.migration';
import { pgEventStoreDriver } from '../../pg';

type ProductItemAdded = Event<
  'ProductItemAdded',
  {
    productItem: {
      productId: string;
      quantity: number;
      price: number;
    };
  }
>;

void describe('createEventStoreSchema', () => {
  let database: PostgreSQLTestDatabase;
  let pool: PgPool;

  beforeAll(async () => {
    database = await sharedPostgreSQLDatabase();
    const connectionString = database.connectionString;
    pool = dumbo({
      driver: pgDumboDriver,
      connectionString,
      transactionOptions: {
        allowNestedTransactions: true,
      },
    });
    await createEventStoreSchema({ pool });
  });

  afterAll(async () => {
    try {
      await pool?.close();
      await database?.close();
    } catch (error) {
      console.log(error);
    }
  });

  void describe('creates tables', () => {
    void it('creates the streams table', async () => {
      assertTrue(await tableExists(pool.execute, 'emt_streams'));
    });

    void it('creates the events table', async () => {
      assertTrue(await tableExists(pool.execute, 'emt_messages'));
    });

    void it('creates the processors table', async () => {
      assertTrue(await tableExists(pool.execute, 'emt_processors'));
    });

    void it('creates the events default partition', async () => {
      assertTrue(await tableExists(pool.execute, 'emt_messages_emt_default'));
    });

    void it('creates the events secondary level active partition', async () => {
      assertTrue(
        await tableExists(pool.execute, 'emt_messages_emt_default_active'),
      );
    });

    void it('creates the events secondary level archived partition', async () => {
      assertTrue(
        await tableExists(pool.execute, 'emt_messages_emt_default_archived'),
      );
    });
  });

  void describe('creates functions', () => {
    void it('creates the append_event function', async () => {
      assertTrue(await functionExists(pool.execute, 'emt_append_to_stream'));
    });

    void it('creates the append function with numeric schema versions', async () => {
      assertTrue(
        await functionExists(pool.execute, 'emt_append_to_stream_v_0_43_0'),
      );
    });

    void it('creates the emt_add_partition function', async () => {
      assertTrue(await functionExists(pool.execute, 'emt_add_partition'));
    });

    void it('creates the v2 processor lock and checkpoint functions', async () => {
      const storeV2 = await functionExists(
        pool.execute,
        'store_processor_checkpoint_v2',
      );
      const acquireV2 = await functionExists(
        pool.execute,
        'emt_try_acquire_processor_lock_v2',
      );
      const releaseV2 = await functionExists(
        pool.execute,
        'emt_release_processor_lock_v2',
      );
      assertTrue(storeV2);
      assertTrue(acquireV2);
      assertTrue(releaseV2);
    });

    void it('does not create the add_module function', async () => {
      assertFalse(await functionExists(pool.execute, 'add_module'));
    });

    void it('does not create the add_tenant function', async () => {
      assertFalse(await functionExists(pool.execute, 'add_tenant'));
    });

    void it('does not create the add_module_for_all_tenants function', async () => {
      assertFalse(
        await functionExists(pool.execute, 'add_module_for_all_tenants'),
      );
    });

    void it('does not create the add_tenant_for_all_modules function', async () => {
      assertFalse(
        await functionExists(pool.execute, 'add_tenant_for_all_modules'),
      );
    });
  });

  // void it('allows adding a module', async () => {
  //   await pool.execute.query(rawSql(`SELECT add_module('test_module')`));

  //   const res = await exists(
  //     pool.execute.query(
  //       rawSql(`
  //     SELECT EXISTS (
  //       SELECT FROM pg_tables
  //       WHERE tablename = 'emt_messages_test_module__global'
  //     ) AS exists;
  //   `),
  //     ),
  //   );

  //   assertTrue(res, 'Module partition was not created');
  // });

  // void it('should allow adding a tenant', async () => {
  //   await pool.execute.query(
  //     rawSql(`SELECT add_tenant('test_module', 'test_tenant')`),
  //   );

  //   const res = await exists(
  //     pool.execute.query(
  //       rawSql(`
  //         SELECT EXISTS (
  //           SELECT FROM pg_tables
  //           WHERE tablename = 'emt_messages_test_module__test_tenant'
  //         ) AS exists;`),
  //     ),
  //   );

  //   assertTrue(res, 'Tenant partition was not created');
  // });

  // void it('should allow adding a module for all tenants', async () => {
  //   await createEventStoreSchema(pool);

  //   await pool.query(`INSERT INTO emt_messages (stream_id, stream_position, partition, message_data, message_metadata, message_schema_version, message_type, message_id, transaction_id)
  //                     VALUES ('test_stream', 0, 'global__global', '{}', '{}', '1.0', 'test', '${uuid()}', pg_current_xact_id())`);

  //   await pool.query(`SELECT add_module_for_all_tenants('new_module')`);

  //   const res = await pool.query(`
  //     SELECT EXISTS (
  //       SELECT FROM pg_tables
  //       WHERE tablename = 'emt_messages_new_module__existing_tenant'
  //     ) AS exists;
  //   `);

  //   assert.strictEqual(
  //     // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
  //     res.rows[0].exists,
  //     true,
  //     'Module for all tenants was not created',
  //   );
  // });

  // void it('should allow adding a tenant for all modules', async () => {
  //   await createEventStoreSchema(pool);

  //   await pool.query(`INSERT INTO emt_messages (stream_id, stream_position, partition, message_data, message_metadata, message_schema_version, message_type, message_id, transaction_id)
  //                     VALUES ('test_stream', 0, '${emmettPrefix}:partition:existing_module:existing_tenant', '{}', '{}', '1.0', 'test', '${uuid()}', 0)`);

  //   await pool.query(`SELECT add_tenant_for_all_modules('new_tenant')`);

  //   const res = await pool.query(`
  //     SELECT EXISTS (
  //       SELECT FROM pg_tables
  //       WHERE tablename = 'emt_messages_existing_module_new_tenant'
  //     ) AS exists;
  //   `);

  //   assert.strictEqual(
  //     // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
  //     res.rows[0].exists,
  //     true,
  //     'Tenant for all modules was not created',
  //   );
  // });
});

void describe('createEventStoreSchema with configured database schemas', () => {
  let database: PostgreSQLTestDatabase;
  let pool: PgPool;
  let connectionString: string;

  beforeAll(async () => {
    database = await sharedPostgreSQLDatabase();
    connectionString = database.connectionString;
    pool = dumbo({
      driver: pgDumboDriver,
      connectionString,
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

  void it('creates the event store objects in the schema configured by the user', async () => {
    await createEventStoreSchema({
      pool,
      schema: {
        databaseSchemaName: 'events',
      },
    });

    assertTrue(await schemaExists(pool.execute, 'events'));
    assertTrue(await tableExists(pool.execute, 'emt_streams', 'events'));
    assertTrue(await tableExists(pool.execute, 'emt_messages', 'events'));
    assertTrue(
      await tableExists(pool.execute, 'emt_messages_emt_default', 'events'),
    );
    assertTrue(
      await tableExists(
        pool.execute,
        'emt_messages_emt_default_active',
        'events',
      ),
    );
    assertTrue(await tableExists(pool.execute, 'dmb_migrations', 'events'));
    assertTrue(
      await functionExists(pool.execute, 'emt_append_to_stream', 'events'),
    );
    assertTrue(
      await functionExists(
        pool.execute,
        'emt_append_to_stream_v_0_43_0',
        'events',
      ),
    );
    assertTrue(
      await functionExists(pool.execute, 'emt_add_partition', 'events'),
    );
    assertTrue(
      await functionExists(
        pool.execute,
        'store_processor_checkpoint_v2',
        'events',
      ),
    );
    assertTrue(
      await functionExists(
        pool.execute,
        'emt_try_acquire_processor_lock_v2',
        'events',
      ),
    );
    assertTrue(
      await functionExists(
        pool.execute,
        'emt_release_processor_lock_v2',
        'events',
      ),
    );

    assertFalse(await tableExists(pool.execute, 'emt_streams', 'public'));
    assertFalse(await tableExists(pool.execute, 'dmb_migrations', 'public'));
    assertFalse(
      await functionExists(pool.execute, 'emt_append_to_stream', 'public'),
    );
  });

  void it('uses the migration table schema and name configured by the user', async () => {
    await createEventStoreSchema({
      pool,
      schema: {
        databaseSchemaName: 'store',
        migrationTable: {
          schemaName: 'infrastructure',
          tableName: 'emmett_migrations',
        },
      },
    });

    assertTrue(await schemaExists(pool.execute, 'store'));
    assertTrue(await schemaExists(pool.execute, 'infrastructure'));
    assertTrue(await tableExists(pool.execute, 'emt_streams', 'store'));
    assertTrue(
      await tableExists(pool.execute, 'emmett_migrations', 'infrastructure'),
    );

    assertFalse(await tableExists(pool.execute, 'dmb_migrations', 'store'));
    assertFalse(await tableExists(pool.execute, 'emmett_migrations', 'public'));
  });

  for (const dryRun of ['transactional', 'diff'] as const) {
    void it(`applies the configured migration after the user dry-runs it first with ${dryRun} dry run`, async () => {
      const schemaOptions = {
        databaseSchemaName: schemaName('events'),
        migrationTable: {
          schemaName: schemaName('infrastructure'),
          tableName: schemaName('emmett_migrations'),
        },
      } satisfies EventStoreDatabaseSchemaOptions;
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: {
          autoMigration: 'None',
          ...schemaOptions,
        },
      });

      try {
        const dryRunResult = await store.schema.migrate({ dryRun });

        assertDeepEqual(dryRunResult.applied, [
          migration_0_43_0_enforceStreamExistenceFor(schemaOptions),
          migration_0_43_0_addNumericSchemaVersionAppendFor(schemaOptions),
          migration_0_43_0_addMessageTimestampsAppendFor(schemaOptions),
          migration_1_0_0_processorLockFencingFor(schemaOptions),
          schemaMigrationFor(schemaOptions),
        ]);
        assertFalse(
          await schemaExists(pool.execute, schemaOptions.databaseSchemaName),
        );
        assertFalse(
          await schemaExists(
            pool.execute,
            schemaOptions.migrationTable.schemaName,
          ),
        );

        const actualMigration = await store.schema.migrate();

        assertDeepEqual(actualMigration.applied, [
          migration_0_43_0_enforceStreamExistenceFor(schemaOptions),
          migration_0_43_0_addNumericSchemaVersionAppendFor(schemaOptions),
          migration_0_43_0_addMessageTimestampsAppendFor(schemaOptions),
          migration_1_0_0_processorLockFencingFor(schemaOptions),
          schemaMigrationFor(schemaOptions),
        ]);
        assertTrue(
          await schemaExists(pool.execute, schemaOptions.databaseSchemaName),
        );
        assertEqual(
          1,
          await migrationRows({
            schemaName: schemaOptions.migrationTable.schemaName,
            tableName: schemaOptions.migrationTable.tableName,
            migrationName: schemaMigrationFor(schemaOptions).name,
          }),
        );
      } finally {
        await store.close();
      }
    });
  }

  void it('rolls back changes made by schema hooks when the user runs a transactional dry run', async () => {
    const eventSchemaName = schemaName('events');
    const beforeHookTable = schemaName('before_hook_table');
    const afterHookTable = schemaName('after_hook_table');
    const store = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: connectionString,
      schema: { autoMigration: 'None', databaseSchemaName: eventSchemaName },
      hooks: {
        onBeforeSchemaCreated: async (context) => {
          await context.execute.command(
            SQL`CREATE TABLE ${SQL.identifier(beforeHookTable)} (id INTEGER)`,
          );
        },
        onAfterSchemaCreated: async (context) => {
          await context.execute.command(
            SQL`CREATE TABLE ${SQL.identifier(afterHookTable)} (id INTEGER)`,
          );
        },
      },
    });

    try {
      await store.schema.migrate({ dryRun: 'transactional' });

      assertFalse(await tableExists(pool.execute, beforeHookTable));
      assertFalse(await tableExists(pool.execute, afterHookTable));
      assertFalse(await schemaExists(pool.execute, eventSchemaName));
    } finally {
      await store.close();
    }
  });

  void it('does not run schema hooks when the user runs a diff dry run', async () => {
    let hookCalls = 0;
    const store = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: connectionString,
      schema: {
        autoMigration: 'None',
        databaseSchemaName: schemaName('events'),
      },
      hooks: {
        onBeforeSchemaCreated: () => {
          hookCalls++;
        },
        onAfterSchemaCreated: () => {
          hookCalls++;
        },
      },
    });

    try {
      await store.schema.migrate({ dryRun: 'diff' });

      assertEqual(hookCalls, 0);
    } finally {
      await store.close();
    }
  });

  void it('rejects operations when the user requires an already migrated schema and it is not migrated', async () => {
    const eventSchemaName = schemaName('events');
    const store = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: connectionString,
      schema: {
        autoMigration: 'EnsureMigrated',
        databaseSchemaName: eventSchemaName,
      },
    });

    try {
      await assertThrowsAsync(
        () => store.readStream(`shopping_cart-${uuid()}`),
        (error) => error instanceof PendingMigrationsError,
      );
      assertFalse(await schemaExists(pool.execute, eventSchemaName));
    } finally {
      await store.close();
    }
  });

  void it('stores and reads events when the user requires an already migrated schema and migrated it first', async () => {
    const streamName = `shopping_cart-${uuid()}`;
    const store = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: connectionString,
      schema: {
        autoMigration: 'EnsureMigrated',
        databaseSchemaName: schemaName('events'),
      },
    });

    try {
      await store.schema.migrate();

      await store.appendToStream<ProductItemAdded>(streamName, [
        {
          type: 'ProductItemAdded',
          data: { productItem: { productId: 'sku-1', quantity: 1, price: 10 } },
        },
      ]);
      const readResult = await store.readStream<ProductItemAdded>(streamName);

      assertEqual(readResult.events.length, 1);
    } finally {
      await store.close();
    }
  });

  void it('passes the configured schema names to schema creation hooks', async () => {
    const eventSchemaName = schemaName('events');
    let beforeMigrationTableSchemaName: string | undefined;
    let beforeProjectionsDatabaseSchemaName: string | undefined;
    let afterMigrationTableSchemaName: string | undefined;
    let afterProjectionsDatabaseSchemaName: string | undefined;

    await createEventStoreSchema({
      pool,
      hooks: {
        onBeforeSchemaCreated: (context) => {
          beforeMigrationTableSchemaName =
            context.migrationOptions?.migrationTable?.schemaName;
          beforeProjectionsDatabaseSchemaName =
            context.migrationOptions?.projectionsDatabaseSchemaName;
        },
        onAfterSchemaCreated: (context) => {
          afterMigrationTableSchemaName =
            context.migrationOptions?.migrationTable?.schemaName;
          afterProjectionsDatabaseSchemaName =
            context.migrationOptions?.projectionsDatabaseSchemaName;
        },
      },
      schema: {
        databaseSchemaName: eventSchemaName,
        migrationTable: {
          tableName: 'custom_migrations',
        },
      },
    });

    assertEqual(beforeMigrationTableSchemaName, eventSchemaName);
    assertEqual(beforeProjectionsDatabaseSchemaName, eventSchemaName);
    assertEqual(afterMigrationTableSchemaName, eventSchemaName);
    assertEqual(afterProjectionsDatabaseSchemaName, eventSchemaName);
  });

  void it('stores and reads events from the schema configured by the user', async () => {
    const configuredSchemaName = 'configured_runtime';
    const streamName = `shopping_cart-${Date.now()}`;
    const eventStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: connectionString,
      schema: {
        autoMigration: 'CreateOrUpdate',
        databaseSchemaName: configuredSchemaName,
      },
    });

    try {
      const appendResult = await eventStore.appendToStream(streamName, [
        {
          type: 'ProductItemAdded',
          data: { productItem: { productId: 'sku-1', quantity: 1, price: 10 } },
        },
      ]);

      const readResult = await eventStore.readStream(streamName);
      const exists = await eventStore.streamExists(streamName);

      assertEqual(appendResult.nextExpectedStreamVersion, 1n);
      assertTrue(readResult.streamExists);
      assertEqual(readResult.events.length, 1);
      assertTrue(exists);
      assertTrue(
        await tableExists(pool.execute, 'emt_messages', configuredSchemaName),
      );
      assertFalse(await tableExists(pool.execute, 'emt_messages', 'public'));
    } finally {
      await eventStore.close();
    }
  });

  for (const { description, nameWith } of trickyNameStyles) {
    void it(`stores and reads events when configured names contain ${description}`, async () => {
      const eventSchemaName = nameWith('events');
      const migrationSchemaName = nameWith('infrastructure');
      const migrationTableName = nameWith('emmett_migrations');
      const streamName = `shopping_cart-${Date.now()}`;
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: connectionString,
        schema: {
          autoMigration: 'CreateOrUpdate',
          databaseSchemaName: eventSchemaName,
          migrationTable: {
            schemaName: migrationSchemaName,
            tableName: migrationTableName,
          },
        },
      });

      try {
        await store.appendToStream(streamName, [
          {
            type: 'ProductItemAdded',
            data: {
              productItem: { productId: 'sku-quoted', quantity: 1, price: 10 },
            },
          },
        ]);

        const readResult = await store.readStream<ProductItemAdded>(streamName);

        assertTrue(readResult.streamExists);
        assertEqual(readResult.events.length, 1);
        assertEqual(
          readResult.events[0]?.data.productItem.productId,
          'sku-quoted',
        );
        assertTrue(
          await tableExists(pool.execute, 'emt_messages', eventSchemaName),
        );
        assertTrue(
          await tableExists(
            pool.execute,
            migrationTableName,
            migrationSchemaName,
          ),
        );
        assertFalse(await tableExists(pool.execute, 'emt_messages', 'public'));
        assertFalse(
          await tableExists(pool.execute, migrationTableName, 'public'),
        );
      } finally {
        await store.close();
      }
    });
  }

  void it('keeps streams with the same name isolated between schemas configured by the user', async () => {
    const firstSchemaName = 'configured_runtime_first';
    const secondSchemaName = 'configured_runtime_second';
    const streamName = `shopping_cart-${Date.now()}`;
    const firstEventStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: connectionString,
      schema: {
        autoMigration: 'CreateOrUpdate',
        databaseSchemaName: firstSchemaName,
      },
    });
    const secondEventStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: connectionString,
      schema: {
        autoMigration: 'CreateOrUpdate',
        databaseSchemaName: secondSchemaName,
      },
    });

    try {
      await firstEventStore.appendToStream(streamName, [
        {
          type: 'ProductItemAdded',
          data: {
            productItem: { productId: 'sku-first', quantity: 1, price: 10 },
          },
        },
      ]);
      await secondEventStore.appendToStream(streamName, [
        {
          type: 'ProductItemAdded',
          data: {
            productItem: { productId: 'sku-second', quantity: 1, price: 20 },
          },
        },
      ]);

      const firstRead =
        await firstEventStore.readStream<ProductItemAdded>(streamName);
      const secondRead =
        await secondEventStore.readStream<ProductItemAdded>(streamName);

      assertTrue(firstRead.streamExists);
      assertTrue(secondRead.streamExists);
      assertEqual(firstRead.events.length, 1);
      assertEqual(secondRead.events.length, 1);
      assertEqual(firstRead.events[0]?.data.productItem.productId, 'sku-first');
      assertEqual(
        secondRead.events[0]?.data.productItem.productId,
        'sku-second',
      );
      assertEqual(1, await messagesCountInSchema(firstSchemaName));
      assertEqual(1, await messagesCountInSchema(secondSchemaName));
      assertFalse(await tableExists(pool.execute, 'emt_messages', 'public'));
    } finally {
      await firstEventStore.close();
      await secondEventStore.close();
    }
  });

  const messagesCountInSchema = async (schemaName: string): Promise<number> => {
    return count(
      pool.execute.query<{ count: number }>(SQL`
        SELECT COUNT(*)::integer AS count
        FROM ${SQLTableReference.from({
          databaseSchemaName: schemaName,
          tableName: 'emt_messages',
        })}`),
    );
  };

  const migrationRows = async ({
    schemaName,
    tableName,
    migrationName,
  }: {
    schemaName: string;
    tableName: string;
    migrationName: string;
  }): Promise<number> => {
    return count(
      pool.execute.query<{ count: number }>(SQL`
        SELECT COUNT(*)::integer AS count
        FROM ${SQLTableReference.from({
          databaseSchemaName: schemaName,
          tableName,
        })}
        WHERE name = ${migrationName}`),
    );
  };
});

void describe('createEventStoreSchema sharing a database with a configured schema', () => {
  let database: PostgreSQLTestDatabase;
  let connectionString: string;

  beforeAll(async () => {
    database = await sharedPostgreSQLDatabase();
    connectionString = database.connectionString;
  });

  afterAll(async () => {
    try {
      await database?.close();
    } catch (error) {
      console.log(error);
    }
  });

  void it('stores and reads events in the default schema when another schema configured by the user already exists', async () => {
    const configuredSchemaName = schemaName('events');
    const streamName = `shopping_cart-${Date.now()}`;

    const configuredStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: connectionString,
      schema: {
        autoMigration: 'CreateOrUpdate',
        databaseSchemaName: configuredSchemaName,
      },
    });

    try {
      await configuredStore.appendToStream(streamName, [
        {
          type: 'ProductItemAdded',
          data: {
            productItem: {
              productId: 'sku-configured',
              quantity: 1,
              price: 10,
            },
          },
        },
      ]);
    } finally {
      await configuredStore.close();
    }

    const defaultStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: connectionString,
      schema: { autoMigration: 'CreateOrUpdate' },
    });

    try {
      await defaultStore.appendToStream(streamName, [
        {
          type: 'ProductItemAdded',
          data: {
            productItem: { productId: 'sku-default', quantity: 1, price: 20 },
          },
        },
      ]);

      const readResult =
        await defaultStore.readStream<ProductItemAdded>(streamName);

      assertTrue(readResult.streamExists);
      assertEqual(readResult.events.length, 1);
      assertEqual(
        readResult.events[0]?.data.productItem.productId,
        'sku-default',
      );
    } finally {
      await defaultStore.close();
    }
  });

  void describe.each(pgBouncerConnectionModes)('behind %s', (mode) => {
    void it('runs concurrent schema migrations and EnsureMigrated checks without leaking advisory locks', async () => {
      // Given
      const pooledDatabase = await sharedPostgreSQLDatabase(mode);
      const customSchema = schemaName('concurrent_migrate');
      const migrators = Array.from({ length: 3 }, (_, index) =>
        getPostgreSQLEventStore({
          driver: pgEventStoreDriver,
          connectionString: pooledDatabase.connectionStringFor({
            applicationName: `migrator-${index + 1}`,
          }),
          schema: {
            databaseSchemaName: customSchema,
            autoMigration: 'CreateOrUpdate',
          },
        }),
      );
      const runtimeStore = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: pooledDatabase.connectionStringFor({
          applicationName: 'runtime-store',
        }),
        schema: {
          databaseSchemaName: customSchema,
          autoMigration: 'EnsureMigrated',
        },
      });
      onTestFinished(async () => {
        await Promise.all([
          ...migrators.map((store) => store.close()),
          runtimeStore.close(),
        ]);
        await pooledDatabase.close();
      });

      // When
      await Promise.all(migrators.map((store) => store.schema.migrate()));
      await runtimeStore.appendToStream<ProductItemAdded>('migrated-stream', [
        {
          type: 'ProductItemAdded',
          data: {
            productItem: {
              productId: 'sku-after-migrate',
              quantity: 1,
              price: 10,
            },
          },
        },
      ]);

      // Then
      const stream =
        await runtimeStore.readStream<ProductItemAdded>('migrated-stream');
      assertEqual(stream.events.length, 1);
      assertEqual(
        await countAdvisoryLocks(pooledDatabase.directConnectionString),
        0,
      );
    });
  });
});

const schemaName = (prefix: string): string =>
  `${prefix}_${uuid().replaceAll('-', '_')}`;

const trickyNameStyles: {
  description: string;
  nameWith: (prefix: string) => string;
}[] = [
  {
    description: 'capital letters',
    nameWith: (prefix) => `${prefix.toUpperCase()}_${uniqueSuffix()}`,
  },
  {
    description: 'dashes',
    nameWith: (prefix) => `${prefix}-${uniqueSuffix()}`,
  },
  {
    description: 'spaces',
    nameWith: (prefix) => `${prefix} ${uniqueSuffix()}`,
  },
  {
    description: 'double quotes',
    nameWith: (prefix) => `${prefix}"${uniqueSuffix()}`,
  },
  {
    description: 'apostrophes',
    nameWith: (prefix) => `${prefix}'${uniqueSuffix()}`,
  },
  {
    description: 'a leading digit',
    nameWith: (prefix) => `1${prefix}_${uniqueSuffix()}`,
  },
];

const uniqueSuffix = (): string => uuid().replaceAll('-', '_');
