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
  /** Error returned when a waiting `start()` is cancelled by `stop()`. */
  stoppedWhileStartingError: () => Error;
};

/**
 * Reusable start/stop/close lifecycle controller built on {@link stateMachine}.
 */
export type Runnable<StartArgs, StartResult, StopArgs, CloseArgs> = {
  readonly status: RunnableStatus;
  readonly isRunning: boolean;
  readonly transitions: () => AsyncGenerator<RunnableStatus, void, undefined>;
  readonly when: (
    statusOrPredicate: RunnableStatus | ((status: RunnableStatus) => boolean),
  ) => Promise<RunnableStatus>;
  readonly start: (args: StartArgs) => Promise<StartResult>;
  readonly stop: (args: StopArgs) => Promise<void>;
  readonly close: (args: CloseArgs) => Promise<void>;
};

type InternalState<StartResult> =
  | { readonly status: 'stopped' }
  | {
      readonly status: 'starting';
      readonly promise: Promise<StartResult>;
      readonly abortController: AbortController;
    }
  | { readonly status: 'running' }
  | { readonly status: 'stopping'; readonly promise: Promise<void> }
  | {
      readonly status: 'closing';
      readonly promise: Promise<void>;
      readonly stopPromise: Promise<void>;
    }
  | { readonly status: 'closed'; readonly promise: Promise<void> };

const settle = (promise: Promise<unknown>): Promise<void> =>
  promise.then(
    () => undefined,
    () => undefined,
  );

/**
 * Creates a reusable {@link Runnable} lifecycle controller coordinating
 * overlapping `start()`, `stop()`, and `close()` calls on top of {@link stateMachine}.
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
      stopping: ['stopped', 'closing'],
      closing: ['closed'],
      closed: [],
    },
  });

  let waitingStart:
    | {
        readonly promise: Promise<StartResult>;
        readonly cancel: (error: Error) => void;
      }
    | undefined;

  const cancelWaitingStart = (error: Error) => {
    if (!waitingStart) return;
    const pending = waitingStart;
    waitingStart = undefined;
    pending.cancel(error);
  };

  const runStart = (args: StartArgs): Promise<StartResult> => {
    const startRun = asyncAwaiter<StartResult>();
    const abortController = new AbortController();

    machine.transition({
      status: 'starting',
      promise: startRun.wait,
      abortController,
    });

    options.onStart(args, abortController.signal).then(
      (result) => {
        if (machine.status === 'starting') {
          machine.transition({ status: 'running' });
          options.onStarted?.(result);
        }
        startRun.resolve(result);
      },
      (error: unknown) => {
        if (machine.status === 'starting') {
          machine.transition({ status: 'stopped' });
        }
        startRun.reject(error);
      },
    );

    return startRun.wait;
  };

  const start = (args: StartArgs): Promise<StartResult> => {
    const current = machine.state;

    if (current.status === 'closing' || current.status === 'closed') {
      return Promise.reject(options.closedError());
    }

    if (current.status === 'starting') return current.promise;

    if (current.status === 'running' && !options.canRestart?.()) {
      return options.onAlreadyRunning
        ? options.onAlreadyRunning(args)
        : Promise.resolve(undefined as StartResult);
    }

    if (current.status === 'stopping') {
      if (waitingStart) return waitingStart.promise;

      let cancelledWith: Error | undefined;
      const promise = machine
        .when((state) => state.status !== 'stopping')
        .catch(() => machine.state)
        .then((next) => {
          if (waitingStart?.promise === promise) waitingStart = undefined;
          if (cancelledWith) throw cancelledWith;
          if (next.status === 'closing' || next.status === 'closed') {
            throw options.closedError();
          }
          return runStart(args);
        });

      waitingStart = {
        promise,
        cancel: (error) => {
          cancelledWith = error;
        },
      };
      return promise;
    }

    return runStart(args);
  };

  const stop = (args: StopArgs): Promise<void> => {
    cancelWaitingStart(options.stoppedWhileStartingError());

    const current = machine.state;
    if (current.status === 'closed') return Promise.resolve();
    if (current.status === 'stopped' && !options.hasWorkToStop?.()) {
      return Promise.resolve();
    }
    if (current.status === 'closing') return current.stopPromise;
    if (current.status === 'stopping') return current.promise;

    const inFlightStart = current.status === 'starting' ? current : undefined;
    inFlightStart?.abortController.abort();

    const stopRun = asyncAwaiter<void>();
    machine.transition({ status: 'stopping', promise: stopRun.wait });

    const awaitStart = () =>
      inFlightStart ? settle(inFlightStart.promise) : Promise.resolve();

    options
      .onStop(args, { action: 'stopped', awaitStart })
      .finally(() => {
        if (machine.status === 'stopping') {
          machine.transition({ status: 'stopped' });
        }
      })
      .then(stopRun.resolve, stopRun.reject);

    return stopRun.wait;
  };

  const close = (args: CloseArgs): Promise<void> => {
    cancelWaitingStart(options.closedError());

    const previous = machine.state;
    if (previous.status === 'closing' || previous.status === 'closed') {
      return previous.promise;
    }

    const inFlightStart = previous.status === 'starting' ? previous : undefined;
    inFlightStart?.abortController.abort();

    const needsStop =
      previous.status !== 'stopping' &&
      (previous.status !== 'stopped' || (options.hasWorkToStop?.() ?? false));

    const closeRun = asyncAwaiter<void>();
    const stopPhase = needsStop ? asyncAwaiter<void>() : undefined;
    const stopPromise =
      previous.status === 'stopping'
        ? previous.promise
        : (stopPhase?.wait ?? Promise.resolve());

    machine.transition({
      status: 'closing',
      promise: closeRun.wait,
      stopPromise,
    });

    const awaitStart = () =>
      inFlightStart ? settle(inFlightStart.promise) : Promise.resolve();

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

    options
      .onClose(args, { runStop, markClosed })
      .finally(markClosed)
      .then(closeRun.resolve, closeRun.reject);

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
    const reached = await machine.when(
      typeof statusOrPredicate === 'function'
        ? (state) => statusOrPredicate(state.status)
        : (state) => state.status === statusOrPredicate,
    );
    return reached.status;
  };

  return {
    get status() {
      return machine.status;
    },
    get isRunning() {
      return (
        machine.status === 'starting' ||
        machine.status === 'running' ||
        machine.status === 'stopping'
      );
    },
    transitions,
    when,
    start,
    stop,
    close,
  };
};
