import {
  getEventStoreDBStartedContainer,
  getSharedEventStoreDBTestContainer,
  releaseSharedEventStoreDBTestContainer,
  type StartedEventStoreDBContainer,
} from '@event-driven-io/emmett-testcontainers/esdb';
import type { TestProject } from 'vitest/node';

let otherServer: StartedEventStoreDBContainer | undefined;

export const setup = async (project: TestProject): Promise<void> => {
  const [shared, other] = await Promise.all([
    getSharedEventStoreDBTestContainer(),
    getEventStoreDBStartedContainer(),
  ]);
  otherServer = other;

  project.provide(
    'sharedEventStoreDBConnectionString',
    shared.getConnectionString(),
  );
  project.provide(
    'otherEventStoreDBServerConnectionString',
    other.getConnectionString(),
  );
};

export const teardown = async (): Promise<void> => {
  await Promise.all([
    releaseSharedEventStoreDBTestContainer(),
    otherServer?.stop(),
  ]);
  otherServer = undefined;
};
