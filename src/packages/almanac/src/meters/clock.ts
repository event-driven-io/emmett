export type Clock = {
  now(): number;
};

export const systemClock: Clock = {
  now: (): number => {
    const anchor = getClockAnchor();
    return anchor.epochMilliseconds + (performance.now() - anchor.elapsedMs);
  },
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

type ClockAnchor = {
  epochMilliseconds: number;
  elapsedMs: number;
  performance: typeof globalThis.performance;
  temporal: typeof Temporal | undefined;
};

let clockAnchor: ClockAnchor | null = null;

const getClockAnchor = (): ClockAnchor => {
  if (
    clockAnchor &&
    clockAnchor.performance === performance &&
    clockAnchor.temporal === globalThis.Temporal
  ) {
    return clockAnchor;
  }

  clockAnchor = globalThis.Temporal
    ? {
        elapsedMs: performance.now(),
        epochMilliseconds: globalThis.Temporal.Now.instant().epochMilliseconds,
        performance,
        temporal: globalThis.Temporal,
      }
    : {
        elapsedMs: 0,
        epochMilliseconds: performance.timeOrigin,
        performance,
        temporal: undefined,
      };

  return clockAnchor;
};
