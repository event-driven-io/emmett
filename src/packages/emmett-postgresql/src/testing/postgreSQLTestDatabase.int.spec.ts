import {
  assertEqual,
  assertThrowsAsync,
  asyncAwaiter,
} from '@event-driven-io/emmett';
import { dumbo, single, SQL, type SQLExecutor } from '@event-driven-io/dumbo';
import { endPgPool, getPgPool, pgDumboDriver } from '@event-driven-io/dumbo/pg';
import { describe, it, onTestFinished } from 'vitest';
import {
  postgreSQLConnectionModes,
  sharedPostgreSQLDatabase,
} from './postgreSQLTestDatabase';

describe('sharedPostgreSQLDatabase', () => {
  it.each(postgreSQLConnectionModes)(
    'refuses to drop the database while a spec still holds a pooled connection (%s)',
    async (mode) => {
      // Given
      const database = await sharedPostgreSQLDatabase(mode);
      const pool = getPgPool(database.connectionString);
      const client = await pool.connect();
      client.release();

      // When & Then
      try {
        await assertThrowsAsync(
          () => database.close(),
          (error) => /being accessed by other users/.test(error.message),
        );
      } finally {
        await endPgPool({ connectionString: database.connectionString });
        await database.close();
      }
    },
  );

  it('multiplexes concurrent clients onto shared backends and rotates backends across transactions in pgbouncer:transaction mode', async () => {
    // Given
    const database = await sharedPostgreSQLDatabase('pgbouncer:transaction');
    const poolSize = 2;
    const clientPools = Array.from({ length: poolSize + 2 }, (_, index) =>
      dumbo({
        driver: pgDumboDriver,
        connectionString: database.connectionStringFor({
          applicationName: `multiplex-client-${index + 1}`,
        }),
      }),
    );
    onTestFinished(async () => {
      await Promise.all(clientPools.map((pool) => pool.close()));
      await database.close();
    });

    // When
    const allEntered = asyncAwaiter<void>();
    let enteredCount = 0;
    const warmupPids = await Promise.all(
      clientPools.slice(0, poolSize).map((pool) =>
        pool.withTransaction(async ({ execute }) => {
          const pid = await readBackendPid(execute);
          enteredCount++;
          if (enteredCount === poolSize) allEntered.resolve();
          await allEntered.wait;
          return pid;
        }),
      ),
    );

    const concurrentPids = await Promise.all(
      clientPools.map((pool) =>
        pool.withTransaction(({ execute }) => readBackendPid(execute)),
      ),
    );

    const rotatedPids = new Set<number>();
    await clientPools[0]!.withConnection(async (connection) => {
      for (let i = 0; i < 6; i++) {
        rotatedPids.add(await readBackendPid(connection.execute));
      }
    });

    // Then
    assertEqual(poolSize, new Set(warmupPids).size);
    assertEqual(poolSize, new Set([...warmupPids, ...concurrentPids]).size);
    assertEqual(poolSize, rotatedPids.size);
  });
});

const readBackendPid = async (execute: SQLExecutor): Promise<number> => {
  const { pid } = await single(
    execute.query<{ pid: number }>(SQL`SELECT pg_backend_pid() AS pid`),
  );
  return pid;
};
