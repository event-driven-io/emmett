import {
  assertEqual,
  assertRejects,
  assertTrue,
} from '@event-driven-io/emmett';
import { describe, it } from 'vitest';
import {
  getPgBouncerClusterStartedContainer,
  getPgBouncerStartedContainer,
} from './pgBouncerContainer';

void describe('PgBouncer container', () => {
  void it('starts PostgreSQL behind PgBouncer and routes queries in configured pool modes', async () => {
    const container = await getPgBouncerStartedContainer({
      databases: [
        { alias: 'tx_db', database: 'tx_db', poolMode: 'transaction' },
        { alias: 'session_db', database: 'session_db', poolMode: 'session' },
      ],
    });

    try {
      const txQuery = await container.postgresContainer.exec(
        psqlThroughPgBouncer('pgbouncer', 'tx_db', 'SELECT current_database()'),
      );
      const sessionQuery = await container.postgresContainer.exec(
        psqlThroughPgBouncer(
          'pgbouncer',
          'session_db',
          'SELECT current_database()',
        ),
      );
      const adminQuery = await container.postgresContainer.exec(
        psqlThroughPgBouncer('pgbouncer', 'pgbouncer', 'SHOW POOLS'),
      );

      assertEqual(0, txQuery.exitCode);
      assertEqual('tx_db', txQuery.output.trim());
      assertEqual(0, sessionQuery.exitCode);
      assertEqual('session_db', sessionQuery.output.trim());
      assertEqual(0, adminQuery.exitCode);
      assertTrue(adminQuery.output.includes('tx_db'));
      assertTrue(adminQuery.output.includes('transaction'));
      assertTrue(adminQuery.output.includes('session_db'));
      assertTrue(adminQuery.output.includes('session'));

      const pooledUrl = new URL(
        container.getPooledConnectionString('tx_db', {
          applicationName: 'worker-1',
        }),
      );
      const directUrl = new URL(container.getDirectConnectionString('tx_db'));
      const adminUrl = new URL(container.getAdminConnectionString());

      assertEqual('/tx_db', pooledUrl.pathname);
      assertEqual('worker-1', pooledUrl.searchParams.get('application_name'));
      assertEqual('/tx_db', directUrl.pathname);
      assertEqual('/pgbouncer', adminUrl.pathname);
      assertTrue(pooledUrl.port !== directUrl.port);
    } finally {
      await container.stop();
    }
  });

  void it('starts a dual-mode PgBouncer cluster that routes dynamically created databases through session and transaction pools', async () => {
    // Given
    const cluster = await getPgBouncerClusterStartedContainer({
      sessionPoolSize: 4,
      transactionPoolSize: 2,
    });

    try {
      const createDb = await cluster.postgresContainer.exec([
        'psql',
        '-U',
        'postgres',
        '-d',
        'postgres',
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        'CREATE DATABASE dynamic_test_db',
      ]);
      assertEqual(0, createDb.exitCode);

      // When
      const sessionQuery = await cluster.postgresContainer.exec(
        psqlThroughPgBouncer(
          'pgbouncer-session',
          'dynamic_test_db',
          'SELECT current_database()',
        ),
      );
      const txQuery = await cluster.postgresContainer.exec(
        psqlThroughPgBouncer(
          'pgbouncer-transaction',
          'dynamic_test_db',
          'SELECT current_database()',
        ),
      );
      const txPools = await cluster.postgresContainer.exec(
        psqlThroughPgBouncer(
          'pgbouncer-transaction',
          'pgbouncer',
          'SHOW POOLS',
        ),
      );

      // Then
      assertEqual(0, sessionQuery.exitCode);
      assertEqual('dynamic_test_db', sessionQuery.output.trim());
      assertEqual(0, txQuery.exitCode);
      assertEqual('dynamic_test_db', txQuery.output.trim());
      assertEqual(0, txPools.exitCode);
      assertTrue(txPools.output.includes('dynamic_test_db'));
      assertTrue(txPools.output.includes('transaction'));
    } finally {
      await cluster.stop();
    }
  });

  void it('rejects empty or duplicate PgBouncer database configurations', async () => {
    await assertRejects(
      getPgBouncerStartedContainer({ databases: [] }),
      (error: Error) =>
        error.message.includes('At least one PgBouncer database'),
    );

    await assertRejects(
      getPgBouncerStartedContainer({
        databases: [
          { alias: 'dup', database: 'db1', poolMode: 'transaction' },
          { alias: 'dup', database: 'db2', poolMode: 'session' },
        ],
      }),
      (error: Error) => error.message.includes('Duplicate PgBouncer database'),
    );
  });
});

const psqlThroughPgBouncer = (host: string, database: string, sql: string) => [
  'env',
  'PGPASSWORD=postgres',
  'psql',
  '-h',
  host,
  '-p',
  '5432',
  '-U',
  'postgres',
  '-d',
  database,
  '-tAc',
  sql,
];
