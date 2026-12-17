import { describe, it } from 'vitest';
import * as retry from './retry';

describe('retry forever', () => {
  it('testForeverUsesFirstTimeout', async () => {
    const operation = retry.operation({
      retries: 0,
      minTimeout: 100,
      maxTimeout: 100,
      forever: true,
    });

    await new Promise<void>((finished) => {
      operation.attempt((numAttempt) => {
        const err = new Error('foo');
        if (numAttempt == 10) {
          operation.stop();
          finished();
        }

        if (operation.retry(err)) {
          return;
        }
      });
    });
  });
});
