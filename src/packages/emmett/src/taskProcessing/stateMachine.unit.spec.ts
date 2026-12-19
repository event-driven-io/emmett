import { describe, it } from 'vitest';
import { EmmettError } from '../errors';
import { assertDeepEqual, assertEqual, assertRejects } from '../testing';
import { asyncAwaiter } from '../utils/promises';
import { stateMachine } from './stateMachine';

type LifecycleStatus =
  'stopped' | 'starting' | 'running' | 'stopping' | 'closing' | 'closed';

type LifecycleEvent = 'start' | 'stop' | 'close';

const lifecycleMachine = (handlers: {
  start?: () => Promise<string | undefined> | string | undefined;
  stop?: () => Promise<void> | void;
  close?: () => Promise<void> | void;
  onAlreadyRunning?: () => void;
}) =>
  stateMachine<LifecycleStatus, LifecycleEvent>({
    initial: 'stopped',
    states: {
      stopped: {
        on: {
          start: 'starting',
          stop: 'stopped',
          close: 'closing',
        },
      },
      starting: {
        run: () => handlers.start?.(),
        then: 'running',
        catch: 'stopping',
      },
      running: {
        on: {
          start: handlers.onAlreadyRunning
            ? { to: 'running', run: () => handlers.onAlreadyRunning!() }
            : 'running',
          stop: 'stopping',
        },
      },
      stopping: {
        run: () => handlers.stop?.(),
        then: 'stopped',
        catch: 'stopped',
      },
      closing: {
        run: () => handlers.close?.(),
        then: 'closed',
        catch: 'closed',
      },
      closed: {
        on: {
          stop: 'closed',
          close: 'closed',
        },
      },
    },
  });

void describe('stateMachine', () => {
  void it('starts in the initial status', () => {
    const machine = lifecycleMachine({});

    assertEqual('stopped', machine.status);
  });

  void it('steps through transient run states and returns the run result', async () => {
    const machine = lifecycleMachine({
      start: () => Promise.resolve('BEGINNING'),
    });

    const observed: LifecycleStatus[] = [];
    const collecting = (async () => {
      for await (const status of machine.transitions()) {
        observed.push(status);
      }
    })();

    const position = await machine.send<string | undefined>('start');
    await machine.send('stop');
    await machine.send('close');
    await collecting;

    assertEqual('BEGINNING', position);
    assertEqual('closed', machine.status);
    assertDeepEqual(
      ['starting', 'running', 'stopping', 'stopped', 'closing', 'closed'],
      observed,
    );
  });

  void it('follows catch into stopping and stopped when start fails, running stop cleanup', async () => {
    let stopRuns = 0;
    const failure = new Error('start boom');
    const machine = lifecycleMachine({
      start: () => Promise.reject(failure),
      stop: () => {
        stopRuns++;
      },
    });

    const observed: LifecycleStatus[] = [];
    const collecting = (async () => {
      for await (const status of machine.transitions()) {
        observed.push(status);
        if (status === 'stopped') break;
      }
    })();

    await assertRejects(
      machine.send('start'),
      (error: unknown) => error === failure,
    );
    await collecting;

    assertEqual('stopped', machine.status);
    assertEqual(1, stopRuns);
    assertDeepEqual(['starting', 'stopping', 'stopped'], observed);
  });

  void it('combines start and stop errors into an AggregateError when both throw', async () => {
    const startError = new Error('start failed');
    const stopError = new Error('stop failed');
    const machine = lifecycleMachine({
      start: () => Promise.reject(startError),
      stop: () => Promise.reject(stopError),
    });

    await assertRejects(
      machine.send('start'),
      (error: unknown) =>
        error instanceof AggregateError &&
        error.errors.length === 2 &&
        error.errors[0] === startError &&
        error.errors[1] === stopError,
    );

    assertEqual('stopped', machine.status);
  });

  void it('still reaches stopped and closed when stop or close handlers throw', async () => {
    const stopError = new Error('release failed');
    const closeError = new Error('onClose failed');
    const machine = lifecycleMachine({
      stop: () => Promise.reject(stopError),
      close: () => Promise.reject(closeError),
    });

    await machine.send('start');

    await assertRejects(
      machine.send('stop'),
      (error: unknown) => error === stopError,
    );
    assertEqual('stopped', machine.status);

    await assertRejects(
      machine.send('close'),
      (error: unknown) => error === closeError,
    );
    assertEqual('closed', machine.status);
  });

  void it('treats same-state edges as no-ops and runs optional self-edge handlers', async () => {
    let startRuns = 0;
    let stopRuns = 0;
    let alreadyRunningCalls = 0;
    const machine = lifecycleMachine({
      start: () => {
        startRuns++;
        return 'BEGINNING';
      },
      stop: () => {
        stopRuns++;
      },
      onAlreadyRunning: () => {
        alreadyRunningCalls++;
      },
    });

    await machine.send('stop');
    assertEqual(0, stopRuns);

    await machine.send('start');
    const second = await machine.send<string | undefined>('start');

    assertEqual(undefined, second);
    assertEqual(1, startRuns);
    assertEqual(1, alreadyRunningCalls);

    await machine.send('stop');
    await machine.send('close');
    await machine.send('stop');
    await machine.send('close');

    assertEqual(1, stopRuns);
    assertEqual('closed', machine.status);
  });

  void it('rejects disallowed events with EmmettError immediately when unreachable', async () => {
    const closeEntered = asyncAwaiter<void>();
    const finishClose = asyncAwaiter<void>();
    const machine = lifecycleMachine({
      close: async () => {
        closeEntered.resolve();
        await finishClose.wait;
      },
    });

    const closing = machine.send('close');
    await closeEntered.wait;

    await assertRejects(
      machine.send('start'),
      (error: unknown) => error instanceof EmmettError,
    );

    finishClose.resolve();
    await closing;

    await assertRejects(
      machine.send('start'),
      (error: unknown) => error instanceof EmmettError,
    );
  });

  void it('joins concurrent calls for the same event with the exact same promise', async () => {
    const startEntered = asyncAwaiter<void>();
    const finishStart = asyncAwaiter<void>();
    let startRuns = 0;
    const machine = lifecycleMachine({
      start: async () => {
        startRuns++;
        startEntered.resolve();
        await finishStart.wait;
        return 'BEGINNING';
      },
    });

    const first = machine.send<string | undefined>('start');
    await startEntered.wait;
    const second = machine.send<string | undefined>('start');

    assertEqual(first, second);

    finishStart.resolve();
    const results = await Promise.all([first, second]);

    assertDeepEqual(['BEGINNING', 'BEGINNING'], results);
    assertEqual(1, startRuns);
  });

  void it('serializes overlapping events in FIFO order and joins duplicate queued events', async () => {
    const stopEntered = asyncAwaiter<void>();
    const finishStop = asyncAwaiter<void>();
    let startRuns = 0;
    const machine = lifecycleMachine({
      start: () => {
        startRuns++;
        return 'BEGINNING';
      },
      stop: async () => {
        stopEntered.resolve();
        await finishStop.wait;
      },
    });

    await machine.send('start');

    const stopping = machine.send('stop');
    await stopEntered.wait;

    const firstRestart = machine.send<string | undefined>('start');
    const secondRestart = machine.send<string | undefined>('start');
    assertEqual(firstRestart, secondRestart);

    finishStop.resolve();
    await stopping;
    await Promise.all([firstRestart, secondRestart]);

    assertEqual('running', machine.status);
    assertEqual(2, startRuns);
  });

  void it('does not join an earlier start when a stop was queued between two starts', async () => {
    const startEntered = asyncAwaiter<void>();
    const finishFirstStart = asyncAwaiter<void>();
    let startRuns = 0;
    let stopRuns = 0;
    const machine = lifecycleMachine({
      start: async () => {
        startRuns++;
        if (startRuns === 1) {
          startEntered.resolve();
          await finishFirstStart.wait;
        }
        return `run-${startRuns}`;
      },
      stop: () => {
        stopRuns++;
      },
    });

    const firstStart = machine.send<string>('start');
    await startEntered.wait;
    const stopping = machine.send('stop');
    const secondStart = machine.send<string>('start');

    assertEqual(true, firstStart !== secondStart);

    finishFirstStart.resolve();
    const [r1, , r2] = await Promise.all([firstStart, stopping, secondStart]);

    assertEqual('run-1', r1);
    assertEqual('run-2', r2);
    assertEqual(2, startRuns);
    assertEqual(1, stopRuns);
    assertEqual('running', machine.status);
  });

  void it('passes typed payloads to state run handlers', async () => {
    const seen: string[] = [];
    const machine = stateMachine<'idle' | 'working' | 'done', 'go', string>({
      initial: 'idle',
      states: {
        idle: { on: { go: 'working' } },
        working: {
          run: (payload) => {
            seen.push(payload);
            return payload.toUpperCase();
          },
          then: 'done',
        },
        done: {},
      },
    });

    const result = await machine.send<string>('go', 'hello');

    assertEqual('HELLO', result);
    assertDeepEqual(['hello'], seen);
  });

  void it('runs onEnter synchronously right after updating status', async () => {
    let statusDuringEnter: LifecycleStatus | undefined;
    const machine = stateMachine<LifecycleStatus, LifecycleEvent>({
      initial: 'stopped',
      states: {
        stopped: { on: { start: 'starting' } },
        starting: {
          run: () => Promise.resolve(),
          then: 'running',
        },
        running: {
          onEnter: () => {
            statusDuringEnter = machine.status;
          },
          on: { stop: 'stopping' },
        },
        stopping: { run: () => Promise.resolve(), then: 'stopped' },
        closing: { run: () => Promise.resolve(), then: 'closed' },
        closed: {},
      },
    });

    await machine.send('start');

    assertEqual('running', statusDuringEnter);
  });

  void it('resolves when immediately if already matching, or on a future transition', async () => {
    const machine = lifecycleMachine({});

    assertEqual('stopped', await machine.when('stopped'));

    const waitRunning = machine.when('running');
    await machine.send('start');

    assertEqual('running', await waitRunning);
  });

  void it('rejects when if the machine reaches a terminal state before matching', async () => {
    const machine = lifecycleMachine({});

    const waitRunning = machine.when('running');
    await machine.send('close');

    await assertRejects(
      waitRunning,
      (error: unknown) => error instanceof EmmettError,
    );
    await assertRejects(
      machine.when('running'),
      (error: unknown) => error instanceof EmmettError,
    );
  });

  void it('completes transitions immediately when already in a terminal state', async () => {
    const machine = lifecycleMachine({});
    await machine.send('close');

    const observed: LifecycleStatus[] = [];
    for await (const status of machine.transitions()) {
      observed.push(status);
    }

    assertDeepEqual([], observed);
  });
});
