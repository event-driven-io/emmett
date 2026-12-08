import {
  counterDefinition,
  durationDefinition,
  gaugeDefinition,
  histogramDefinition,
} from './metricDefinition';
import { describe, expect, it } from 'vitest';
import { noopMeter } from './meter';

describe('noopMeter', () => {
  it('counter.add does not throw', () => {
    noopMeter()
      .counter(counterDefinition('test.count', { unit: '{item}' }))
      .add(1, { key: 'value' });
  });

  it('histogram.record does not throw', () => {
    noopMeter()
      .histogram(histogramDefinition('test.duration', { unit: 's' }))
      .record(42, { status: 'success' });
  });

  it('gauge.record does not throw', () => {
    noopMeter()
      .gauge(gaugeDefinition('test.lag', { unit: '{event}' }))
      .record(10);
  });

  it('observableGauge never calls its callback and can be removed', () => {
    let called = false;
    const gauge = noopMeter().observableGauge(
      gaugeDefinition('test.lag', { unit: '{message}' }),
      () => {
        called = true;
      },
    );

    gauge.remove();
    expect(called).toBe(false);
  });

  it('duration timer does not throw', () => {
    const timer = noopMeter()
      .duration(durationDefinition('test.duration'))
      .startTimer();
    timer.stop({ status: 'success' });
  });
});

describe('metric attributes', () => {
  it('accept only values that OpenTelemetry can export', () => {
    const counter = noopMeter().counter(
      counterDefinition('test.items', { unit: '{item}' }),
    );

    counter.add(1, {
      'test.name': 'cart',
      'test.size': 2,
      'test.active': true,
      'test.tags': ['a', 'b'],
      'test.missing': undefined,
    });
    // @ts-expect-error OpenTelemetry drops object attribute values
    counter.add(1, { 'test.cart': { id: 'cart-1' } });
    noopMeter()
      .duration(durationDefinition('test.duration'))
      .startTimer()
      // @ts-expect-error OpenTelemetry drops object attribute values
      .stop({ 'test.cart': { id: 'cart-1' } });
  });
});
