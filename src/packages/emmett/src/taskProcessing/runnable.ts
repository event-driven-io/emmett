import { asyncAwaiter } from '../utils/promises';
import { stateMachine } from '../utils/stateMachine';

/**
 * Lifecycle status of a {@link Runnable} resource.
 */
export type RunnableStatus =
  'stopped' | 'starting' | 'running' | 'stopping' | 'closing' | 'closed';

/**
 * Context passed to {@link RunnableOptions.onStop}.
 */
export type RunnableStopContext = {
  /** Whether the stop was triggered by `stop()` or as part of `close()`. */
  action: 'stopped' | 'closed';
  /** Waits for an in-flight `start()` (already aborted) to settle. */
  awaitStart: () => Promise<void>;
};

/**
 * Context passed to {@link RunnableOptions.onClose}.
 */
export type RunnableCloseContext<StopArgs> = {
  /**
   * Runs or joins the stop phase when the resource was not already idle.
   * `undefined` when already stopped with no work to stop.
   */
  runStop: ((stopArgs?: StopArgs) => Promise<void>) | undefined;
  /** Transitions the resource from `'closing'` to `'closed'`. */
  markClosed: () => void;
};

/**
 * Options for creating a {@link Runnable} lifecycle controller.
 */
export type RunnableOptions<StartArgs, StartResult, StopArgs, CloseArgs> = {
  /** Starts a new run. Receives an abort signal triggered if `stop()` or `close()` interrupts start. */
  onStart: (args: StartArgs, signal: AbortSignal) => Promise<StartResult>;
  /** Called right after status transitions to `'running'`. */
  onStarted?: (result: StartResult) => void;
  /** Handles a `start()` call while already running (when `canRestart` is false). */
  onAlreadyRunning?: (args: StartArgs) => Promise<StartResult>;
  /** Stops an active or starting run. */
  onStop: (args: StopArgs, context: RunnableStopContext) => Promise<void>;
  /** Closes the resource once. Runs `context.runStop` (if present) and calls `context.markClosed()`. */
  onClose: (
    args: CloseArgs,
    context: RunnableCloseContext<StopArgs>,
  ) => Promise<void>;
  /** Optional predicate allowing `start()` to start again even while status is `'running'`. */
  canRestart?: () => boolean;
  /** Optional predicate indicating `stop()` still has work to release while status is `'stopped'`. */
  hasWorkToStop?: () => boolean;
  /** Error returned when `start()` is called during `'closing'` or `'closed'`. */
  closedError: () => Error;
  /** Error returned when a queued `start()` is cancelled by `stop()`. */
  stoppedWhileStartingError: () => Error;
};

/**
 * Reusable start/stop/close lifecycle controller built on {@link stateMachine}.
 */
export type Runnable<StartArgs, StartResult, StopArgs, CloseArgs> = {
  /** Current lifecycle status. */
  readonly status: RunnableStatus;
  /** `true` while status is `'starting'`, `'running'`, or `'stopping'`. */
  readonly isRunning: boolean;
  /** Async generator yielding each status transition in order, finishing on `'closed'`. */
  readonly transitions: () => AsyncGenerator<RunnableStatus, void, undefined>;
  /** Resolves once the status matches `statusOrPredicate`, or rejects if `'closed'` is reached first. */
  readonly when: (
    statusOrPredicate: RunnableStatus | ((status: RunnableStatus) => boolean),
  ) => Promise<RunnableStatus>;
  /** Starts a run, joining an in-flight start or queuing behind a running stop. */
  readonly start: (args: StartArgs) => Promise<StartResult>;
  /** Stops the current run (aborting an in-flight start or cancelling a queued start). */
  readonly stop: (args: StopArgs) => Promise<void>;
  /** Stops if needed and disposes the resource once. */
  readonly close: (args: CloseArgs) => Promise<void>;
};

type QueuedStart<StartResult> = {
  readonly promise: Promise<StartResult>;
  readonly begin: () => void;
  readonly cancel: (error: Error) => void;
};

type InternalState<StartResult> =
  | { readonly status: 'stopped' }
  | {
      readonly status: 'starting';
      readonly promise: Promise<StartResult>;
      readonly settled: Promise<void>;
      readonly abortController: AbortController;
    }
  | { readonly status: 'running' }
  | {
      readonly status: 'stopping';
      readonly promise: Promise<void>;
      readonly queuedStart?: QueuedStart<StartResult>;
    }
  | {
      readonly status: 'closing';
      readonly promise: Promise<void>;
      readonly stopPromise: Promise<void>;
    }
  | { readonly status: 'closed'; readonly promise: Promise<void> };

/**
 * Creates a reusable {@link Runnable} lifecycle controller coordinating
 * overlapping `start()`, `stop()`, and `close()` calls on top of {@link stateMachine}.
 *
 * @param options Domain callbacks and error factories.
 * @returns A {@link Runnable} controller.
 */
export const runnable = <
  StartArgs = void,
  StartResult = void,
  StopArgs = void,
  CloseArgs = void,
>(
  options: RunnableOptions<StartArgs, StartResult, StopArgs, CloseArgs>,
): Runnable<StartArgs, StartResult, StopArgs, CloseArgs> => {
  const machine = stateMachine<InternalState<StartResult>>({
    initial: { status: 'stopped' },
    transitions: {
      stopped: ['starting', 'stopping', 'closing'],
      starting: ['running', 'stopped', 'stopping', 'closing'],
      running: ['starting', 'stopping', 'closing'],
      stopping: ['stopping', 'stopped', 'starting', 'closing'],
      closing: ['closed'],
      closed: [],
    },
  });

  const beginStart = (
    args: StartArgs,
    abortController: AbortController,
    startRun: ReturnType<typeof asyncAwaiter<StartResult>>,
  ): void => {
    const startSettled = asyncAwaiter<void>();

    machine.transition({
      status: 'starting',
      promise: startRun.wait,
      settled: startSettled.wait,
      abortController,
    });

    const run = (async () => {
      try {
        const result = await options.onStart(args, abortController.signal);
        if (machine.status === 'starting') {
          machine.transition({ status: 'running' });
          options.onStarted?.(result);
        }
        return result;
      } finally {
        if (machine.status === 'starting') {
          machine.transition({ status: 'stopped' });
        }
        startSettled.resolve();
      }
    })();

    run.then(startRun.resolve, startRun.reject);
  };

  const start = (args: StartArgs): Promise<StartResult> => {
    const current = machine.state;

    if (current.status === 'closing' || current.status === 'closed') {
      return Promise.reject(options.closedError());
    }

    if (current.status === 'starting') {
      return current.promise;
    }

    if (current.status === 'running' && !options.canRestart?.()) {
      return options.onAlreadyRunning
        ? options.onAlreadyRunning(args)
        : Promise.resolve(undefined as StartResult);
    }

    if (current.status === 'stopping') {
      if (current.queuedStart) return current.queuedStart.promise;

      const startRun = asyncAwaiter<StartResult>();
      const abortController = new AbortController();

      machine.transition({
        status: 'stopping',
        promise: current.promise,
        queuedStart: {
          promise: startRun.wait,
          begin: () => beginStart(args, abortController, startRun),
          cancel: (error) => {
            abortController.abort();
            startRun.reject(error);
          },
        },
      });
      return startRun.wait;
    }

    const startRun = asyncAwaiter<StartResult>();
    beginStart(args, new AbortController(), startRun);
    return startRun.wait;
  };

  const stop = (args: StopArgs): Promise<void> => {
    const current = machine.state;

    if (current.status === 'closed') return Promise.resolve();

    if (current.status === 'stopped' && !options.hasWorkToStop?.()) {
      return Promise.resolve();
    }

    if (current.status === 'closing') {
      return current.stopPromise;
    }

    if (current.status === 'stopping') {
      if (current.queuedStart) {
        current.queuedStart.cancel(options.stoppedWhileStartingError());
        machine.transition({
          status: 'stopping',
          promise: current.promise,
        });
      }
      return current.promise;
    }

    const inFlightStart = current.status === 'starting' ? current : undefined;
    if (inFlightStart) inFlightStart.abortController.abort();

    const stopRun = asyncAwaiter<void>();
    machine.transition({
      status: 'stopping',
      promise: stopRun.wait,
    });

    const awaitStart = () =>
      inFlightStart ? inFlightStart.settled : Promise.resolve();

    const run = options
      .onStop(args, { action: 'stopped', awaitStart })
      .finally(() => {
        const latest = machine.state;
        if (latest.status === 'stopping') {
          if (latest.queuedStart) {
            latest.queuedStart.begin();
          } else {
            machine.transition({ status: 'stopped' });
          }
        }
      });

    run.then(stopRun.resolve, stopRun.reject);
    return stopRun.wait;
  };

  const close = (args: CloseArgs): Promise<void> => {
    const previous = machine.state;

    if (previous.status === 'closing' || previous.status === 'closed') {
      return previous.promise;
    }

    if (previous.status === 'stopping' && previous.queuedStart) {
      previous.queuedStart.cancel(options.closedError());
    }

    const inFlightStart = previous.status === 'starting' ? previous : undefined;
    if (inFlightStart) inFlightStart.abortController.abort();

    const needsStop =
      previous.status !== 'stopping' &&
      (previous.status !== 'stopped' || (options.hasWorkToStop?.() ?? false));

    const closeRun = asyncAwaiter<void>();
    const stopPhase = needsStop ? asyncAwaiter<void>() : undefined;
    const stopPromise =
      previous.status === 'stopping'
        ? previous.promise
        : stopPhase
          ? stopPhase.wait
          : Promise.resolve();

    machine.transition({
      status: 'closing',
      promise: closeRun.wait,
      stopPromise,
    });

    const awaitStart = () =>
      inFlightStart ? inFlightStart.settled : Promise.resolve();

    const runStop: ((stopArgs?: StopArgs) => Promise<void>) | undefined =
      previous.status === 'stopping'
        ? () => previous.promise
        : stopPhase
          ? (stopArgs) => {
              const stopping = options.onStop(stopArgs as StopArgs, {
                action: 'closed',
                awaitStart,
              });
              stopping.then(stopPhase.resolve, stopPhase.reject);
              return stopping;
            }
          : undefined;

    const markClosed = () => {
      if (machine.status === 'closing') {
        machine.transition({ status: 'closed', promise: closeRun.wait });
      }
    };

    const run = options
      .onClose(args, { runStop, markClosed })
      .finally(markClosed);

    run.then(closeRun.resolve, closeRun.reject);
    return closeRun.wait;
  };

  const transitions = async function* (): AsyncGenerator<
    RunnableStatus,
    void,
    undefined
  > {
    for await (const next of machine.transitions()) {
      yield next.status;
    }
  };

  const when = async (
    statusOrPredicate: RunnableStatus | ((status: RunnableStatus) => boolean),
  ): Promise<RunnableStatus> => {
    const predicate =
      typeof statusOrPredicate === 'function'
        ? (state: InternalState<StartResult>) => statusOrPredicate(state.status)
        : (state: InternalState<StartResult>) =>
            state.status === statusOrPredicate;

    const reached = await machine.when(predicate);
    return reached.status;
  };

  return {
    get status() {
      return machine.status;
    },
    get isRunning() {
      const { status } = machine;
      return (
        status === 'starting' || status === 'running' || status === 'stopping'
      );
    },
    transitions,
    when,
    start,
    stop,
    close,
  };
};
