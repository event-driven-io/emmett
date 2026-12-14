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
      const txQuery = await container.postgresContainer.exec([
        'env',
        'PGPASSWORD=postgres',
        'psql',
        '-h',
        'pgbouncer',
        '-p',
        '5432',
        '-U',
        'postgres',
        '-d',
        'tx_db',
        '-tAc',
        'SELECT current_database()',
      ]);
      const sessionQuery = await container.postgresContainer.exec([
        'env',
        'PGPASSWORD=postgres',
        'psql',
        '-h',
        'pgbouncer',
        '-p',
        '5432',
        '-U',
        'postgres',
        '-d',
        'session_db',
        '-tAc',
        'SELECT current_database()',
      ]);
      const adminQuery = await container.postgresContainer.exec([
        'env',
        'PGPASSWORD=postgres',
        'psql',
        '-h',
        'pgbouncer',
        '-p',
        '5432',
        '-U',
        'postgres',
        '-d',
        'pgbouncer',
        '-tAc',
        'SHOW POOLS',
      ]);

      assertEqual(txQuery.exitCode, 0);
      assertEqual(txQuery.output.trim(), 'tx_db');
      assertEqual(sessionQuery.exitCode, 0);
      assertEqual(sessionQuery.output.trim(), 'session_db');
      assertEqual(adminQuery.exitCode, 0);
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

      assertEqual(pooledUrl.pathname, '/tx_db');
      assertEqual(pooledUrl.searchParams.get('application_name'), 'worker-1');
      assertEqual(directUrl.pathname, '/tx_db');
      assertEqual(adminUrl.pathname, '/pgbouncer');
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
      assertEqual(createDb.exitCode, 0);

      // When
      const sessionQuery = await cluster.postgresContainer.exec([
        'env',
        'PGPASSWORD=postgres',
        'psql',
        '-h',
        'pgbouncer-session',
        '-p',
        '5432',
        '-U',
        'postgres',
        '-d',
        'dynamic_test_db',
        '-tAc',
        'SELECT current_database()',
      ]);
      const txQuery = await cluster.postgresContainer.exec([
        'env',
        'PGPASSWORD=postgres',
        'psql',
        '-h',
        'pgbouncer-transaction',
        '-p',
        '5432',
        '-U',
        'postgres',
        '-d',
        'dynamic_test_db',
        '-tAc',
        'SELECT current_database()',
      ]);
      const txPools = await cluster.postgresContainer.exec([
        'env',
        'PGPASSWORD=postgres',
        'psql',
        '-h',
        'pgbouncer-transaction',
        '-p',
        '5432',
        '-U',
        'postgres',
        '-d',
        'pgbouncer',
        '-tAc',
        'SHOW POOLS',
      ]);

      // Then
      assertEqual(sessionQuery.exitCode, 0);
      assertEqual(sessionQuery.output.trim(), 'dynamic_test_db');
      assertEqual(txQuery.exitCode, 0);
      assertEqual(txQuery.output.trim(), 'dynamic_test_db');
      assertEqual(txPools.exitCode, 0);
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
