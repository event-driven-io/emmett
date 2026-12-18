import { describe, it } from 'vitest';
import { assertDeepEqual } from '../../testing';
import { asyncRetry as retry } from './asyncRetry';
import { retryTimeline } from './retry.testHelpers';

describe('asyncRetry', () => {
  it('return value', async () => {
    const { context, scheduler, sleep } = retryTimeline();
    const [val] = await Promise.all([
      retry(
        async (_bail, num) => {
          if (num < 2) {
            throw new Error('woot');
          }

          await sleep(50);
          return `woot ${num}`;
        },
        undefined,
        context,
      ),
      scheduler.advanceBy(2_050),
    ]);

    assertDeepEqual('woot 2', val);
  });

  it('return value no await', async () => {
    const val = await retry((_bail, num) => Promise.resolve(num));
    assertDeepEqual(1, val);
  });

  it('chained promise', async () => {
    const { context, settle } = retryTimeline();
    const res = await settle(
      retry(
        (_bail, num) => {
          if (num < 2) {
            return Promise.reject(new Error('retry'));
          }

          return fetch('https://www.wikipedia.org');
        },
        undefined,
        context,
      ),
    );

    assertDeepEqual(200, res.status);
  });

  it('bail', async () => {
    const { context, settle } = retryTimeline();
    try {
      await settle(
        retry(
          (bail, num) => {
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
    const { context, scheduler, sleep } = retryTimeline();
    let error: Error | undefined;

    try {
      await Promise.all([
        Promise.resolve(
          retry(
            async (bail) => {
              await sleep(200);
              await sleep(200);
              bail(new Error('woot'));
            },
            undefined,
            context,
          ),
        ),
        scheduler.advanceBy(400),
      ]);
    } catch (err) {
      error = err as Error;
    }

    assertDeepEqual(error!.message, 'woot');
  });

  it('bail error', async () => {
    const { context, scheduler, sleep } = retryTimeline();
    let retries = 0;

    try {
      await Promise.all([
        retry(
          async () => {
            retries += 1;
            await sleep(100);
            const err = Object.assign(new Error('Wont retry'), { bail: true });
            throw err;
          },
          { retries: 3 },
          context,
        ),
        scheduler.advanceBy(100),
      ]);
    } catch (err) {
      assertDeepEqual('Wont retry', (err as Error).message);
    }

    assertDeepEqual(retries, 1);
  });

  it('with non-async functions', async () => {
    const { context, settle } = retryTimeline();
    try {
      await settle(
        retry(
          (_bail, num) => {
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
    const val = await retry(() => 5);
    assertDeepEqual(5, val);
  });

  it('with number of retries', async () => {
    const { context, settle } = retryTimeline();
    let retries = 0;

    try {
      await settle(
        retry(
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
