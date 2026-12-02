import { getMongoDBStartedContainer } from '@event-driven-io/emmett-testcontainers';
import type { StartedMongoDBContainer } from '@testcontainers/mongodb';
import type { TestProject } from 'vitest/node';

let containers: StartedMongoDBContainer[] = [];

export const setup = async (project: TestProject): Promise<void> => {
  const [shared, otherServer] = await Promise.all([
    getMongoDBStartedContainer(),
    getMongoDBStartedContainer(),
  ]);
  containers = [shared, otherServer];

  project.provide(
    'sharedMongoDBConnectionString',
    shared.getConnectionString(),
  );
  project.provide(
    'otherMongoDBServerConnectionString',
    otherServer.getConnectionString(),
  );
};

export const teardown = async (): Promise<void> => {
  await Promise.all(containers.map((container) => container.stop()));
  containers = [];
};
