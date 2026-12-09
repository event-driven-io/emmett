import { describe, expect, it } from 'vitest';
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
  it('returns milliseconds since 1970', () => {
    expect(Math.abs(systemClock.now() - Date.now())).toBeLessThan(1_000);
  });
});
