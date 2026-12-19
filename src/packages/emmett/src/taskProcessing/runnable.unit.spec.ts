import { describe, it } from 'vitest';
import { EmmettError } from '../errors';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertRejects,
  assertTrue,
} from '../testing';
import { asyncAwaiter } from '../utils/promises';
import { runnable, type RunnableStatus } from './runnable';

describe('runnable', () => {
  void it('moves through stopped, starting, running, stopping, stopped, closing, and closed', async () => {
    const startGate = asyncAwaiter<void>();
    const stopGate = asyncAwaiter<void>();
    const closeGate = asyncAwaiter<void>();
    const observed: RunnableStatus[] = [];

    const controller = runnable<void, string, void, void>({
      onStart: async () => {
        await startGate.wait;
        return 'started';
      },
      onStop: async () => {
        await stopGate.wait;
      },
      onClose: async (_args, { runStop, markClosed }) => {
        if (runStop) await runStop();
        await closeGate.wait;
        markClosed();
      },
      closedError: () => new EmmettError('closed'),
      stoppedWhileStartingError: () => new EmmettError('stopped'),
    });

    const collecting = (async () => {
      for await (const status of controller.transitions()) {
        observed.push(status);
      }
    })();

    assertEqual('stopped', controller.status);
    assertFalse(controller.isRunning);

    const starting = controller.start(undefined);
    assertEqual('starting', controller.status);
    assertTrue(controller.isRunning);

    startGate.resolve();
    assertEqual('started', await starting);
    assertEqual('running', controller.status);
    assertTrue(controller.isRunning);

    const stopping = controller.stop(undefined);
    assertEqual('stopping', controller.status);
    assertTrue(controller.isRunning);

    stopGate.resolve();
    await stopping;
    assertEqual('stopped', controller.status);
    assertFalse(controller.isRunning);

    const closing = controller.close(undefined);
    assertEqual('closing', controller.status);
    assertFalse(controller.isRunning);

    closeGate.resolve();
    await closing;
    await collecting;

    assertEqual('closed', controller.status);
    assertDeepEqual(
      ['starting', 'running', 'stopping', 'stopped', 'closing', 'closed'],
      observed,
    );
  });

  void it('shares one promise across concurrent start calls while starting', async () => {
    const gate = asyncAwaiter<void>();
    let starts = 0;

    const controller = runnable<void, number, void, void>({
      onStart: async () => {
        starts++;
        await gate.wait;
        return starts;
      },
      onStop: () => Promise.resolve(),
      onClose: async (_args, { runStop, markClosed }) => {
        if (runStop) await runStop();
        markClosed();
      },
      closedError: () => new EmmettError('closed'),
      stoppedWhileStartingError: () => new EmmettError('stopped'),
    });

    const first = controller.start(undefined);
    const second = controller.start(undefined);
    gate.resolve();

    const [r1, r2] = await Promise.all([first, second]);
    assertEqual(1, starts);
    assertEqual(1, r1);
    assertEqual(1, r2);
  });

  void it('aborts an in-flight start on stop and runs onStop after it settles', async () => {
    const started = asyncAwaiter<void>();
    const finishStart = asyncAwaiter<void>();
    const order: string[] = [];
    let aborted = false;

    const controller = runnable<void, void, void, void>({
      onStart: async (_args, signal) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          order.push('aborted');
        });
        started.resolve();
        await finishStart.wait;
        order.push('startSettled');
        if (signal.aborted) throw new EmmettError('cancelled');
      },
      onStop: async (_args, { awaitStart }) => {
        await awaitStart();
        order.push('onStop');
      },
      onClose: async (_args, { runStop, markClosed }) => {
        if (runStop) await runStop();
        markClosed();
      },
      closedError: () => new EmmettError('closed'),
      stoppedWhileStartingError: () => new EmmettError('stopped'),
    });

    const starting = controller.start(undefined);
    await started.wait;

    const stopping = controller.stop(undefined);
    assertTrue(aborted);

    finishStart.resolve();
    await assertRejects(
      starting,
      (err: EmmettError) => err instanceof EmmettError,
    );
    await stopping;

    assertEqual('stopped', controller.status);
    assertDeepEqual(['aborted', 'startSettled', 'onStop'], order);
  });

  void it('queues one start during stopping and begins it after stop finishes even if stop threw', async () => {
    const stopGate = asyncAwaiter<void>();
    let starts = 0;

    const controller = runnable<void, number, void, void>({
      onStart: () => Promise.resolve(++starts),
      onStop: async () => {
        await stopGate.wait;
        throw new EmmettError('stop boom');
      },
      onClose: async (_args, { runStop, markClosed }) => {
        if (runStop) await runStop();
        markClosed();
      },
      closedError: () => new EmmettError('closed'),
      stoppedWhileStartingError: () => new EmmettError('stopped'),
    });

    await controller.start(undefined);
    const stopping = controller.stop(undefined);
    const queued1 = controller.start(undefined);
    const queued2 = controller.start(undefined);

    stopGate.resolve();

    await assertRejects(
      stopping,
      (err: EmmettError) => err.message === 'stop boom',
    );
    const [r1, r2] = await Promise.all([queued1, queued2]);

    assertEqual(2, starts);
    assertEqual(2, r1);
    assertEqual(2, r2);
    assertEqual('running', controller.status);
  });

  void it('cancels a queued start when another stop arrives during stopping', async () => {
    const stopGate = asyncAwaiter<void>();
    let starts = 0;

    const controller = runnable<void, number, void, void>({
      onStart: () => Promise.resolve(++starts),
      onStop: async () => {
        await stopGate.wait;
      },
      onClose: async (_args, { runStop, markClosed }) => {
        if (runStop) await runStop();
        markClosed();
      },
      closedError: () => new EmmettError('closed'),
      stoppedWhileStartingError: () =>
        new EmmettError('stopped while starting'),
    });

    await controller.start(undefined);
    const stop1 = controller.stop(undefined);
    const queued = controller.start(undefined);
    const stop2 = controller.stop(undefined);

    stopGate.resolve();

    await assertRejects(
      queued,
      (err: EmmettError) => err.message === 'stopped while starting',
    );
    await Promise.all([stop1, stop2]);

    assertEqual(1, starts);
    assertEqual('stopped', controller.status);
  });

  void it('cancels a queued start on close, runs close once, and rejects start after close', async () => {
    const stopGate = asyncAwaiter<void>();
    let closeCalls = 0;

    const controller = runnable<void, void, void, void>({
      onStart: () => Promise.resolve(),
      onStop: async () => {
        await stopGate.wait;
      },
      onClose: async (_args, { runStop, markClosed }) => {
        closeCalls++;
        if (runStop) await runStop();
        markClosed();
      },
      closedError: () => new EmmettError('already closed'),
      stoppedWhileStartingError: () => new EmmettError('stopped'),
    });

    await controller.start(undefined);
    const stopping = controller.stop(undefined);
    const queued = controller.start(undefined);
    const close1 = controller.close(undefined);
    const close2 = controller.close(undefined);

    stopGate.resolve();

    await assertRejects(
      queued,
      (err: EmmettError) => err.message === 'already closed',
    );
    await Promise.all([stopping, close1, close2]);
    await assertRejects(
      controller.start(undefined),
      (err: EmmettError) => err.message === 'already closed',
    );

    assertEqual(1, closeCalls);
    assertEqual('closed', controller.status);
  });

  void it('supports restarting when canRestart returns true while running, and stopping when hasWorkToStop returns true while stopped', async () => {
    let deactivated = false;
    let heldLock = false;
    let starts = 0;
    let stops = 0;

    const controller = runnable<void, number, void, void>({
      onStart: () => {
        starts++;
        deactivated = false;
        heldLock = true;
        return Promise.resolve(starts);
      },
      onStop: () => {
        stops++;
        heldLock = false;
        return Promise.resolve();
      },
      onClose: async (_args, { runStop, markClosed }) => {
        if (runStop) await runStop();
        markClosed();
      },
      canRestart: () => deactivated,
      hasWorkToStop: () => heldLock,
      closedError: () => new EmmettError('closed'),
      stoppedWhileStartingError: () => new EmmettError('stopped'),
    });

    await controller.start(undefined);
    deactivated = true;

    const restarted = await controller.start(undefined);
    assertEqual(2, restarted);

    await controller.stop(undefined);
    assertEqual(1, stops);

    heldLock = true;
    await controller.stop(undefined);
    assertEqual(2, stops);
  });
});
