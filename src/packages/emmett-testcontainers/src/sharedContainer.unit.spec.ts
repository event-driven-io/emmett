import { assertEqual } from '@event-driven-io/emmett';
import { describe, it } from 'vitest';
import {
  sharedContainer,
  type SharedContainer,
  type StoppableContainer,
} from './sharedContainer';

const fakeContainer = () => {
  const calls = { starts: 0, stops: 0 };
  let stored: SharedContainer<StoppableContainer> | undefined;
  const shared = sharedContainer(
    {
      get: () => stored,
      set: (container) => {
        stored = container;
      },
    },
    () => {
      calls.starts++;
      return Promise.resolve({
        stop: () => {
          calls.stops++;
          return Promise.resolve();
        },
      });
    },
  );
  return { calls, ...shared };
};

describe('shared container', () => {
  it('starts the container once for all projects that acquire it', async () => {
    const { calls, acquire, release } = fakeContainer();

    const first = await acquire();
    const second = await acquire();

    assertEqual(first, second);
    assertEqual(1, calls.starts);

    await release();
    await release();
  });

  it('stops the container only when the last project releases it', async () => {
    const { calls, acquire, release } = fakeContainer();
    await acquire();
    await acquire();

    await release();
    assertEqual(0, calls.stops);

    await release();
    assertEqual(1, calls.stops);
  });

  it('starts a new container when acquired after the last release', async () => {
    const { calls, acquire, release } = fakeContainer();
    await acquire();
    await release();

    await acquire();
    await release();

    assertEqual(2, calls.starts);
    assertEqual(2, calls.stops);
  });
});
