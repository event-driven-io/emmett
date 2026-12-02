import {
  EventStoreDBContainer,
  type StartedEventStoreDBContainer,
} from '@event-driven-io/emmett-testcontainers/esdb';
import type { TestProject } from 'vitest/node';

let containers: StartedEventStoreDBContainer[] = [];

export const setup = async (project: TestProject): Promise<void> => {
  const [shared, otherServer] = await Promise.all([
    new EventStoreDBContainer().start(),
    new EventStoreDBContainer().start(),
  ]);
  containers = [shared, otherServer];

  project.provide(
    'sharedEventStoreDBConnectionString',
    shared.getConnectionString(),
  );
  project.provide(
    'otherEventStoreDBServerConnectionString',
    otherServer.getConnectionString(),
  );
};

export const teardown = async (): Promise<void> => {
  await Promise.all(containers.map((container) => container.stop()));
  containers = [];
};
