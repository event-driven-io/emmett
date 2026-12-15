import {
  JSONSerializer,
  schemaComponent,
  SQL,
  sqlMigration,
} from '@event-driven-io/dumbo';
import { sqliteFormatter } from '@event-driven-io/dumbo/sqlite';
import { InMemorySQLiteDatabase } from '@event-driven-io/dumbo/sqlite3';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertTrue,
  assertThrows,
} from '@event-driven-io/emmett';
import { describe, expectTypeOf, it, onTestFinished } from 'vitest';
import { sqlite3EventStoreDriver } from '../../../../sqlite3';
import type { SQLiteProjectionEnsureMigratedOptions } from '../../../../eventStore/projections/sqliteProjection';
import type { CreateEventStoreSchemaOptions } from '../../../../eventStore/schema';
import { getSQLiteEventStore } from '../../../../eventStore/SQLiteEventStore';
import {
  eventStoreDatabaseSchema,
  type EventStoreDatabaseSchemaOptions,
} from '../../../../eventStore/schema/eventStoreDatabaseSchema';
import {
  eventStoreSchemaSQL,
  schemaSQL,
} from '../../../../eventStore/schema/eventStoreSchemaSQL';
import { eventStoreSchemaMigrations } from '../../../../eventStore/schema/migrations';

void describe('SQLite event store database schemas', () => {
  const describeSQLite = (sql: SQL | SQL[]): string =>
    sqliteFormatter.describe(sql, { serializer: JSONSerializer });

  void it('includes custom migrations in the schema SQL and migration list', () => {
    // #region sqlite-custom-migrations
    const migration = sqlMigration('country_codes:create', [
      SQL`CREATE TABLE country_codes (code TEXT PRIMARY KEY, name TEXT)`,
    ]);
    const eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      schema: { autoMigration: 'None', migrations: [migration] },
    });
    // #endregion sqlite-custom-migrations

    onTestFinished(() => eventStore.close());

    assertEqual(migration, eventStore.schema.migrations.at(-1));
    assertEqual(migration, eventStore.schema.component.migrations().at(-1));
    assertTrue(
      eventStore.schema.sql().endsWith(describeSQLite(migration.sqls)),
    );
  });

  void it('includes nested schema components before custom SQL migrations in schema inspection', () => {
    const first = sqlMigration('app:first', [
      SQL`CREATE TABLE app_first (id TEXT PRIMARY KEY)`,
    ]);
    const second = sqlMigration('app:second', [
      SQL`CREATE TABLE app_second (id TEXT PRIMARY KEY)`,
    ]);
    const last = sqlMigration('app:last', [
      SQL`INSERT INTO app_second (id) SELECT id FROM app_first`,
    ]);
    const components = Object.freeze([
      schemaComponent('app:parent', {
        components: [
          schemaComponent('app:first', { migrations: () => [first] }),
        ],
      }),
      schemaComponent('app:second', { migrations: () => [second] }),
    ]);
    const eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      schema: { autoMigration: 'None', components, migrations: [last] },
    });

    onTestFinished(() => eventStore.close());

    assertDeepEqual(
      ['app:first', 'app:second', 'app:last'],
      eventStore.schema.migrations.slice(-3).map(({ name }) => name),
    );
    assertDeepEqual(
      eventStore.schema.component.migrations(),
      eventStore.schema.migrations,
    );
    assertTrue(
      eventStore.schema
        .sql()
        .endsWith(
          describeSQLite([...first.sqls, ...second.sqls, ...last.sqls]),
        ),
    );
  });

  void it('lists identical migrations shared by components and custom SQL only once', () => {
    const migration = sqlMigration('app:shared', [
      SQL`CREATE TABLE app_shared (id TEXT PRIMARY KEY)`,
    ]);
    const component = schemaComponent('app:shared', {
      migrations: () => [migration],
    });
    const eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      schema: {
        autoMigration: 'None',
        components: [component, component],
        migrations: [migration],
      },
    });
    onTestFinished(() => eventStore.close());

    assertEqual(
      1,
      eventStore.schema.migrations.filter(({ name }) => name === migration.name)
        .length,
    );
    assertEqual(
      1,
      [...eventStore.schema.sql().matchAll(/CREATE TABLE app_shared/g)].length,
    );
  });

  void it('rejects conflicting migration names across components and custom SQL', () => {
    const eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      schema: {
        autoMigration: 'None',
        components: [
          schemaComponent('app:shared', {
            migrations: () => [
              sqlMigration('app:shared', [
                SQL`CREATE TABLE app_shared (id TEXT PRIMARY KEY)`,
              ]),
            ],
          }),
        ],
        migrations: [
          sqlMigration('app:shared', [
            SQL`CREATE TABLE app_shared (id INTEGER PRIMARY KEY)`,
          ]),
        ],
      },
    });
    onTestFinished(() => eventStore.close());

    assertThrows(
      () => eventStore.schema.migrations,
      (error) =>
        error instanceof Error &&
        error.message.includes('Duplicate migration name'),
    );
  });

  void it('uses unprefixed objects when the user does not configure database schemas', () => {
    const databaseSchema = eventStoreDatabaseSchema();

    assertDeepEqual(
      {
        databaseSchemaName: undefined,
        projectionsDatabaseSchemaName: undefined,
        migrationTable: undefined,
      },
      databaseSchema,
    );
  });

  void it('uses the event schema for projections and migrations when the user only sets one schema', () => {
    const databaseSchema = eventStoreDatabaseSchema({
      databaseSchemaName: 'events',
    });

    assertDeepEqual(
      {
        databaseSchemaName: 'events',
        projectionsDatabaseSchemaName: 'events',
        migrationTable: { schemaName: 'events' },
      },
      databaseSchema,
    );
  });

  void it('uses separate projection and migration schemas when the user configures them', () => {
    const databaseSchema = eventStoreDatabaseSchema({
      databaseSchemaName: 'events',
      projectionsDatabaseSchemaName: 'read_models',
      migrationTable: {
        schemaName: 'infrastructure',
        tableName: 'emmett_migrations',
      },
    });

    assertDeepEqual(
      {
        databaseSchemaName: 'events',
        projectionsDatabaseSchemaName: 'read_models',
        migrationTable: {
          schemaName: 'infrastructure',
          tableName: 'emmett_migrations',
        },
      },
      databaseSchema,
    );
  });

  void it('uses a custom migration table name in the event schema when the user configures it', () => {
    const databaseSchema = eventStoreDatabaseSchema({
      databaseSchemaName: 'events',
      migrationTable: { tableName: 'emmett_migrations' },
    });

    assertDeepEqual(
      {
        databaseSchemaName: 'events',
        projectionsDatabaseSchemaName: 'events',
        migrationTable: {
          schemaName: 'events',
          tableName: 'emmett_migrations',
        },
      },
      databaseSchema,
    );
  });

  void it('uses a custom migration table name in the default schema when the user only configures the table name', () => {
    const databaseSchema = eventStoreDatabaseSchema({
      migrationTable: { tableName: 'emmett_migrations' },
    });

    assertDeepEqual(
      {
        databaseSchemaName: undefined,
        projectionsDatabaseSchemaName: undefined,
        migrationTable: { tableName: 'emmett_migrations' },
      },
      databaseSchema,
    );
  });

  void it('keeps event objects unprefixed when the user only configures the projection schema', () => {
    const databaseSchema = eventStoreDatabaseSchema({
      projectionsDatabaseSchemaName: 'read_models',
    });

    assertDeepEqual(
      {
        databaseSchemaName: undefined,
        projectionsDatabaseSchemaName: 'read_models',
        migrationTable: undefined,
      },
      databaseSchema,
    );
  });

  void it('keeps event objects unprefixed when the user only configures the migration table schema', () => {
    const databaseSchema = eventStoreDatabaseSchema({
      migrationTable: { schemaName: 'infrastructure' },
    });

    assertDeepEqual(
      {
        databaseSchemaName: undefined,
        projectionsDatabaseSchemaName: undefined,
        migrationTable: { schemaName: 'infrastructure' },
      },
      databaseSchema,
    );
  });

  void it('does not turn omitted schemas into a prefix', () => {
    const databaseSchema = eventStoreDatabaseSchema({});

    assertEqual(undefined, databaseSchema.databaseSchemaName);
    assertEqual(undefined, databaseSchema.projectionsDatabaseSchemaName);
    assertEqual(undefined, databaseSchema.migrationTable);
  });

  void it('renders unprefixed objects when the user omits the event schema', () => {
    const renderedSQL = describeSQLite(eventStoreSchemaSQL());

    assertTrue(renderedSQL.includes('CREATE TABLE IF NOT EXISTS emt_streams'));
    assertFalse(/"[^"]*\.emt_/.test(renderedSQL));
  });

  void it('renders the same default schema SQL used by migrations', () => {
    assertEqual(
      describeSQLite(eventStoreSchemaMigrations.at(-1)?.sqls ?? []),
      describeSQLite(schemaSQL),
    );
  });

  void it('keeps the current schema migration tolerant to hash changes', () => {
    assertTrue(eventStoreSchemaMigrations.at(-1)?.ignoreHashMismatch === true);
  });

  void it('renders schema-prefixed SQL when the user configures the event schema', () => {
    const renderedSQL = describeSQLite(
      eventStoreSchemaSQL({ databaseSchemaName: 'events' }),
    );

    assertTrue(
      renderedSQL.includes('CREATE TABLE IF NOT EXISTS "events.emt_streams"'),
    );
    assertTrue(
      renderedSQL.includes('CREATE TABLE IF NOT EXISTS "events.emt_messages"'),
    );
    assertTrue(
      renderedSQL.includes(
        'CREATE TABLE IF NOT EXISTS "events.emt_processors"',
      ),
    );
    assertTrue(
      renderedSQL.includes(
        'CREATE TABLE IF NOT EXISTS "events.emt_projections"',
      ),
    );
  });

  void it('leaves no unprefixed object in the SQL when the user configures the event schema', () => {
    const renderedSQL = describeSQLite(
      eventStoreSchemaSQL({ databaseSchemaName: 'events' }),
    );

    const objectReferences = [...renderedSQL.matchAll(/emt_[a-z_]*/g)];

    assertTrue(objectReferences.length > 0);

    for (const objectReference of objectReferences) {
      assertTrue(
        renderedSQL.slice(0, objectReference.index).endsWith('"events.'),
        `${objectReference[0]} is not prefixed with the configured schema`,
      );
    }
  });

  void it('does not create a database schema when the user configures the event schema', () => {
    const renderedSQL = describeSQLite(
      eventStoreSchemaSQL({ databaseSchemaName: 'events' }),
    );

    assertFalse(renderedSQL.includes('CREATE SCHEMA'));
  });

  void it('renders the same configured schema SQL from the event store and migrations', () => {
    const eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      schema: { autoMigration: 'None', databaseSchemaName: 'events' },
    });

    onTestFinished(() => void eventStore.close());

    assertEqual(
      describeSQLite(eventStoreSchemaSQL({ databaseSchemaName: 'events' })),
      eventStore.schema.sql(),
    );
  });

  void it('prints the schema SQL it describes', () => {
    const eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      schema: { autoMigration: 'None', databaseSchemaName: 'events' },
    });
    const printed: string[] = [];
    const log = console.log;
    console.log = (message: string) => printed.push(message);

    onTestFinished(() => {
      console.log = log;
      void eventStore.close();
    });

    eventStore.schema.print();

    assertDeepEqual([eventStore.schema.sql()], printed);
  });
});

void describe('EventStoreDatabaseSchemaOptions type', () => {
  void it('allows the user to configure event, projection and migration schemas', () => {
    const options: EventStoreDatabaseSchemaOptions = {
      databaseSchemaName: 'events',
      projectionsDatabaseSchemaName: 'read_models',
      migrationTable: {
        schemaName: 'infrastructure',
        tableName: 'emmett_migrations',
      },
    };

    assertDeepEqual(
      {
        databaseSchemaName: 'events',
        projectionsDatabaseSchemaName: 'read_models',
        migrationTable: {
          schemaName: 'infrastructure',
          tableName: 'emmett_migrations',
        },
      },
      options,
    );
  });
});

void describe('SQLite migration options type', () => {
  void it('accepts the migration and lock timeouts', () => {
    type Options = { migrationTimeoutMS: number; lockTimeoutMS: number };

    expectTypeOf<Options>().toExtend<CreateEventStoreSchemaOptions>();
    expectTypeOf<Options>().toExtend<
      NonNullable<SQLiteProjectionEnsureMigratedOptions>
    >();
  });

  void it('rejects per-migration timeouts, as SQLite sets them only when opening the pool', () => {
    type Options = { timeouts: { busyMS: number } };

    expectTypeOf<Options>().not.toExtend<CreateEventStoreSchemaOptions>();
    expectTypeOf<Options>().not.toExtend<
      NonNullable<SQLiteProjectionEnsureMigratedOptions>
    >();
  });
});
