export type Clock = {
  now(): number;
};

export const systemClock: Clock = {
  now: () => performance.now(),
};

export type Stopwatch = {
  elapsedSeconds(): number;
};

export const startStopwatch = (clock: Clock = systemClock): Stopwatch => {
  const start = clock.now();
  return {
    elapsedSeconds: () => (clock.now() - start) / 1000,
  };
};
