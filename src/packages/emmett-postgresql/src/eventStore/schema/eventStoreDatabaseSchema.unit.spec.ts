import {
  JSONSerializer,
  schemaComponent,
  SQL,
  sqlMigration,
} from '@event-driven-io/dumbo';
import { pgFormatter } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertEqual,
  assertTrue,
  assertThrows,
} from '@event-driven-io/emmett';
import { describe, it, onTestFinished } from 'vitest';
import {
  eventStoreDatabaseSchema,
  type EventStoreDatabaseSchemaOptions,
} from './eventStoreDatabaseSchema';
import { eventStoreSchemaMigrations, eventStoreSchemaSQL } from '.';
import { getPostgreSQLEventStore } from '../postgreSQLEventStore';
import { schemaSQL } from './eventStoreSchemaSQL';
import { pgEventStoreDriver } from '../../pg';

void describe('PostgreSQL event store database schemas', () => {
  const describePostgreSQL = (sql: SQL | SQL[]): string =>
    pgFormatter.describe(sql, { serializer: JSONSerializer });

  void it('includes custom migrations in the schema SQL and migration list', () => {
    // #region postgresql-custom-migrations
    const migration = sqlMigration('country_codes:create', [
      SQL`CREATE TABLE country_codes (code TEXT PRIMARY KEY, name TEXT)`,
    ]);
    const eventStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: 'postgresql://localhost/test',
      schema: { autoMigration: 'None', migrations: [migration] },
    });
    // #endregion postgresql-custom-migrations

    onTestFinished(() => eventStore.close());

    assertEqual(migration, eventStore.schema.migrations.at(-1));
    assertEqual(migration, eventStore.schema.component.migrations().at(-1));
    assertTrue(
      eventStore.schema.sql().endsWith(describePostgreSQL(migration.sqls)),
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
    const eventStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: 'postgresql://localhost/test',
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
          describePostgreSQL([...first.sqls, ...second.sqls, ...last.sqls]),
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
    const eventStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: 'postgresql://localhost/test',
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
    const eventStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: 'postgresql://localhost/test',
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

  void it('uses unqualified objects when the user does not configure database schemas', () => {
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

  void it('keeps event objects unqualified when the user only configures the projection schema', () => {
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

  void it('keeps event objects unqualified when the user only configures the migration table schema', () => {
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

  void it('treats public as explicit when the user configures it', () => {
    const databaseSchema = eventStoreDatabaseSchema({
      databaseSchemaName: 'public',
    });

    assertDeepEqual(
      {
        databaseSchemaName: 'public',
        projectionsDatabaseSchemaName: 'public',
        migrationTable: { schemaName: 'public' },
      },
      databaseSchema,
    );
  });

  void it('does not turn omitted schemas into public', () => {
    const databaseSchema = eventStoreDatabaseSchema({});

    assertEqual(undefined, databaseSchema.databaseSchemaName);
    assertEqual(undefined, databaseSchema.projectionsDatabaseSchemaName);
    assertEqual(undefined, databaseSchema.migrationTable);
  });

  void it('uses default-schema mode only when the user omits the event schema', () => {
    const explicitPublic = eventStoreDatabaseSchema({
      databaseSchemaName: 'public',
    });
    const omitted = eventStoreDatabaseSchema({});

    assertEqual('public', explicitPublic.databaseSchemaName);
    assertEqual(undefined, omitted.databaseSchemaName);
  });

  void it('renders the same default schema SQL used by migrations', () => {
    assertEqual(
      describePostgreSQL(eventStoreSchemaMigrations.at(-1)?.sqls ?? []),
      describePostgreSQL(schemaSQL),
    );
  });

  void it('keeps the current schema migration tolerant to hash changes', () => {
    assertTrue(eventStoreSchemaMigrations.at(-1)?.ignoreHashMismatch === true);
  });

  void it('renders schema-qualified SQL when the user configures the event schema', () => {
    const renderedSQL = describePostgreSQL(
      eventStoreSchemaSQL({ databaseSchemaName: 'events' }),
    );

    assertTrue(renderedSQL.includes('CREATE SCHEMA IF NOT EXISTS events'));
    assertTrue(
      renderedSQL.includes('CREATE TABLE IF NOT EXISTS events.emt_streams'),
    );
    assertTrue(
      renderedSQL.includes(
        'CREATE SEQUENCE IF NOT EXISTS events.emt_global_message_position',
      ),
    );
    assertTrue(
      renderedSQL.includes(
        'CREATE OR REPLACE FUNCTION events.emt_append_to_stream',
      ),
    );
    assertTrue(renderedSQL.includes('SELECT events.emt_add_partition'));
  });

  void it('renders no unqualified object when the user configures the event schema', () => {
    const renderedSQL = describePostgreSQL(
      eventStoreSchemaSQL({ databaseSchemaName: 'events' }),
    );

    const textBefore = (match: RegExpExecArray) =>
      renderedSQL.slice(0, match.index);
    const textAfter = (match: RegExpExecArray) =>
      renderedSQL.slice(match.index + match[0].length);

    // a quoted 'emt_name' is an argument to format() or a pg_proc lookup,
    // $emt_name$ delimits a function body, and emt_name.column is the
    // ON CONFLICT target alias, so none of the three carries a schema
    const objectReferences = [...renderedSQL.matchAll(/emt_[a-z_]*/g)].filter(
      (match) =>
        !textBefore(match).endsWith("'") &&
        !textBefore(match).endsWith('$') &&
        !textAfter(match).startsWith('.'),
    );

    assertTrue(objectReferences.length > 0);

    for (const objectReference of objectReferences) {
      assertTrue(
        textBefore(objectReference).endsWith('events.'),
        `${objectReference[0]} is not qualified with the configured schema`,
      );
    }
  });

  void it('renders the same configured schema SQL from the event store and migrations', () => {
    const eventStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: 'postgresql://localhost/test',
      schema: { autoMigration: 'None', databaseSchemaName: 'events' },
    });

    onTestFinished(() => void eventStore.close());

    assertEqual(
      describePostgreSQL(eventStoreSchemaSQL({ databaseSchemaName: 'events' })),
      eventStore.schema.sql(),
    );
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
