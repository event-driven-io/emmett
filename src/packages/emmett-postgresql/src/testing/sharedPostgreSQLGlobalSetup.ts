import {
  getSharedPostgreSQLTestContainer,
  releaseSharedPostgreSQLTestContainer,
} from '@event-driven-io/emmett-testcontainers/postgresql';
import type { TestProject } from 'vitest/node';

export const setup = async (project: TestProject): Promise<void> => {
  const container = await getSharedPostgreSQLTestContainer();

  project.provide(
    'sharedPostgreSQLConnectionString',
    container.getConnectionUri(),
  );
};

export const teardown = (): Promise<void> =>
  releaseSharedPostgreSQLTestContainer();
