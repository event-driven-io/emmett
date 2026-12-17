import { describe, it, onTestFinished } from 'vitest';
import { assertDeepEqual, assertEqual } from '../testing';
import { asyncRetry } from './retry';

void describe('asyncRetry', () => {
  void it('waits between attempts with a valid delay when a timeout option is undefined', async () => {
    const warnings: string[] = [];
    const collectWarning = (warning: Error) => warnings.push(warning.name);
    process.on('warning', collectWarning);
    onTestFinished(() => {
      process.off('warning', collectWarning);
    });

    let attempts = 0;
    const result = await asyncRetry(() => Promise.resolve(++attempts), {
      retries: 1,
      minTimeout: 0,
      maxTimeout: undefined,
      shouldRetryResult: (attempt) => attempt < 2,
    });

    assertEqual(2, result);
    assertDeepEqual([], warnings);
  });
});
