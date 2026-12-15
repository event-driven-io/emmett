import { describe, it, onTestFinished } from 'vitest';
import { assertDeepEqual, assertEqual } from '../testing';
import { closeable } from './closeable';
import { onShutdown } from './lifecycle';
import { asyncAwaiter } from './promises';

void describe('closeable', () => {
  void it('closes once when it is closed twice at the same time', async () => {
    let closes = 0;
    const resource = closeable(() => {
      closes++;
      return Promise.resolve();
    });

    await Promise.all([resource.close(), resource.close()]);

    assertEqual(1, closes);
  });

  void it('closes when the process receives SIGTERM', async () => {
    const closed = asyncAwaiter();
    await using _resource = closeable(() => {
      closed.resolve();
      return Promise.resolve();
    });

    process.emit('SIGTERM');

    await closed.wait;
  });

  void it('stops listening for SIGTERM once it is closed', async () => {
    const listenersBefore = process.listenerCount('SIGTERM');
    const resource = closeable(() => Promise.resolve());

    await resource.close();

    assertEqual(listenersBefore, process.listenerCount('SIGTERM'));
  });

  void it('closes on SIGTERM in the stage it was given, after the work has finished', async () => {
    const calls: string[] = [];
    const workStarted = asyncAwaiter();
    const workFinished = asyncAwaiter();
    const resourceClosed = asyncAwaiter();

    const resource = closeable(
      () => {
        calls.push('resource');
        resourceClosed.resolve();
        return Promise.resolve();
      },
      { stage: 'resources' },
    );
    onTestFinished(() => resource.close());
    const stopWorkOnShutdown = onShutdown(async () => {
      calls.push('work');
      workStarted.resolve();
      await workFinished.wait;
    });
    onTestFinished(stopWorkOnShutdown);

    process.emit('SIGTERM');
    await workStarted.wait;
    assertDeepEqual(['work'], calls);

    workFinished.resolve();
    await resourceClosed.wait;
    assertDeepEqual(['work', 'resource'], calls);
  });

  void it('closes when it leaves an await using block', async () => {
    let closes = 0;
    {
      await using _resource = closeable(() => {
        closes++;
        return Promise.resolve();
      });
    }

    assertEqual(1, closes);
  });
});
