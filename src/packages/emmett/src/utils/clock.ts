export type Clock = {
  now(): number;
};

export type FixedClock = Clock & {
  nowDate: () => Date;
  nowIso: () => string;
  advanceBy: (ms: number) => number;
  set: (time: number | Date | string) => number;
};

const toEpochMs = (time: number | Date | string): number =>
  typeof time === 'number'
    ? time
    : time instanceof Date
      ? time.getTime()
      : Date.parse(time);

const createSystemClock = (): Clock => ({
  now: (): number => {
    const anchor = getClockAnchor();
    return anchor.epochMilliseconds + (performance.now() - anchor.elapsedMs);
  },
});

const defaultSystemClock: Clock = createSystemClock();

export const Clock = {
  system: defaultSystemClock,
  fixed: (
    initial: number | Date | string = defaultSystemClock.now(),
  ): FixedClock => {
    let current = toEpochMs(initial);

    return {
      now: () => current,
      nowDate: () => new Date(current),
      nowIso: () => new Date(current).toISOString(),
      advanceBy: (ms: number) => {
        current += ms;
        return current;
      },
      set: (time: number | Date | string) => {
        current = toEpochMs(time);
        return current;
      },
    };
  },
  now: (clock: Clock = defaultSystemClock): number => clock.now(),
  nowDate: (clock: Clock = defaultSystemClock): Date => new Date(clock.now()),
  nowIso: (clock: Clock = defaultSystemClock): string =>
    new Date(clock.now()).toISOString(),
};

export const systemClock: Clock = Clock.system;

export const unrefTimer = (timer: TimerHandle): void => {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    const nodeTimer = timer as { unref?: () => void };
    if (typeof nodeTimer.unref === 'function') {
      nodeTimer.unref();
    }
  }
};

export type TimerHandle = ReturnType<typeof setTimeout>;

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
