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

type ShutdownRegistration = {
  handler: ShutdownHandler;
  stage: ShutdownStage;
};

type SignalTarget = {
  listen: (listener: () => void) => void;
  stopListening: (listener: () => void) => void;
};

const signals = ['SIGTERM', 'SIGINT'] as const;

const shutdownStages: ShutdownStage[] = ['entryPoints', 'work', 'resources'];

const shutdownRegistrations = new Set<ShutdownRegistration>();

const runHandler = async (handler: ShutdownHandler): Promise<void> => {
  await handler();
};

const runShutdownStages = async (): Promise<void> => {
  const registrations = [...shutdownRegistrations];

  for (const stage of shutdownStages) {
    const handlers = registrations
      .filter(
        (registration) =>
          registration.stage === stage &&
          shutdownRegistrations.has(registration),
      )
      .map(({ handler }) => handler);

    if (handlers.length === 0) continue;

    await Promise.allSettled(handlers.map(runHandler));
  }
};

const callShutdownHandlers = () => {
  void runShutdownStages();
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
