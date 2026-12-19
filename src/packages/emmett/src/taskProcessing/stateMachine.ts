import { EmmettError } from '../errors';
import { combineErrors } from '../utils/lifecycle/closeable';
import { guardExclusiveAccess } from './executionGuards';

/**
 * Target of an event in a state's `on` map: either a target status name or an
 * object pairing a target status with an optional handler.
 */
export type StateTransition<Status extends string, Payload = undefined> =
  | Status
  | {
      /** Target status to enter. */
      readonly to: Status;
      /** Optional handler executed when this transition is triggered. */
      readonly run?: (payload: Payload) => unknown;
    };

/**
 * Definition of a single state in a {@link StateMachine}.
 */
export type StateDefinition<
  Status extends string,
  Event extends string,
  Payload = undefined,
> = {
  /** Event-to-target-state transitions allowed from this state. */
  readonly on?: Partial<Record<Event, StateTransition<Status, Payload>>>;
  /** Optional synchronous side effect executed immediately after entering this state. */
  readonly onEnter?: () => void;
  /** Async or sync work executed upon entering this state. */
  readonly run?: (payload: Payload) => unknown;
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
      ? [payload?: Payload]
      : [payload: Payload]
  ) => Promise<Result>;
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

  let current: Status = options.initial;
  const listeners = new Set<Listener>();
  const guard = guardExclusiveAccess();
  let lastInFlight: { event: Event; promise: Promise<unknown> } | undefined;

  const transitionTarget = (entry: StateTransition<Status, Payload>): Status =>
    typeof entry === 'string' ? entry : entry.to;

  const isTerminal = (status: Status): boolean => {
    const def = options.states[status];
    if (def.run !== undefined) return false;
    if (!def.on) return true;
    return Object.values(def.on).every(
      (entry) =>
        entry === undefined ||
        transitionTarget(entry as StateTransition<Status, Payload>) === status,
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
    current = next;
    options.states[next].onEnter?.();
    const terminal = isTerminal(next);
    for (const listener of listeners) {
      listener(next, terminal);
    }
    if (terminal) listeners.clear();
  };

  const runEvent = async <Result>(
    event: Event,
    payload: Payload,
  ): Promise<Result> => {
    const entry = options.states[current].on?.[event];
    if (entry === undefined) {
      throw new EmmettError(`Invalid event '${event}' in state '${current}'`);
    }

    const target = transitionTarget(entry);
    const transitionRun = typeof entry === 'string' ? undefined : entry.run;

    if (target === current) {
      return (await transitionRun?.(payload)) as Result;
    }

    if (transitionRun) {
      await transitionRun(payload);
    }

    let state: Status = target;
    let result: unknown = undefined;
    const errors: unknown[] = [];

    for (;;) {
      setStatus(state);
      const def = options.states[state];
      if (!def.run) break;

      try {
        const value = await def.run(payload);
        if (errors.length === 0) result = value;
        if (!def.then) break;
        state = def.then;
      } catch (error) {
        errors.push(error);
        if (!def.catch) break;
        state = def.catch;
      }
    }

    const combined = combineErrors(
      errors,
      `Transition '${event}' failed with ${errors.length} errors`,
    );
    if (combined) throw combined;

    return result as Result;
  };

  const send = <Result = void>(
    event: Event,
    ...args: undefined extends Payload
      ? [payload?: Payload]
      : [payload: Payload]
  ): Promise<Result> => {
    if (lastInFlight?.event === event) {
      return lastInFlight.promise as Promise<Result>;
    }

    if (!canEventuallyHandle(current, event)) {
      return Promise.reject(
        new EmmettError(`Invalid event '${event}' in state '${current}'`),
      );
    }

    const payload = args[0] as Payload;
    const entry = {
      event,
      promise: undefined as unknown as Promise<Result>,
    };
    const promise = guard
      .execute(() => runEvent<Result>(event, payload))
      .finally(() => {
        if (lastInFlight === entry) lastInFlight = undefined;
      });
    entry.promise = promise;
    lastInFlight = entry;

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

  return {
    get status() {
      return current;
    },
    send,
    transitions,
    when: when,
  };
};
