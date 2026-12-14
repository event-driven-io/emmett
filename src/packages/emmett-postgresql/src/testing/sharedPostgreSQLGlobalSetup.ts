import {
  getSharedPgBouncerTestContainer,
  releaseSharedPgBouncerTestContainer,
} from '@event-driven-io/emmett-testcontainers/postgresql';
import type { TestProject } from 'vitest/node';

export const setup = async (project: TestProject): Promise<void> => {
  const cluster = await getSharedPgBouncerTestContainer();

  project.provide(
    'sharedPostgreSQLConnectionString',
    cluster.getDirectConnectionString(),
  );
  project.provide(
    'sharedPgBouncerSessionConnectionString',
    cluster.getPooledConnectionString('session'),
  );
  project.provide(
    'sharedPgBouncerTransactionConnectionString',
    cluster.getPooledConnectionString('transaction'),
  );
  project.provide(
    'sharedPgBouncerSessionAdminConnectionString',
    cluster.getAdminConnectionString('session'),
  );
  project.provide(
    'sharedPgBouncerTransactionAdminConnectionString',
    cluster.getAdminConnectionString('transaction'),
  );
};

export const teardown = (): Promise<void> =>
  releaseSharedPgBouncerTestContainer();
