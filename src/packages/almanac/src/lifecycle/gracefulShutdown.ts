/**
 * A function that runs on SIGTERM or SIGINT, for example one that closes a
 * server, a consumer or a pool.
 */
export type ShutdownHandler = () => void | Promise<void>;

/**
 * The step of the shutdown in which a handler runs. On SIGTERM or SIGINT the
 * steps run in this order, each after the one before has finished:
 *
 * - `entryPoints`: servers and other entry points stop taking work.
 * - `work`: consumers and processors finish and store their checkpoints.
 * - `resources`: event stores, pools and clients close.
 */
export type ShutdownStage = 'entryPoints' | 'work' | 'resources';

/**
 * Options of {@link onShutdown}.
 */
export type ShutdownOptions = {
  /**
   * The step to run the handler in, `work` by default.
   */
  stage?: ShutdownStage;
};

/**
 * Runs a task after a delay, for example `Scheduler.system` or
 * `Scheduler.fixed()` from Emmett.
 */
export type ShutdownScheduler = {
  schedule: (task: () => void, delayInMs: number) => { cancel: () => void };
};

/**
 * Options of {@link exitOnShutdown}.
 */
export type ExitOnShutdownOptions = {
  /**
   * How long the shutdown steps may take before the process exits with code
   * 1. Without it the process waits for the steps as long as they take.
   */
  timeoutInMs?: number;
  /**
   * Starts the timeout, a timer by default.
   */
  scheduler?: ShutdownScheduler;
  /**
   * Ends the process with the given exit code, `process.exit` by default.
   */
  exit?: (code: number) => void;
};

type ShutdownRegistration = {
  handler: ShutdownHandler;
  stage: ShutdownStage;
};

type SignalTarget = {
  listen: (listener: () => void) => void;
  stopListening: (listener: () => void) => void;
  exit: (code: number) => void;
};

type ExitPolicy = {
  exit: (code: number) => void;
  timeoutInMs: number | undefined;
  scheduler: ShutdownScheduler;
};

const signals = ['SIGTERM', 'SIGINT'] as const;

const shutdownStages: ShutdownStage[] = ['entryPoints', 'work', 'resources'];

const shutdownRegistrations = new Set<ShutdownRegistration>();

let exitPolicy: ExitPolicy | undefined;

let isShuttingDown = false;

const timerScheduler: ShutdownScheduler = {
  schedule: (task, delayInMs) => {
    const timer = setTimeout(task, delayInMs);
    return { cancel: () => clearTimeout(timer) };
  },
};

const runHandler = async (handler: ShutdownHandler): Promise<void> => {
  await handler();
};

const runShutdownStages = async (): Promise<{ failed: boolean }> => {
  const registrations = [...shutdownRegistrations];
  let failed = false;

  for (const stage of shutdownStages) {
    const handlers = registrations
      .filter(
        (registration) =>
          registration.stage === stage &&
          shutdownRegistrations.has(registration),
      )
      .map(({ handler }) => handler);

    if (handlers.length === 0) continue;

    const results = await Promise.allSettled(handlers.map(runHandler));
    if (results.some(({ status }) => status === 'rejected')) failed = true;
  }

  return { failed };
};

const callShutdownHandlers = () => {
  if (isShuttingDown) {
    exitPolicy?.exit(1);
    return;
  }
  isShuttingDown = true;

  const timeoutInMs = exitPolicy?.timeoutInMs;
  const timeout =
    exitPolicy && timeoutInMs !== undefined
      ? exitPolicy.scheduler.schedule(() => exitPolicy?.exit(1), timeoutInMs)
      : undefined;

  void runShutdownStages().then(({ failed }) => {
    isShuttingDown = false;
    timeout?.cancel();
    exitPolicy?.exit(failed ? 1 : 0);
  });
};

const signalTarget = (): SignalTarget | undefined => {
  // Node.js/Bun
  if (typeof process !== 'undefined' && typeof process.on === 'function') {
    return {
      listen: (listener) => {
        for (const signal of signals) process.on(signal, listener);
      },
      stopListening: (listener) => {
        for (const signal of signals) process.off(signal, listener);
      },
      exit: (code) => process.exit(code),
    };
  }

  // Deno
  // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
  const deno = (globalThis as any).Deno;
  // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
  if (deno && typeof deno.addSignalListener === 'function') {
    return {
      listen: (listener) => {
        for (const signal of signals) {
          // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
          deno.addSignalListener(signal, listener);
        }
      },
      stopListening: (listener) => {
        for (const signal of signals) {
          // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
          deno.removeSignalListener(signal, listener);
        }
      },
      exit: (code) => {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
        deno.exit(code);
      },
    };
  }

  // Browser/Cloudflare Workers: no-op
  return undefined;
};

/**
 * Registers handlers for OS signals to enable graceful shutdown.
 * Handles SIGTERM and SIGINT by default.
 * Works in Node.js, Bun, and Deno. Safely no-ops in Browser/Cloudflare Workers.
 *
 * On a signal, handlers run stage by stage: `entryPoints` (such as HTTP
 * servers), then `work` (such as consumers and processors), then `resources`
 * (such as event stores and connection pools). Each stage starts after every
 * handler of the stage before has finished, also when one of them failed.
 *
 * @param handler - Function to call when shutdown signal is received
 * @param options - The stage to run the handler in, `work` by default
 * @returns Cleanup function to unregister the handlers
 */
export const onShutdown = (
  handler: ShutdownHandler,
  options: ShutdownOptions = {},
): (() => void) => {
  const target = signalTarget();

  if (target === undefined) return () => {};

  const registration: ShutdownRegistration = {
    handler,
    stage: options.stage ?? 'work',
  };

  if (shutdownRegistrations.size === 0) target.listen(callShutdownHandlers);
  shutdownRegistrations.add(registration);

  return () => {
    if (!shutdownRegistrations.delete(registration)) return;
    if (shutdownRegistrations.size > 0) return;

    target.stopListening(callShutdownHandlers);
  };
};

/**
 * Makes the process exit when the shutdown started by SIGTERM or SIGINT ends,
 * also when something that is not registered with {@link onShutdown} still
 * keeps it alive. Call it once when the application starts. Without it, the
 * process exits only when nothing keeps it alive anymore.
 *
 * The process exits:
 *
 * - with code 0 after every shutdown step has finished,
 * - with code 1 after every step has finished, when a handler failed,
 * - with code 1 when the steps take longer than `timeoutInMs`,
 * - with code 1 on a second signal while the steps run.
 *
 * Works in Node.js, Bun, and Deno. Safely no-ops in Browser/Cloudflare Workers.
 *
 * @example
 * ```ts
 * exitOnShutdown({ timeoutInMs: 10_000 });
 * ```
 *
 * @param options - The timeout, and how to schedule it and to exit
 * @returns Function that stops exiting the process on shutdown
 */
export const exitOnShutdown = (
  options: ExitOnShutdownOptions = {},
): (() => void) => {
  const target = signalTarget();

  if (target === undefined) return () => {};

  const policy: ExitPolicy = {
    exit: options.exit ?? target.exit,
    timeoutInMs: options.timeoutInMs,
    scheduler: options.scheduler ?? timerScheduler,
  };
  exitPolicy = policy;

  return () => {
    if (exitPolicy === policy) exitPolicy = undefined;
  };
};
