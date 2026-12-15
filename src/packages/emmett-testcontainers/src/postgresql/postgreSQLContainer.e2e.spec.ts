import { assertEqual } from '@event-driven-io/emmett';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, it, onTestFinished } from 'vitest';
import {
  getSharedPostgreSQLTestContainer,
  releaseSharedPostgreSQLTestContainer,
} from './postgreSQLContainer';

const isReady = async (container: StartedPostgreSqlContainer) =>
  (await container.exec(['pg_isready', '-U', container.getUsername()]))
    .exitCode === 0;

void describe('PostgreSQL container', () => {
  beforeAll(async () => {
    await getSharedPostgreSQLTestContainer();
  });

  afterAll(() => releaseSharedPostgreSQLTestContainer());

  void it('gives every holder the same shared PostgreSQL', async () => {
    const first = await getSharedPostgreSQLTestContainer();
    const second = await getSharedPostgreSQLTestContainer();

    onTestFinished(async () => {
      await releaseSharedPostgreSQLTestContainer();
      await releaseSharedPostgreSQLTestContainer();
    });

    assertEqual(first.getId(), second.getId());
  });

  void it('keeps the shared PostgreSQL running until every holder releases it', async () => {
    const container = await getSharedPostgreSQLTestContainer();
    await getSharedPostgreSQLTestContainer();

    onTestFinished(() => releaseSharedPostgreSQLTestContainer());

    await releaseSharedPostgreSQLTestContainer();

    assertEqual(true, await isReady(container));
  });
});
