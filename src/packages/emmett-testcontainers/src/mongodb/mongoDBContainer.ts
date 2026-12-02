import {
  MongoDBContainer,
  type StartedMongoDBContainer,
} from '@testcontainers/mongodb';
import { sharedContainer, type SharedContainer } from '../sharedContainer';

declare global {
  var emmettSharedMongoDBTestContainer:
    SharedContainer<StartedMongoDBContainer> | undefined;
}

export const getMongoDBContainer = (
  options: { version: string } = { version: '8.0.38' },
) => {
  return new MongoDBContainer(`mongo:${options.version}`);
};

export const getMongoDBStartedContainer = async (
  options: { version: string } = { version: '8.0.38' },
) => {
  const container = getMongoDBContainer(options);
  return container.start();
};

const sharedMongoDB = sharedContainer(
  {
    get: () => globalThis.emmettSharedMongoDBTestContainer,
    set: (shared) => {
      globalThis.emmettSharedMongoDBTestContainer = shared;
    },
  },
  () => getMongoDBStartedContainer(),
);

export const getSharedMongoDBTestContainer = sharedMongoDB.acquire;

export const releaseSharedMongoDBTestContainer = sharedMongoDB.release;
