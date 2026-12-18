import { EmmettError } from '../errors';

/**
 * Base shape of a discriminated-union state held by a {@link StateMachine}.
 */
export type StateMachineState<Status extends string = string> = {
  readonly status: Status;
};

/**
 * Allowed outgoing transitions for each status. A status with an empty list is
 * terminal: no transitions out of it are permitted, and {@link StateMachine.transitions}
 * completes once it is reached.
 */
export type StateMachineTransitions<Status extends string> = {
  readonly [From in Status]: readonly Status[];
};

/**
 * Options for creating a {@link StateMachine}.
 */
export type StateMachineOptions<State extends StateMachineState> = {
  /** Initial state of the machine. */
  initial: State;
  /** Table of allowed outgoing target statuses for each status. */
  transitions: StateMachineTransitions<State['status']>;
};

/**
 * A small typed state machine holding a discriminated-union state keyed by
 * `status`, validating transitions against an allowed-edges table, and exposing
 * buffered transition observation.
 */
export type StateMachine<State extends StateMachineState> = {
  /** Current state object. */
  readonly state: State;
  /** Current status discriminant (`state.status`). */
  readonly status: State['status'];
  /**
   * Moves the machine to `next` if `next.status` is allowed from the current
   * status; throws {@link EmmettError} otherwise.
   *
   * @param next Next state value.
   * @returns The new state value.
   */
  transition: <Next extends State>(next: Next) => Next;
  /**
   * Returns a buffered async generator that yields every subsequent state
   * transition in order and finishes once a terminal status is yielded (or
   * immediately when already in a terminal status).
   */
  transitions: () => AsyncGenerator<State, void, undefined>;
  /**
   * Resolves with the current or next state matching a target status or
   * predicate. Rejects with {@link EmmettError} if the machine reaches (or is
   * already in) a terminal status before the condition is met.
   */
  when: {
    <Target extends State['status']>(
      status: Target,
    ): Promise<Extract<State, { status: Target }>>;
    <Narrowed extends State>(
      predicate: (state: State) => state is Narrowed,
    ): Promise<Narrowed>;
    (predicate: (state: State) => boolean): Promise<State>;
  };
};

/**
 * Creates a typed {@link StateMachine} enforcing `options.transitions`.
 *
 * @param options Initial state and allowed transition table.
 * @returns A {@link StateMachine} instance.
 */
export const stateMachine = <State extends StateMachineState>(
  options: StateMachineOptions<State>,
): StateMachine<State> => {
  type Status = State['status'];
  type Listener = (next: State, terminal: boolean) => void;

  let current: State = options.initial;
  const listeners = new Set<Listener>();

  const isTerminal = (status: Status): boolean =>
    options.transitions[status].length === 0;

  const transition = <Next extends State>(next: Next): Next => {
    const allowed = options.transitions[current.status as Status];
    if (!allowed.includes(next.status)) {
      throw new EmmettError(
        `Invalid state transition from '${current.status}' to '${next.status}'`,
      );
    }

    current = next;
    const terminal = isTerminal(next.status);
    for (const listener of listeners) {
      listener(next, terminal);
    }
    if (terminal) listeners.clear();
    return next;
  };

  const transitions = (): AsyncGenerator<State, void, undefined> => {
    if (isTerminal(current.status)) {
      return (async function* () {})();
    }

    const queue: State[] = [];
    let done = false;
    let wakeup: (() => void) | undefined;

    const listener: Listener = (next, terminal) => {
      queue.push(next);
      if (terminal) done = true;
      if (wakeup) {
        const resolve = wakeup;
        wakeup = undefined;
        resolve();
      }
    };

    listeners.add(listener);

    return (async function* () {
      try {
        while (queue.length > 0 || !done) {
          if (queue.length === 0) {
            await new Promise<void>((resolve) => {
              wakeup = resolve;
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
    statusOrPredicate: Status | ((state: State) => boolean),
  ): Promise<State> => {
    const matches =
      typeof statusOrPredicate === 'function'
        ? statusOrPredicate
        : (state: State) => state.status === statusOrPredicate;

    if (matches(current)) return current;

    for await (const next of transitions()) {
      if (matches(next)) return next;
    }

    throw new EmmettError(
      `State machine reached terminal state '${current.status}' before condition was met`,
    );
  };

  return {
    get state() {
      return current;
    },
    get status() {
      return current.status as Status;
    },
    transition,
    transitions,
    when: when as StateMachine<State>['when'],
  };
};
