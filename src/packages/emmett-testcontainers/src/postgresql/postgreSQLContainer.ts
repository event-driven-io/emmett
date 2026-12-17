import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { sharedContainer, type SharedContainer } from '../sharedContainer';

declare global {
  var emmettSharedPostgreSQLTestContainer:
    SharedContainer<StartedPostgreSqlContainer> | undefined;
}

/**
 * Creates a PostgreSQL test container that is not started yet. PostgreSQL runs with `fsync=off`, as Testcontainers for Java does: tests do not need writes to survive a crash, and commits and checkpoints do not wait for the disk.
 *
 * @param options PostgreSQL image version. Defaults to `18.1`.
 * @returns Container to configure further and start.
 */
export const getPostgreSQLContainer = (
  options: { version: string } = { version: '18.1' },
) => {
  return new PostgreSqlContainer(`postgres:${options.version}`).withCommand([
    'postgres',
    '-c',
    'fsync=off',
  ]);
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
