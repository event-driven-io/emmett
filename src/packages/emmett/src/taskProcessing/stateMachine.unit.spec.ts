import { describe, it } from 'vitest';
import { EmmettError } from '../errors';
import { assertDeepEqual, assertEqual, assertRejects } from '../testing';
import { asyncAwaiter } from '../utils/promises';
import { stateMachine } from './stateMachine';

type LifecycleStatus =
  'stopped' | 'starting' | 'running' | 'stopping' | 'closing' | 'closed';

type LifecycleEvent = 'start' | 'stop' | 'close';

const lifecycleMachine = (handlers: {
  start?: (
    signal: AbortSignal,
  ) => Promise<string | undefined> | string | undefined;
  stop?: () => Promise<void> | void;
  close?: () => Promise<void> | void;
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
        run: (_payload, signal) => handlers.start?.(signal),
        then: 'running',
        catch: 'stopping',
        on: {
          stop: 'stopping',
          close: ['stopping', 'closing'],
        },
      },
      running: {
        on: {
          start: 'running',
          stop: 'stopping',
          close: ['stopping', 'closing'],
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

  void it('treats same-state edges as no-ops', async () => {
    let startRuns = 0;
    let stopRuns = 0;
    const machine = lifecycleMachine({
      start: () => {
        startRuns++;
        return 'BEGINNING';
      },
      stop: () => {
        stopRuns++;
      },
    });

    await machine.send('stop');
    assertEqual(0, stopRuns);

    await machine.send('start');
    const second = await machine.send<string | undefined>('start');

    assertEqual(undefined, second);
    assertEqual(1, startRuns);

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
    const machine = stateMachine<LifecycleStatus, LifecycleEvent>({
      initial: 'stopped',
      states: {
        stopped: { on: { start: 'starting', stop: 'stopped' } },
        starting: {
          run: async () => {
            startRuns++;
            if (startRuns === 1) {
              startEntered.resolve();
              await finishFirstStart.wait;
            }
            return `run-${startRuns}`;
          },
          then: 'running',
        },
        running: { on: { stop: 'stopping' } },
        stopping: {
          run: () => {
            stopRuns++;
          },
          then: 'stopped',
        },
        closing: { then: 'closed' },
        closed: {},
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

  void it('aborts an active run when the active state allows the incoming event, waits for it to settle, and transitions cleanly', async () => {
    const startEntered = asyncAwaiter<void>();
    const finishStart = asyncAwaiter<void>();
    let observedSignalAborted = false;
    let stopRuns = 0;

    const machine = lifecycleMachine({
      start: async (signal) => {
        startEntered.resolve();
        await finishStart.wait;
        observedSignalAborted = signal.aborted;
        return 'BEGINNING';
      },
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

    const starting = machine.send<string | undefined>('start');
    await startEntered.wait;

    let stopResolved = false;
    const stopping = machine.send('stop').then(() => {
      stopResolved = true;
    });
    await Promise.resolve();
    assertEqual(false, stopResolved);

    finishStart.resolve();
    const startResult = await starting;
    await stopping;
    await collecting;

    assertEqual(undefined, startResult);
    assertEqual(true, observedSignalAborted);
    assertEqual(1, stopRuns);
    assertEqual('stopped', machine.status);
    assertDeepEqual(['starting', 'stopping', 'stopped'], observed);
  });

  void it('aborts a queued start when stop arrives while an earlier stop is still running', async () => {
    const stopEntered = asyncAwaiter<void>();
    const finishStop = asyncAwaiter<void>();
    let startRuns = 0;
    let stopRuns = 0;

    const machine = lifecycleMachine({
      start: () => {
        startRuns++;
        return 'BEGINNING';
      },
      stop: async () => {
        stopRuns++;
        stopEntered.resolve();
        await finishStop.wait;
      },
    });

    await machine.send('start');

    const firstStop = machine.send('stop');
    await stopEntered.wait;

    const queuedStart = machine.send<string | undefined>('start');
    const secondStop = machine.send('stop');

    assertEqual(firstStop, secondStop);

    finishStop.resolve();
    const [, , queuedResult] = await Promise.all([
      firstStop,
      secondStop,
      queuedStart,
    ]);

    assertEqual(undefined, queuedResult);
    assertEqual(1, startRuns);
    assertEqual(1, stopRuns);
    assertEqual('stopped', machine.status);
  });

  void it('does not abort stopping when start arrives because stopping declares no on handler', async () => {
    const stopEntered = asyncAwaiter<void>();
    const finishStop = asyncAwaiter<void>();
    let stopSignalAborted = false;
    let startRuns = 0;

    const machine = stateMachine<LifecycleStatus, LifecycleEvent>({
      initial: 'stopped',
      states: {
        stopped: { on: { start: 'starting', stop: 'stopped' } },
        starting: {
          run: () => {
            startRuns++;
          },
          then: 'running',
          on: { stop: 'stopping' },
        },
        running: { on: { stop: 'stopping' } },
        stopping: {
          run: async (_payload, signal) => {
            stopEntered.resolve();
            await finishStop.wait;
            stopSignalAborted = signal.aborted;
          },
          then: 'stopped',
        },
        closing: { then: 'closed' },
        closed: {},
      },
    });

    await machine.send('start');
    const stopping = machine.send('stop');
    await stopEntered.wait;

    const restarting = machine.send('start');
    finishStop.resolve();
    await Promise.all([stopping, restarting]);

    assertEqual(false, stopSignalAborted);
    assertEqual(2, startRuns);
    assertEqual('running', machine.status);
  });

  void it('does not interrupt a non-running self-edge event when close is queued immediately after stop', async () => {
    let closeRuns = 0;
    const machine = lifecycleMachine({
      close: () => {
        closeRuns++;
      },
    });

    const stopping = machine.send('stop');
    const closing = machine.send('close');

    await Promise.all([stopping, closing]);

    assertEqual(1, closeRuns);
    assertEqual('closed', machine.status);
  });

  void it('rejects start immediately once stop and close are queued together', async () => {
    const stopEntered = asyncAwaiter<void>();
    const finishStop = asyncAwaiter<void>();
    const machine = lifecycleMachine({
      stop: async () => {
        stopEntered.resolve();
        await finishStop.wait;
      },
    });

    await machine.send('start');

    const stopping = machine.send('stop');
    const closing = machine.send('close');
    await stopEntered.wait;

    await assertRejects(
      machine.send('start'),
      (error: unknown) => error instanceof EmmettError,
    );

    finishStop.resolve();
    await Promise.all([stopping, closing]);
    assertEqual('closed', machine.status);
  });

  void it('steps through chained transition targets in order and combines errors across steps', async () => {
    const stopError = new Error('stop failed');
    const closeError = new Error('close failed');
    const machine = lifecycleMachine({
      stop: () => Promise.reject(stopError),
      close: () => Promise.reject(closeError),
    });

    const observed: LifecycleStatus[] = [];
    const collecting = (async () => {
      for await (const status of machine.transitions()) {
        observed.push(status);
      }
    })();

    await machine.send('start');
    await assertRejects(
      machine.send('close'),
      (error: unknown) =>
        error instanceof AggregateError &&
        error.errors.length === 2 &&
        error.errors[0] === stopError &&
        error.errors[1] === closeError,
    );
    await collecting;

    assertDeepEqual(
      ['starting', 'running', 'stopping', 'stopped', 'closing', 'closed'],
      observed,
    );
    assertEqual('closed', machine.status);
  });

  void it('rejects start immediately during the stopping phase of a chained close', async () => {
    const stopEntered = asyncAwaiter<void>();
    const finishStop = asyncAwaiter<void>();
    const machine = lifecycleMachine({
      stop: async () => {
        stopEntered.resolve();
        await finishStop.wait;
      },
    });

    await machine.send('start');

    const closing = machine.send('close');
    await stopEntered.wait;

    await assertRejects(
      machine.send('start'),
      (error: unknown) => error instanceof EmmettError,
    );

    finishStop.resolve();
    await closing;
    assertEqual('closed', machine.status);
  });

  void it('stops a chained transition when an earlier step catches into a different state than its then target', async () => {
    const initError = new Error('init failed');
    let startRuns = 0;
    const machine = stateMachine<
      'uninitialized' | 'initializing' | 'stopped' | 'starting' | 'running',
      'init' | 'start'
    >({
      initial: 'uninitialized',
      states: {
        uninitialized: {
          on: {
            init: 'initializing',
            start: ['initializing', 'starting'],
          },
        },
        initializing: {
          run: () => Promise.reject(initError),
          then: 'stopped',
          catch: 'uninitialized',
        },
        stopped: {
          on: { start: 'starting' },
        },
        starting: {
          run: () => {
            startRuns++;
          },
          then: 'running',
        },
        running: {},
      },
    });

    await assertRejects(
      machine.send('start'),
      (error: unknown) => error === initError,
    );

    assertEqual('uninitialized', machine.status);
    assertEqual(0, startRuns);
  });

  void it('resolves to undefined immediately when send is called with an already aborted signal on a valid transition, and rejects on a disallowed state', async () => {
    let startRuns = 0;
    const machine = lifecycleMachine({
      start: () => {
        startRuns++;
        return 'BEGINNING';
      },
    });
    const controller = new AbortController();
    controller.abort(new EmmettError('caller aborted'));

    const result = await machine.send<string | undefined>('start', undefined, {
      abort: { signal: controller.signal },
    });

    assertEqual(undefined, result);
    assertEqual('stopped', machine.status);
    assertEqual(0, startRuns);

    await machine.send('close');
    await assertRejects(
      machine.send('start', undefined, { signal: controller.signal }),
      (error: unknown) => error instanceof EmmettError,
    );
  });

  void it('propagates a non-abort error thrown by an active step even when its caller signal aborted', async () => {
    const startEntered = asyncAwaiter<void>();
    const finishStart = asyncAwaiter<void>();
    const stepFailure = new Error('step failed');
    let stopRuns = 0;
    const machine = lifecycleMachine({
      start: async () => {
        startEntered.resolve();
        await finishStart.wait;
        throw stepFailure;
      },
      stop: () => {
        stopRuns++;
      },
    });

    const controller = new AbortController();
    const starting = machine.send<string | undefined>('start', undefined, {
      signal: controller.signal,
    });
    await startEntered.wait;

    controller.abort(new EmmettError('caller aborted'));
    finishStart.resolve();

    await assertRejects(starting, (error: unknown) => error === stepFailure);
    assertEqual('stopped', machine.status);
    assertEqual(1, stopRuns);
  });

  void it('cancels a queued event when its caller signal aborts before it starts', async () => {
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

    const controller = new AbortController();
    const restarting = machine.send<string | undefined>('start', undefined, {
      abort: { signal: controller.signal },
    });

    controller.abort(new EmmettError('cancelled while queued'));

    const result = await restarting;

    finishStop.resolve();
    await stopping;

    assertEqual(undefined, result);
    assertEqual('stopped', machine.status);
    assertEqual(1, startRuns);
  });

  void it('aborts an active run when its caller signal aborts, runs catch cleanup, and resolves to undefined', async () => {
    const startEntered = asyncAwaiter<void>();
    const finishStart = asyncAwaiter<void>();
    let observedAborted = false;
    let stopRuns = 0;
    const machine = lifecycleMachine({
      start: async (signal) => {
        startEntered.resolve();
        await finishStart.wait;
        observedAborted = signal.aborted;
        signal.throwIfAborted();
        return 'BEGINNING';
      },
      stop: () => {
        stopRuns++;
      },
    });

    const controller = new AbortController();
    const starting = machine.send<string | undefined>('start', undefined, {
      abort: { signal: controller.signal },
    });
    await startEntered.wait;

    controller.abort(new EmmettError('caller cancelled start'));
    finishStart.resolve();

    const result = await starting;

    assertEqual(undefined, result);
    assertEqual(true, observedAborted);
    assertEqual(1, stopRuns);
    assertEqual('stopped', machine.status);
  });

  void it('rejects with the catch cleanup error when caller abort cleanup throws', async () => {
    const startEntered = asyncAwaiter<void>();
    const finishStart = asyncAwaiter<void>();
    const cleanupError = new Error('release failed');
    const machine = lifecycleMachine({
      start: async () => {
        startEntered.resolve();
        await finishStart.wait;
        return 'BEGINNING';
      },
      stop: () => Promise.reject(cleanupError),
    });

    const controller = new AbortController();
    const starting = machine.send('start', undefined, {
      signal: controller.signal,
    });
    await startEntered.wait;

    controller.abort();
    finishStart.resolve();

    await assertRejects(starting, (error: unknown) => error === cleanupError);
    assertEqual('stopped', machine.status);
  });

  void it('routes caller abort to catch cleanup even when the run handler resolves without throwing', async () => {
    const startEntered = asyncAwaiter<void>();
    const finishStart = asyncAwaiter<void>();
    let stopRuns = 0;
    const machine = lifecycleMachine({
      start: async () => {
        startEntered.resolve();
        await finishStart.wait;
        return 'BEGINNING';
      },
      stop: () => {
        stopRuns++;
      },
    });

    const controller = new AbortController();
    const starting = machine.send<string | undefined>('start', undefined, {
      signal: controller.signal,
    });
    await startEntered.wait;

    controller.abort(new EmmettError('caller cancelled without handler throw'));
    finishStart.resolve();

    const result = await starting;

    assertEqual(undefined, result);
    assertEqual(1, stopRuns);
    assertEqual('stopped', machine.status);
  });

  void it('skips later chained steps when caller signal aborts before they run', async () => {
    const initEntered = asyncAwaiter<void>();
    const finishInit = asyncAwaiter<void>();
    let startRuns = 0;
    const machine = stateMachine<
      'uninitialized' | 'initializing' | 'stopped' | 'starting' | 'running',
      'start'
    >({
      initial: 'uninitialized',
      states: {
        uninitialized: { on: { start: ['initializing', 'starting'] } },
        initializing: {
          run: async () => {
            initEntered.resolve();
            await finishInit.wait;
          },
          then: 'stopped',
          catch: 'uninitialized',
        },
        stopped: { on: { start: 'starting' } },
        starting: {
          run: () => {
            startRuns++;
          },
          then: 'running',
          catch: 'stopped',
        },
        running: {},
      },
    });

    const controller = new AbortController();
    const starting = machine.send('start', undefined, {
      signal: controller.signal,
    });
    await initEntered.wait;

    controller.abort(new EmmettError('aborted during init'));
    finishInit.resolve();

    const result = await starting;

    assertEqual(undefined, result);
    assertEqual(0, startRuns);
    assertEqual('uninitialized', machine.status);
  });

  void it('gives onEnter a per-visit signal that aborts on state exit and runs its cleanup function', async () => {
    const signals: AbortSignal[] = [];
    const events: string[] = [];

    const machine = stateMachine<LifecycleStatus, LifecycleEvent>({
      initial: 'stopped',
      states: {
        stopped: { on: { start: 'starting' } },
        starting: {
          run: () => Promise.resolve(),
          then: 'running',
        },
        running: {
          onEnter: (signal) => {
            const visit = signals.length + 1;
            signals.push(signal);
            events.push(`enter-${visit}`);
            signal.addEventListener('abort', () => {
              events.push(`abort-${visit}:${machine.status}`);
            });
            return () => {
              events.push(`cleanup-${visit}:${machine.status}`);
            };
          },
          on: { stop: 'stopping' },
        },
        stopping: { run: () => Promise.resolve(), then: 'stopped' },
        closing: { run: () => Promise.resolve(), then: 'closed' },
        closed: {},
      },
    });

    await machine.send('start');
    assertEqual(1, signals.length);
    assertEqual(false, signals[0]!.aborted);

    await machine.send('stop');
    assertEqual(true, signals[0]!.aborted);

    await machine.send('start');
    assertEqual(2, signals.length);
    assertEqual(true, signals[0]!.aborted);
    assertEqual(false, signals[1]!.aborted);
    assertDeepEqual(
      ['enter-1', 'abort-1:stopping', 'cleanup-1:stopping', 'enter-2'],
      events,
    );
  });

  void it('runs inState only when in the matching state with that visit signal', async () => {
    const machine = lifecycleMachine({});

    const skipped = machine.inState('running', () => 'ran');
    assertEqual(undefined, skipped);

    await machine.send('start');
    let firstSignal: AbortSignal | undefined;
    const ran = machine.inState('running', (signal) => {
      firstSignal = signal;
      return 'first-run';
    });

    assertEqual('first-run', ran);
    assertEqual(false, firstSignal?.aborted);

    await machine.send('stop');
    assertEqual(true, firstSignal?.aborted);
    assertEqual(
      undefined,
      machine.inState('running', () => 'should-not-run'),
    );

    await machine.send('start');
    let secondSignal: AbortSignal | undefined;
    machine.inState('running', (signal) => {
      secondSignal = signal;
    });

    assertEqual(true, firstSignal?.aborted);
    assertEqual(false, secondSignal?.aborted);
  });

  void it('does not interrupt a resting state run when another event arrives before it finishes', async () => {
    const onStopEntered = asyncAwaiter<void>();
    const finishOnStop = asyncAwaiter<void>();
    let onStopSignalAborted = false;
    const order: string[] = [];

    const machine = stateMachine<LifecycleStatus, LifecycleEvent>({
      initial: 'stopped',
      states: {
        stopped: {
          run: async (_payload, signal) => {
            order.push('onStop:start');
            onStopEntered.resolve();
            await finishOnStop.wait;
            onStopSignalAborted = signal.aborted;
            order.push('onStop:end');
          },
          on: {
            start: 'starting',
            stop: 'stopped',
            close: 'closing',
          },
        },
        starting: {
          run: () => {
            order.push('start');
          },
          then: 'running',
          on: { stop: 'stopping', close: ['stopping', 'closing'] },
        },
        running: {
          on: { stop: 'stopping', close: ['stopping', 'closing'] },
        },
        stopping: {
          run: () => {
            order.push('stop');
          },
          then: 'stopped',
          catch: 'stopped',
        },
        closing: {
          run: () => {
            order.push('close');
          },
          then: 'closed',
          catch: 'closed',
        },
        closed: {
          on: { stop: 'closed', close: 'closed' },
        },
      },
    });

    await machine.send('start');
    const stopping = machine.send('stop');
    await onStopEntered.wait;

    const closing = machine.send('close');
    finishOnStop.resolve();

    await Promise.all([stopping, closing]);

    assertEqual(false, onStopSignalAborted);
    assertDeepEqual(
      ['start', 'stop', 'onStop:start', 'onStop:end', 'close'],
      order,
    );
    assertEqual('closed', machine.status);
  });

  void it('queues a new send instead of deduplicating against a failed entry unwinding through catch', async () => {
    const stopEntered = asyncAwaiter<void>();
    const finishStop = asyncAwaiter<void>();
    const startError = new Error('boom');
    let starts = 0;

    const machine = lifecycleMachine({
      start: () => {
        starts++;
        return starts === 1
          ? Promise.reject(startError)
          : Promise.resolve('BEGINNING');
      },
      stop: async () => {
        if (starts === 1) {
          stopEntered.resolve();
          await finishStop.wait;
        }
      },
    });

    const first = machine.send<string>('start');
    await stopEntered.wait;

    const second = machine.send<string>('start');
    assertEqual(true, second !== first);

    finishStop.resolve();
    await assertRejects(first, (error: unknown) => error === startError);
    const result = await second;

    assertEqual('BEGINNING', result);
    assertEqual(2, starts);
    assertEqual('running', machine.status);
  });
});
