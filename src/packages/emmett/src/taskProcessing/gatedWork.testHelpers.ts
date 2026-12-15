import { asyncAwaiter } from '../utils';

export const gatedWork = (name: string, log: string[]) => {
  const started = asyncAwaiter();
  const finished = asyncAwaiter();

  return {
    started: started.wait,
    finish: () => finished.resolve(),
    work: async () => {
      log.push(`${name} started`);
      started.resolve();
      await finished.wait;
      log.push(`${name} finished`);
    },
  };
};

export const flushPendingCallbacks = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));
