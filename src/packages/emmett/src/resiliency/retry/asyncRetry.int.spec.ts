import { describe, it } from 'vitest';
import { assertDeepEqual } from '../../testing';
import { asyncRetry } from './index';
import { retryTimeline } from './retry.testHelpers';

describe('asyncRetry', () => {
  it('return value', async () => {
    const { context, settle, sleep } = retryTimeline();
    const val = await settle(
      asyncRetry(
        async (num) => {
          if (num < 2) {
            throw new Error('woot');
          }

          await sleep(50);
          return `woot ${num}`;
        },
        {},
        context,
      ),
    );

    assertDeepEqual('woot 2', val);
  });

  it('return value no await', async () => {
    const val = await asyncRetry((num) => Promise.resolve(num));
    assertDeepEqual(1, val);
  });

  it('chained promise', async () => {
    const { context, settle } = retryTimeline();
    const res = await settle(
      asyncRetry(
        (num) => {
          if (num < 2) {
            return Promise.reject(new Error('retry'));
          }

          return fetch('https://www.wikipedia.org');
        },
        {},
        context,
      ),
    );

    assertDeepEqual(200, res.status);
  });

  it('bail', async () => {
    const { context, settle } = retryTimeline();
    try {
      await settle(
        asyncRetry(
          (num, bail) => {
            if (num === 2) {
              bail(new Error('Wont retry'));
            }

            return Promise.reject(new Error(`Test ${num}`));
          },
          { retries: 3 },
          context,
        ),
      );
    } catch (err) {
      assertDeepEqual('Wont retry', (err as Error).message);
    }
  });

  it('bail + return', async () => {
    const { context, settle, sleep } = retryTimeline();
    let error: Error | undefined;

    try {
      await settle(
        Promise.resolve(
          asyncRetry(
            async (_num, bail) => {
              await sleep(200);
              await sleep(200);
              bail(new Error('woot'));
            },
            {},
            context,
          ),
        ),
      );
    } catch (err) {
      error = err as Error;
    }

    assertDeepEqual(error!.message, 'woot');
  });

  it('bail error', async () => {
    const { context, settle, sleep } = retryTimeline();
    let retries = 0;

    try {
      await settle(
        asyncRetry(
          async () => {
            retries += 1;
            await sleep(100);
            const err = Object.assign(new Error('Wont retry'), { bail: true });
            throw err;
          },
          {
            retries: 3,
            shouldRetryError: (err) => !(err as { bail?: unknown }).bail,
          },
          context,
        ),
      );
    } catch (err) {
      assertDeepEqual('Wont retry', (err as Error).message);
    }

    assertDeepEqual(retries, 1);
  });

  it('with non-async functions', async () => {
    const { context, settle } = retryTimeline();
    try {
      await settle(
        asyncRetry(
          (num) => {
            throw new Error(`Test ${num}`);
          },
          { retries: 2 },
          context,
        ),
      );
    } catch (err) {
      assertDeepEqual('Test 3', (err as Error).message);
    }
  });

  it('return non-async', async () => {
    const val = await asyncRetry(() => 5);
    assertDeepEqual(5, val);
  });

  it('with number of retries', async () => {
    const { context, settle } = retryTimeline();
    let retries = 0;

    try {
      await settle(
        asyncRetry(
          () => fetch('https://www.fakewikipedia.org'),
          {
            retries: 2,
            onRetry: (_err, i) => {
              retries = i;
            },
          },
          context,
        ),
      );
    } catch {
      assertDeepEqual(retries, 2);
    }
  });
});
