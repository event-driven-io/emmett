export type Clock = {
  now(): number;
};

export const systemClock: Clock = {
  now: () => performance.now(),
};

export type Stopwatch = {
  elapsedSeconds(): number;
};

export const startStopwatch = (
  clock: Clock = systemClock,
  startedAt: number = clock.now(),
): Stopwatch => {
  const start = startedAt;
  return {
    elapsedSeconds: () => (clock.now() - start) / 1000,
  };
};
