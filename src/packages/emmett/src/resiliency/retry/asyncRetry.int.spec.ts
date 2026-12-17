import { describe, it } from 'vitest';
import { assertDeepEqual } from '../../testing';
import { asyncRetry as retry } from './asyncRetry';

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

describe('asyncRetry', () => {
  it('return value', async () => {
    const val = await retry(async (_bail, num) => {
      if (num < 2) {
        throw new Error('woot');
      }

      await sleep(50);
      return `woot ${num}`;
    });

    assertDeepEqual('woot 2', val);
  });

  it('return value no await', async () => {
    const val = await retry((_bail, num) => Promise.resolve(num));
    assertDeepEqual(1, val);
  });

  it('chained promise', async () => {
    const res = await retry((_bail, num) => {
      if (num < 2) {
        return Promise.reject(new Error('retry'));
      }

      return fetch('https://www.wikipedia.org');
    });

    assertDeepEqual(200, res.status);
  });

  it('bail', async () => {
    try {
      await retry(
        (bail, num) => {
          if (num === 2) {
            bail(new Error('Wont retry'));
          }

          return Promise.reject(new Error(`Test ${num}`));
        },
        { retries: 3 },
      );
    } catch (err) {
      assertDeepEqual('Wont retry', (err as Error).message);
    }
  });

  it('bail + return', async () => {
    let error: Error | undefined;

    try {
      await Promise.resolve(
        retry(async (bail) => {
          await sleep(200);
          await sleep(200);
          bail(new Error('woot'));
        }),
      );
    } catch (err) {
      error = err as Error;
    }

    assertDeepEqual(error!.message, 'woot');
  });

  it('bail error', async () => {
    let retries = 0;

    try {
      await retry(
        async () => {
          retries += 1;
          await sleep(100);
          const err = Object.assign(new Error('Wont retry'), { bail: true });
          throw err;
        },
        { retries: 3 },
      );
    } catch (err) {
      assertDeepEqual('Wont retry', (err as Error).message);
    }

    assertDeepEqual(retries, 1);
  });

  it('with non-async functions', async () => {
    try {
      await retry(
        (_bail, num) => {
          throw new Error(`Test ${num}`);
        },
        { retries: 2 },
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
    let retries = 0;

    try {
      await retry(() => fetch('https://www.fakewikipedia.org'), {
        retries: 2,
        onRetry: (_err, i) => {
          retries = i;
        },
      });
    } catch {
      assertDeepEqual(retries, 2);
    }
  });
});
