import { describe, it } from 'vitest';
import { noopMeter } from './meter';

describe('noopMeter', () => {
  it('counter.add does not throw', () => {
    noopMeter()
      .counter('test.count', { unit: '{item}' })
      .add(1, { key: 'value' });
  });

  it('histogram.record does not throw', () => {
    noopMeter()
      .histogram('test.duration', { unit: 's' })
      .record(42, { status: 'success' });
  });

  it('gauge.record does not throw', () => {
    noopMeter().gauge('test.lag', { unit: '{event}' }).record(10);
  });

  it('duration timer does not throw', () => {
    const timer = noopMeter().duration('test.duration').startTimer();
    timer.stop({ status: 'success' });
  });
});
