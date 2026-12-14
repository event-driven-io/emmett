import assert from 'node:assert';
import { afterEach, describe, it } from 'vitest';
import { Clock, systemClock } from './clock';

describe('systemClock', () => {
  const originalTemporal = globalThis.Temporal;
  const originalPerformance = globalThis.performance;

  afterEach(() => {
    Reflect.set(globalThis, 'Temporal', originalTemporal);
    globalThis.performance = originalPerformance;
  });

  it('uses native Temporal when the runtime provides it', () => {
    let elapsedMs = 10;
    Reflect.set(globalThis, 'Temporal', {
      Now: {
        instant: () => ({ epochMilliseconds: 1_234 }),
      },
    });
    globalThis.performance = {
      ...originalPerformance,
      now: () => elapsedMs,
    };

    assert.strictEqual(systemClock.now(), 1_234);

    elapsedMs = 15;
    assert.strictEqual(systemClock.now(), 1_239);
  });

  it('uses monotonic performance time when Temporal is unavailable', () => {
    Reflect.set(globalThis, 'Temporal', undefined);
    globalThis.performance = {
      ...originalPerformance,
      now: () => 34,
      timeOrigin: 1_200,
    };

    assert.strictEqual(systemClock.now(), 1_234);
  });

  it('returns milliseconds since 1970', () => {
    assert.ok(Math.abs(systemClock.now() - Date.now()) < 1_000);
  });
});

describe('Clock helpers', () => {
  it('converts injected clock timestamps to Date and ISO strings', () => {
    const iso = '2026-12-14T10:00:00.000Z';
    const clock: Clock = { now: () => Date.parse(iso) };

    assert.strictEqual(Clock.now(clock), Date.parse(iso));
    assert.strictEqual(Clock.nowDate(clock).toISOString(), iso);
    assert.strictEqual(Clock.nowIso(clock), iso);
  });

  it('defaults to Clock.system when no clock is passed', () => {
    const before = Date.now();
    const ms = Clock.now();
    const date = Clock.nowDate();
    const iso = Clock.nowIso();
    const after = Date.now();

    assert.strictEqual(systemClock, Clock.system);
    assert.ok(ms >= before - 1_000 && ms <= after + 1_000);
    assert.ok(
      date.getTime() >= before - 1_000 && date.getTime() <= after + 1_000,
    );
    assert.ok(
      Date.parse(iso) >= before - 1_000 && Date.parse(iso) <= after + 1_000,
    );
  });

  it('advances and resets time with Clock.fixed', () => {
    const clock = Clock.fixed('2026-12-14T10:00:00.000Z');

    assert.strictEqual(clock.nowIso(), '2026-12-14T10:00:00.000Z');
    assert.strictEqual(
      clock.nowDate().toISOString(),
      '2026-12-14T10:00:00.000Z',
    );

    clock.advanceBy(30_000);
    assert.strictEqual(clock.nowIso(), '2026-12-14T10:00:30.000Z');

    clock.set(new Date('2026-12-14T12:00:00.000Z'));
    assert.strictEqual(clock.nowIso(), '2026-12-14T12:00:00.000Z');

    clock.set(1_000);
    assert.strictEqual(clock.now(), 1_000);
  });
});
