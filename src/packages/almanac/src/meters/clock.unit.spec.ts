import { afterEach, describe, expect, it } from 'vitest';
import { startStopwatch, systemClock } from './clock';

describe('startStopwatch', () => {
  it('tells the elapsed time in seconds from its clock', () => {
    let now = 2000;
    const stopwatch = startStopwatch({ now: () => now });

    now += 1250;

    expect(stopwatch.elapsedSeconds()).toBe(1.25);
  });

  it('measures with the system clock by default', () => {
    const stopwatch = startStopwatch();

    expect(stopwatch.elapsedSeconds()).toBeGreaterThanOrEqual(0);
  });
});

describe('systemClock', () => {
  const originalTemporal = globalThis.Temporal;
  const originalPerformance = globalThis.performance;

  afterEach(() => {
    Reflect.set(globalThis, 'Temporal', originalTemporal);
    globalThis.performance = originalPerformance;
  });

  const temporalAt = (epochMilliseconds: number) => ({
    Now: { instant: () => ({ epochMilliseconds }) },
  });

  const performanceAt = (now: () => number, timeOrigin = 0) => ({
    ...originalPerformance,
    now,
    timeOrigin,
  });

  it('uses native Temporal when the runtime provides it', () => {
    let elapsedMs = 10;
    Reflect.set(globalThis, 'Temporal', temporalAt(1_234));
    globalThis.performance = performanceAt(() => elapsedMs);

    const first = systemClock.now();
    elapsedMs = 15;

    expect([first, systemClock.now()]).toEqual([1_234, 1_239]);
  });

  it('uses monotonic performance time when Temporal is unavailable', () => {
    Reflect.set(globalThis, 'Temporal', undefined);
    globalThis.performance = performanceAt(() => 34, 1_200);

    expect(systemClock.now()).toBe(1_234);
  });

  it('anchors again when Temporal changes', () => {
    globalThis.performance = performanceAt(() => 10);
    Reflect.set(globalThis, 'Temporal', temporalAt(1_000));
    const first = systemClock.now();

    Reflect.set(globalThis, 'Temporal', temporalAt(5_000));

    expect([first, systemClock.now()]).toEqual([1_000, 5_000]);
  });

  it('anchors again when performance changes', () => {
    Reflect.set(globalThis, 'Temporal', undefined);
    globalThis.performance = performanceAt(() => 34, 1_200);
    const first = systemClock.now();

    globalThis.performance = performanceAt(() => 34, 9_200);

    expect([first, systemClock.now()]).toEqual([1_234, 9_234]);
  });

  it('returns milliseconds since 1970', () => {
    expect(Math.abs(systemClock.now() - Date.now())).toBeLessThan(1_000);
  });
});
