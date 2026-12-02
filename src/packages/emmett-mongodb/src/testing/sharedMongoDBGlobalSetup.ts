import {
  getMongoDBStartedContainer,
  getSharedMongoDBTestContainer,
  releaseSharedMongoDBTestContainer,
} from '@event-driven-io/emmett-testcontainers/mongodb';
import type { StartedMongoDBContainer } from '@testcontainers/mongodb';
import type { TestProject } from 'vitest/node';

let otherServer: StartedMongoDBContainer | undefined;

export const setup = async (project: TestProject): Promise<void> => {
  const [shared, other] = await Promise.all([
    getSharedMongoDBTestContainer(),
    getMongoDBStartedContainer(),
  ]);
  otherServer = other;

  project.provide(
    'sharedMongoDBConnectionString',
    shared.getConnectionString(),
  );
  project.provide(
    'otherMongoDBServerConnectionString',
    other.getConnectionString(),
  );
};

export const teardown = async (): Promise<void> => {
  await Promise.all([releaseSharedMongoDBTestContainer(), otherServer?.stop()]);
  otherServer = undefined;
};
