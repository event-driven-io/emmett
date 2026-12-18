import { describe, expectTypeOf, it } from 'vitest';
import { EmmettError } from '../errors';
import {
  assertDeepEqual,
  assertEqual,
  assertRejects,
  assertThrows,
} from '../testing';
import { stateMachine } from './stateMachine';

type JobState =
  | { readonly status: 'idle' }
  | { readonly status: 'running'; readonly runId: string }
  | { readonly status: 'stopping'; readonly reason: string }
  | { readonly status: 'closed' };

const createJobMachine = (initial: JobState = { status: 'idle' }) =>
  stateMachine<JobState>({
    initial,
    transitions: {
      idle: ['running', 'closed'],
      running: ['stopping', 'idle'],
      stopping: ['idle', 'closed'],
      closed: [],
    },
  });

void describe('stateMachine', () => {
  void it('exposes the initial state and status', () => {
    const machine = createJobMachine();

    assertDeepEqual({ status: 'idle' }, machine.state);
    assertEqual('idle', machine.status);
  });

  void it('transitions along allowed edges and returns the new state', () => {
    const machine = createJobMachine();

    const running = machine.transition({ status: 'running', runId: 'run-1' });
    const stopping = machine.transition({
      status: 'stopping',
      reason: 'shutdown',
    });

    assertDeepEqual({ status: 'running', runId: 'run-1' }, running);
    assertDeepEqual({ status: 'stopping', reason: 'shutdown' }, stopping);
    assertDeepEqual({ status: 'stopping', reason: 'shutdown' }, machine.state);
    assertEqual('stopping', machine.status);
  });

  void it('throws EmmettError on a disallowed transition without changing state', async () => {
    const machine = createJobMachine();
    const observed: JobState[] = [];
    const iterator = machine.transitions();

    assertThrows(
      () => machine.transition({ status: 'stopping', reason: 'invalid' }),
      (error: unknown) => error instanceof EmmettError,
    );
    assertEqual('idle', machine.status);

    machine.transition({ status: 'closed' });
    for await (const state of iterator) {
      observed.push(state);
    }
    assertDeepEqual([{ status: 'closed' }], observed);
  });

  void it('rejects any transition out of a terminal status', () => {
    const machine = createJobMachine({ status: 'closed' });

    assertThrows(
      () => machine.transition({ status: 'idle' }),
      (error: unknown) => error instanceof EmmettError,
    );
    assertEqual('closed', machine.status);
  });

  void it('buffers synchronous transitions made before transitions() is iterated and finishes on terminal status', async () => {
    const machine = createJobMachine();
    const stream = machine.transitions();

    machine.transition({ status: 'running', runId: 'r-1' });
    machine.transition({ status: 'stopping', reason: 'done' });
    machine.transition({ status: 'closed' });

    const observed: JobState[] = [];
    for await (const state of stream) {
      observed.push(state);
    }

    assertDeepEqual(
      [
        { status: 'running', runId: 'r-1' },
        { status: 'stopping', reason: 'done' },
        { status: 'closed' },
      ],
      observed,
    );
  });

  void it('finishes transitions() immediately when already in a terminal status', async () => {
    const machine = createJobMachine({ status: 'closed' });
    const observed: JobState[] = [];

    for await (const state of machine.transitions()) {
      observed.push(state);
    }

    assertDeepEqual([], observed);
  });

  void it('delivers transitions to multiple concurrent subscribers and stops delivering after an early break', async () => {
    const machine = createJobMachine();
    const firstObserved: string[] = [];
    const secondObserved: string[] = [];

    const first = (async () => {
      for await (const state of machine.transitions()) {
        firstObserved.push(state.status);
        if (state.status === 'running') break;
      }
    })();

    const second = (async () => {
      for await (const state of machine.transitions()) {
        secondObserved.push(state.status);
      }
    })();

    machine.transition({ status: 'running', runId: 'r-2' });
    await first;
    machine.transition({ status: 'stopping', reason: 'stop' });
    machine.transition({ status: 'closed' });
    await second;

    assertDeepEqual(['running'], firstObserved);
    assertDeepEqual(['running', 'stopping', 'closed'], secondObserved);
  });

  void it('resolves when(status) immediately when already in that status and narrows the type', async () => {
    const machine = createJobMachine({ status: 'running', runId: 'run-42' });

    const matched = await machine.when('running');

    expectTypeOf(matched).toEqualTypeOf<{
      readonly status: 'running';
      readonly runId: string;
    }>();
    assertDeepEqual({ status: 'running', runId: 'run-42' }, matched);
  });

  void it('waits in when(status) until the target status is reached, including a terminal status', async () => {
    const machine = createJobMachine();

    const waitForRunning = machine.when('running');
    const waitForClosed = machine.when('closed');

    machine.transition({ status: 'running', runId: 'run-7' });
    const running = await waitForRunning;

    machine.transition({ status: 'stopping', reason: 'bye' });
    machine.transition({ status: 'closed' });
    const closed = await waitForClosed;

    assertDeepEqual({ status: 'running', runId: 'run-7' }, running);
    assertDeepEqual({ status: 'closed' }, closed);
  });

  void it('resolves when(predicate) on the current or a future matching state', async () => {
    const machine = createJobMachine();

    const currentMatch = await machine.when((s) => s.status === 'idle');
    assertDeepEqual({ status: 'idle' }, currentMatch);

    const waiting = machine.when(
      (s): s is Extract<JobState, { status: 'running' }> =>
        s.status === 'running' && s.runId === 'target',
    );

    machine.transition({ status: 'running', runId: 'other' });
    machine.transition({ status: 'idle' });
    machine.transition({ status: 'running', runId: 'target' });

    const matched = await waiting;
    expectTypeOf(matched).toEqualTypeOf<{
      readonly status: 'running';
      readonly runId: string;
    }>();
    assertDeepEqual({ status: 'running', runId: 'target' }, matched);
  });

  void it('rejects when() with EmmettError when the terminal status is reached before matching', async () => {
    const machine = createJobMachine();
    const waiting = machine.when('running');

    machine.transition({ status: 'closed' });

    await assertRejects(
      waiting,
      (error: unknown) => error instanceof EmmettError,
    );
  });

  void it('rejects when() immediately with EmmettError when already in a non-matching terminal status', async () => {
    const machine = createJobMachine({ status: 'closed' });

    await assertRejects(
      machine.when('running'),
      (error: unknown) => error instanceof EmmettError,
    );
  });
});
