import { JSONSerializer, SQL, sqlMigration } from '@event-driven-io/dumbo';
import { sqliteFormatter } from '@event-driven-io/dumbo/sqlite';
import { InMemorySQLiteDatabase } from '@event-driven-io/dumbo/sqlite3';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertTrue,
} from '@event-driven-io/emmett';
import { describe, it } from 'vitest';
import { sqlite3EventStoreDriver } from '../../../../sqlite3';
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

  void it('includes custom migrations in the schema SQL and migration list', async () => {
    const migration = sqlMigration('app:settings:create', [
      SQL`CREATE TABLE app_settings (id TEXT PRIMARY KEY, value TEXT)`,
    ]);
    const eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      schema: { autoMigration: 'None', migrations: [migration] },
    });

    try {
      assertEqual(eventStore.schema.migrations.at(-1), migration);
      assertEqual(eventStore.schema.component.migrations().at(-1), migration);
      assertTrue(
        eventStore.schema.sql().endsWith(describeSQLite(migration.sqls)),
      );
    } finally {
      await eventStore.close();
    }
  });

  void it('uses unprefixed objects when the user does not configure database schemas', () => {
    const databaseSchema = eventStoreDatabaseSchema();

    assertDeepEqual(databaseSchema, {
      databaseSchemaName: undefined,
      projectionsDatabaseSchemaName: undefined,
      migrationTable: undefined,
    });
  });

  void it('uses the event schema for projections and migrations when the user only sets one schema', () => {
    const databaseSchema = eventStoreDatabaseSchema({
      databaseSchemaName: 'events',
    });

    assertDeepEqual(databaseSchema, {
      databaseSchemaName: 'events',
      projectionsDatabaseSchemaName: 'events',
      migrationTable: { schemaName: 'events' },
    });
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

    assertDeepEqual(databaseSchema, {
      databaseSchemaName: 'events',
      projectionsDatabaseSchemaName: 'read_models',
      migrationTable: {
        schemaName: 'infrastructure',
        tableName: 'emmett_migrations',
      },
    });
  });

  void it('uses a custom migration table name in the event schema when the user configures it', () => {
    const databaseSchema = eventStoreDatabaseSchema({
      databaseSchemaName: 'events',
      migrationTable: { tableName: 'emmett_migrations' },
    });

    assertDeepEqual(databaseSchema, {
      databaseSchemaName: 'events',
      projectionsDatabaseSchemaName: 'events',
      migrationTable: {
        schemaName: 'events',
        tableName: 'emmett_migrations',
      },
    });
  });

  void it('uses a custom migration table name in the default schema when the user only configures the table name', () => {
    const databaseSchema = eventStoreDatabaseSchema({
      migrationTable: { tableName: 'emmett_migrations' },
    });

    assertDeepEqual(databaseSchema, {
      databaseSchemaName: undefined,
      projectionsDatabaseSchemaName: undefined,
      migrationTable: { tableName: 'emmett_migrations' },
    });
  });

  void it('keeps event objects unprefixed when the user only configures the projection schema', () => {
    const databaseSchema = eventStoreDatabaseSchema({
      projectionsDatabaseSchemaName: 'read_models',
    });

    assertDeepEqual(databaseSchema, {
      databaseSchemaName: undefined,
      projectionsDatabaseSchemaName: 'read_models',
      migrationTable: undefined,
    });
  });

  void it('keeps event objects unprefixed when the user only configures the migration table schema', () => {
    const databaseSchema = eventStoreDatabaseSchema({
      migrationTable: { schemaName: 'infrastructure' },
    });

    assertDeepEqual(databaseSchema, {
      databaseSchemaName: undefined,
      projectionsDatabaseSchemaName: undefined,
      migrationTable: { schemaName: 'infrastructure' },
    });
  });

  void it('does not turn omitted schemas into a prefix', () => {
    const databaseSchema = eventStoreDatabaseSchema({});

    assertEqual(databaseSchema.databaseSchemaName, undefined);
    assertEqual(databaseSchema.projectionsDatabaseSchemaName, undefined);
    assertEqual(databaseSchema.migrationTable, undefined);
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

    try {
      assertEqual(
        eventStore.schema.sql(),
        describeSQLite(eventStoreSchemaSQL({ databaseSchemaName: 'events' })),
      );
    } finally {
      void eventStore.close();
    }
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

    try {
      eventStore.schema.print();

      assertDeepEqual(printed, [eventStore.schema.sql()]);
    } finally {
      console.log = log;
      void eventStore.close();
    }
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

    assertDeepEqual(options, {
      databaseSchemaName: 'events',
      projectionsDatabaseSchemaName: 'read_models',
      migrationTable: {
        schemaName: 'infrastructure',
        tableName: 'emmett_migrations',
      },
    });
  });
});
