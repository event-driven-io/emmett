import { assertEqual, assertOk } from '@event-driven-io/emmett';
import type { StartedMongoDBContainer } from '@testcontainers/mongodb';
import { afterAll, beforeAll, describe, it } from 'vitest';
import {
  getMongoDBStartedContainer,
  getSharedMongoDBTestContainer,
  releaseSharedMongoDBTestContainer,
} from './mongoDBContainer';

const mongoDBVersion = async (container: StartedMongoDBContainer) =>
  (
    await container.exec(['mongosh', '--quiet', '--eval', 'db.version()'])
  ).output.trim();

void describe('MongoDB container', () => {
  void describe('started with defaults', () => {
    let container: StartedMongoDBContainer;

    beforeAll(async () => {
      container = await getMongoDBStartedContainer();
    });

    afterAll(() => container.stop());

    void it('runs MongoDB 8.0', async () => {
      assertOk((await mongoDBVersion(container)).startsWith('8.0.'));
    });
  });

  void describe('shared', () => {
    beforeAll(async () => {
      await getSharedMongoDBTestContainer();
    });

    afterAll(() => releaseSharedMongoDBTestContainer());

    void it('gives every holder the same shared MongoDB', async () => {
      const first = await getSharedMongoDBTestContainer();
      const second = await getSharedMongoDBTestContainer();

      try {
        assertEqual(first.getId(), second.getId());
      } finally {
        await releaseSharedMongoDBTestContainer();
        await releaseSharedMongoDBTestContainer();
      }
    });

    void it('keeps the shared MongoDB running until every holder releases it', async () => {
      const container = await getSharedMongoDBTestContainer();
      await getSharedMongoDBTestContainer();

      try {
        await releaseSharedMongoDBTestContainer();

        assertOk((await mongoDBVersion(container)).length > 0);
      } finally {
        await releaseSharedMongoDBTestContainer();
      }
    });
  });
});
