import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { sharedContainer, type SharedContainer } from '../sharedContainer';

declare global {
  var emmettSharedPostgreSQLTestContainer:
    SharedContainer<StartedPostgreSqlContainer> | undefined;
}

export const getPostgreSQLContainer = (
  options: { version: string } = { version: '18.1' },
) => {
  return new PostgreSqlContainer(`postgres:${options.version}`);
};

export const getPostgreSQLStartedContainer = async (
  options: { version: string } = { version: '18.1' },
) => {
  const container = getPostgreSQLContainer(options);
  return container.start();
};

const sharedPostgreSQL = sharedContainer(
  {
    get: () => globalThis.emmettSharedPostgreSQLTestContainer,
    set: (shared) => {
      globalThis.emmettSharedPostgreSQLTestContainer = shared;
    },
  },
  () => getPostgreSQLStartedContainer(),
);

export const getSharedPostgreSQLTestContainer = sharedPostgreSQL.acquire;

export const releaseSharedPostgreSQLTestContainer = sharedPostgreSQL.release;
