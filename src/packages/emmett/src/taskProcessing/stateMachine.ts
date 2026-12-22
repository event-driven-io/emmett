import { EmmettError } from '../errors';
import { combineErrors } from '../utils/lifecycle/closeable';
import { Abort, type AbortOptions, type AbortScope } from './abort';
import { guardExclusiveAccess } from './executionGuards';

/**
 * Target of an event in a state's `on` map: a single target status or an
 * ordered sequence of target statuses executed in turn.
 */
export type StateTransition<Status extends string> = Status | readonly Status[];

/**
 * Options passed to {@link StateMachine.send} to support caller cancellation.
 */
export type StateMachineSendOptions =
  AbortOptions | { signal?: AbortSignal | undefined };

/**
 * Definition of a single state in a {@link StateMachine}.
 */
export type StateDefinition<
  Status extends string,
  Event extends string,
  Payload = undefined,
> = {
  /** Event-to-target-state transitions allowed from this state. */
  readonly on?: Partial<Record<Event, StateTransition<Status>>>;
  /** Optional synchronous side effect executed immediately after entering this state, receiving a signal aborted when leaving it. Optionally returns a cleanup function run on exit. */
  readonly onEnter?: (signal: AbortSignal) => void | (() => void);
  /** Async or sync work executed upon entering this state. */
  readonly run?: (payload: Payload, signal: AbortSignal) => unknown;
  /** Target status entered when `run` succeeds. */
  readonly then?: Status;
  /** Target status entered when `run` throws. */
  readonly catch?: Status;
};

/**
 * Options for building a {@link StateMachine}.
 */
export type StateMachineOptions<
  Status extends string,
  Event extends string,
  Payload = undefined,
> = {
  /** Initial status of the machine. */
  initial: Status;
  /** State definitions keyed by status. */
  states: Record<Status, StateDefinition<Status, Event, Payload>>;
};

/**
 * Typed state machine that serializes events through {@link guardExclusiveAccess},
 * runs state handlers, validates allowed transitions, and exposes buffered
 * status observation.
 */
export type StateMachine<
  Status extends string,
  Event extends string,
  Payload = undefined,
> = {
  /** Current status. */
  readonly status: Status;
  /**
   * Sends an event to the machine. Events execute sequentially in FIFO order,
   * duplicate adjacent calls join the in-flight promise, same-state targets are
   * no-ops, and disallowed events reject with {@link EmmettError}.
   */
  send: <Result = void>(
    event: Event,
    ...args: undefined extends Payload
      ? [payload?: Payload, options?: StateMachineSendOptions]
      : [payload: Payload, options?: StateMachineSendOptions]
  ) => Promise<Result>;
  /**
   * Runs `operation` immediately with the current state's cancellation signal
   * when the machine is in `status`, or returns `undefined` otherwise. Does not
   * serialize behind pending state transitions.
   */
  inState: <Result>(
    status: Status,
    operation: (signal: AbortSignal) => Result,
  ) => Result | undefined;
  /**
   * Returns a buffered async generator that yields every subsequent status
   * transition in order and finishes once a terminal status is yielded (or
   * immediately when already in a terminal status).
   */
  transitions: () => AsyncGenerator<Status, void, undefined>;
  /**
   * Waits until the current or a future status matches a target status or
   * predicate. Rejects with {@link EmmettError} if the machine reaches (or is
   * already in) a terminal status before the condition is met.
   */
  when: {
    <Target extends Status>(status: Target): Promise<Target>;
    (predicate: (status: Status) => boolean): Promise<Status>;
  };
};

/**
 * Builds a typed {@link StateMachine} whose states declare event transitions
 * (`on`) and optional state work (`run` with `then` and `catch` target states),
 * serialized through {@link guardExclusiveAccess}.
 *
 * @param options Initial status and state definitions.
 * @returns A {@link StateMachine} instance.
 */
export const stateMachine = <
  Status extends string,
  Event extends string,
  Payload = undefined,
>(
  options: StateMachineOptions<Status, Event, Payload>,
): StateMachine<Status, Event, Payload> => {
  type Listener = (next: Status, terminal: boolean) => void;
  type EntryPhase =
    'queued' | 'running' | 'failed' | 'interrupted' | 'cancelled';
  type PendingEntry = {
    readonly event: Event;
    readonly queueAbort: AbortScope;
    readonly runAbort: AbortScope;
    readonly callerAbort?: Abort;
    phase: EntryPhase;
    promise: Promise<unknown>;
    settled?: Status;
  };

  const isActiveEntry = (entry: PendingEntry): boolean =>
    entry.phase === 'running' || entry.phase === 'failed';
  const isInterrupted = (entry: PendingEntry): boolean =>
    entry.phase === 'interrupted';

  let current: Status = options.initial;
  let stateAbort: AbortScope = Abort.scope();
  let stateCleanup: (() => void) | undefined;
  const listeners = new Set<Listener>();
  const guard = guardExclusiveAccess();
  const pending: PendingEntry[] = [];

  const resolveCallerAbort = (
    sendOptions?: StateMachineSendOptions,
  ): Abort | undefined => {
    if (!sendOptions) return undefined;
    if ('abort' in sendOptions && sendOptions.abort) return sendOptions.abort;
    if ('signal' in sendOptions && sendOptions.signal) {
      return { signal: sendOptions.signal };
    }
    return undefined;
  };

  const transitionTargets = (
    entry: StateTransition<Status>,
  ): readonly Status[] => (typeof entry === 'string' ? [entry] : entry);

  const settledStatus = (status: Status): Status => {
    let next = status;
    const visited = new Set<Status>();
    while (!visited.has(next)) {
      visited.add(next);
      const def = options.states[next];
      if (!def.run || def.then === undefined) break;
      next = def.then;
    }
    return next;
  };

  const settledTransition = (entry: StateTransition<Status>): Status => {
    const targets = transitionTargets(entry);
    return settledStatus(targets[targets.length - 1]!);
  };

  const predictStatus = (): Status => {
    let predicted: Status = current;
    for (const item of pending) {
      if (isActiveEntry(item)) {
        predicted = item.settled ?? settledStatus(current);
        continue;
      }
      const nextEntry = options.states[predicted].on?.[item.event];
      if (nextEntry !== undefined) predicted = settledTransition(nextEntry);
    }
    return predicted;
  };

  const interruptMatching = (event: Event): Status => {
    let predicted: Status = current;
    let index = 0;

    while (index < pending.length) {
      const item = pending[index]!;
      if (isActiveEntry(item)) {
        if (
          options.states[current].run !== undefined &&
          options.states[current].then !== undefined &&
          options.states[current].on?.[event] !== undefined
        ) {
          item.phase = 'interrupted';
          item.runAbort.abort(
            new EmmettError(`State '${current}' was interrupted by '${event}'`),
          );
          pending.splice(index, 1);
          continue;
        }
        predicted = item.settled ?? settledStatus(current);
        index++;
        continue;
      }

      const nextEntry = options.states[predicted].on?.[item.event];
      const firstTarget =
        nextEntry !== undefined ? transitionTargets(nextEntry)[0] : undefined;
      if (
        firstTarget !== undefined &&
        options.states[firstTarget].run !== undefined &&
        options.states[firstTarget].then !== undefined &&
        options.states[firstTarget].on?.[event] !== undefined
      ) {
        item.phase = 'interrupted';
        item.queueAbort.abort(
          new EmmettError(
            `State '${firstTarget}' was interrupted by '${event}'`,
          ),
        );
        pending.splice(index, 1);
        continue;
      }

      if (nextEntry !== undefined) predicted = settledTransition(nextEntry);
      index++;
    }

    return predicted;
  };

  const isTerminal = (status: Status): boolean => {
    const def = options.states[status];
    if (def.run !== undefined) return false;
    if (!def.on) return true;
    return Object.values(def.on).every(
      (entry) =>
        entry === undefined ||
        transitionTargets(entry as StateTransition<Status>).every(
          (target) => target === status,
        ),
    );
  };

  const canEventuallyHandle = (start: Status, event: Event): boolean => {
    const visited = new Set<Status>();
    const stack: Status[] = [start];

    while (stack.length > 0) {
      const next = stack.pop()!;
      if (visited.has(next)) continue;
      visited.add(next);

      const def = options.states[next];
      if (def.on?.[event] !== undefined) return true;
      if (def.then !== undefined) stack.push(def.then);
      if (def.catch !== undefined) stack.push(def.catch);
    }

    return false;
  };

  const setStatus = (next: Status) => {
    const previousStatus = current;
    const previousAbort = stateAbort;
    const previousCleanup = stateCleanup;
    stateAbort = Abort.scope();
    stateCleanup = undefined;

    current = next;
    previousAbort.abort(new EmmettError(`Exited state '${previousStatus}'`));
    previousAbort.dispose();
    previousCleanup?.();

    const cleanup = options.states[next].onEnter?.(stateAbort.signal);
    if (typeof cleanup === 'function') stateCleanup = cleanup;

    const terminal = isTerminal(next);
    for (const listener of listeners) {
      listener(next, terminal);
    }
    if (terminal) listeners.clear();
  };

  const runStep = async (
    state: Status,
    payload: Payload,
    entry: PendingEntry,
    useCallerAbort: boolean,
  ): Promise<
    | { kind: 'ok'; value: unknown; next: Status | undefined }
    | { kind: 'error'; error: unknown; next: Status | undefined }
    | { kind: 'cancelled'; next: Status | undefined }
    | { kind: 'interrupted' }
  > => {
    const def = options.states[state];
    const stepAbort =
      useCallerAbort && entry.callerAbort
        ? Abort.scope(entry.runAbort)
        : undefined;
    const disposeCaller = stepAbort
      ? Abort.onAbort(entry.callerAbort, (reason) => stepAbort.abort(reason))
      : undefined;
    const signal = stepAbort?.signal ?? entry.runAbort.signal;

    try {
      if (isInterrupted(entry)) return { kind: 'interrupted' };
      if (signal.aborted) return { kind: 'cancelled', next: def.catch };

      const value = await def.run!(payload, signal);
      if (isInterrupted(entry)) return { kind: 'interrupted' };
      if (signal.aborted) return { kind: 'cancelled', next: def.catch };
      return { kind: 'ok', value, next: def.then };
    } catch (error) {
      if (isInterrupted(entry)) return { kind: 'interrupted' };
      if (signal.aborted && error === signal.reason) {
        return { kind: 'cancelled', next: def.catch };
      }
      return { kind: 'error', error, next: def.catch };
    } finally {
      disposeCaller?.();
      stepAbort?.dispose();
    }
  };

  const runFrom = async (
    initial: Status,
    payload: Payload,
    entry: PendingEntry,
    errors: unknown[],
  ): Promise<{ value: unknown; stopped: boolean }> => {
    let state: Status | undefined = initial;
    let result: unknown = undefined;
    let cancelled = false;

    while (state !== undefined) {
      setStatus(state);
      if (!options.states[state].run) break;

      const outcome = await runStep(
        state,
        payload,
        entry,
        !cancelled && errors.length === 0,
      );
      if (outcome.kind === 'interrupted') {
        return { value: undefined, stopped: true };
      }
      if (outcome.kind === 'cancelled') {
        cancelled = true;
        result = undefined;
        state = outcome.next;
        continue;
      }
      if (outcome.kind === 'ok') {
        if (!cancelled && errors.length === 0) result = outcome.value;
      } else {
        entry.phase = 'failed';
        entry.settled =
          outcome.next !== undefined ? settledStatus(outcome.next) : current;
        errors.push(outcome.error);
      }
      state = outcome.next;
    }

    return { value: result, stopped: cancelled };
  };

  const runEvent = async <Result>(
    entry: PendingEntry,
    payload: Payload,
  ): Promise<Result> => {
    if (entry.phase === 'interrupted' || entry.phase === 'cancelled') {
      return undefined as Result;
    }

    const transition = options.states[current].on?.[entry.event];
    if (transition === undefined) {
      throw new EmmettError(
        `Invalid event '${entry.event}' in state '${current}'`,
      );
    }

    const targets = transitionTargets(transition);
    if (targets.length === 1 && targets[0] === current) {
      return undefined as Result;
    }

    entry.settled = settledTransition(transition);

    let result: unknown = undefined;
    const errors: unknown[] = [];

    for (const target of targets) {
      const { value, stopped } = await runFrom(target, payload, entry, errors);
      if (!stopped && errors.length === 0) result = value;
      if (stopped || current !== settledStatus(target)) break;
    }

    const combined = combineErrors(
      errors,
      `Transition '${entry.event}' failed with ${errors.length} errors`,
    );
    if (combined) throw combined;

    return result as Result;
  };

  const isSelfTransition = (status: Status, event: Event): boolean => {
    const transition = options.states[status].on?.[event];
    if (transition === undefined) return false;
    const targets = transitionTargets(transition);
    return targets.length === 1 && targets[0] === status;
  };

  const send = <Result = void>(
    event: Event,
    ...args: undefined extends Payload
      ? [payload?: Payload, options?: StateMachineSendOptions]
      : [payload: Payload, options?: StateMachineSendOptions]
  ): Promise<Result> => {
    const [payload, sendOptions] = args as [
      Payload,
      StateMachineSendOptions | undefined,
    ];
    const callerAbort = resolveCallerAbort(sendOptions);
    if (callerAbort?.signal.aborted) {
      if (!canEventuallyHandle(predictStatus(), event)) {
        return Promise.reject(
          new EmmettError(`Invalid event '${event}' in state '${current}'`),
        );
      }
      return Promise.resolve(undefined as Result);
    }

    const predicted = interruptMatching(event);

    const tail = pending[pending.length - 1];
    if (tail?.event === event && tail.phase !== 'failed') {
      return tail.promise as Promise<Result>;
    }

    if (pending.length === 0 && isSelfTransition(current, event)) {
      return Promise.resolve(undefined as Result);
    }

    if (!canEventuallyHandle(predicted, event)) {
      return Promise.reject(
        new EmmettError(`Invalid event '${event}' in state '${current}'`),
      );
    }

    const queueAbort = Abort.scope();
    const runAbort = Abort.scope();
    const entry: PendingEntry = {
      event,
      queueAbort,
      runAbort,
      callerAbort,
      phase: 'queued',
      promise: undefined as unknown as Promise<Result>,
    };
    const disposeCallerAbort = Abort.onAbort(callerAbort, (reason) => {
      if (entry.phase === 'queued') {
        entry.phase = 'cancelled';
        const idx = pending.indexOf(entry);
        if (idx !== -1) pending.splice(idx, 1);
        queueAbort.abort(reason);
      }
    });
    pending.push(entry);

    const promise = guard
      .execute(
        () => {
          entry.phase = 'running';
          return runEvent<Result>(entry, payload);
        },
        { abort: queueAbort },
      )
      .catch((error: unknown): Result => {
        if (entry.phase === 'interrupted' || entry.phase === 'cancelled') {
          return undefined as Result;
        }
        throw error;
      })
      .finally(() => {
        disposeCallerAbort();
        const idx = pending.indexOf(entry);
        if (idx !== -1) pending.splice(idx, 1);
        queueAbort.dispose();
        runAbort.dispose();
      });
    entry.promise = promise;

    return promise;
  };

  const transitions = (): AsyncGenerator<Status, void, undefined> => {
    if (isTerminal(current)) {
      return (async function* () {})();
    }

    const queue: Status[] = [];
    let done = false;
    let wakeup: (() => void) | undefined;

    const listener: Listener = (next, terminal) => {
      queue.push(next);
      if (terminal) done = true;
      if (wakeup) {
        const notify = wakeup;
        wakeup = undefined;
        notify();
      }
    };

    listeners.add(listener);

    return (async function* () {
      try {
        while (queue.length > 0 || !done) {
          if (queue.length === 0) {
            await new Promise<void>((notify) => {
              wakeup = notify;
            });
          }
          while (queue.length > 0) {
            yield queue.shift()!;
          }
        }
      } finally {
        listeners.delete(listener);
      }
    })();
  };

  const when = async (
    statusOrPredicate: Status | ((status: Status) => boolean),
  ): Promise<Status> => {
    const matches =
      typeof statusOrPredicate === 'function'
        ? statusOrPredicate
        : (status: Status) => status === statusOrPredicate;

    if (matches(current)) return current;

    for await (const next of transitions()) {
      if (matches(next)) return next;
    }

    throw new EmmettError(
      `State machine reached terminal state '${current}' before condition was met`,
    );
  };

  const inState = <Result>(
    status: Status,
    operation: (signal: AbortSignal) => Result,
  ): Result | undefined =>
    current === status ? operation(stateAbort.signal) : undefined;

  return {
    get status() {
      return current;
    },
    send,
    inState,
    transitions,
    when: when,
  };
};
