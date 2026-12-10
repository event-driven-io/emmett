import {
  counterDefinition,
  histogramDefinition,
} from '../meters/metricDefinition';
import { describe, expect, it } from 'vitest';
import { collectingMeter } from './collectingMeter';
import { assertThatMetrics } from './meterAssertions';

describe('meterAssertions', () => {
  it('accepts an absent counter when other counters have been recorded', () => {
    // Given
    const meter = collectingMeter();
    meter
      .counter(counterDefinition('events.appended', { unit: '{event}' }))
      .add(1);

    // When / Then
    assertThatMetrics(meter).haveNoCounterNamed(
      'projections.lock_not_acquired',
    );
  });

  it('rejects an absent-counter assertion when that counter has been recorded', () => {
    // Given
    const meter = collectingMeter();
    meter
      .counter(
        counterDefinition('projections.lock_not_acquired', { unit: '{item}' }),
      )
      .add(1);

    // When / Then
    expect(() =>
      assertThatMetrics(meter).haveNoCounterNamed(
        'projections.lock_not_acquired',
      ),
    ).toThrow('Expected no counter named "projections.lock_not_acquired"');
  });

  it('rejects a unit assertion when the metric was recorded with another unit', () => {
    // Given
    const meter = collectingMeter();
    meter
      .histogram(
        histogramDefinition('emmett.stream.appending.duration', { unit: 's' }),
      )
      .record(1);

    // When / Then
    expect(() =>
      assertThatMetrics(meter)
        .haveHistogramNamed('emmett.stream.appending.duration')
        .hasUnit('{event}'),
    ).toThrow(
      'Expected histogram "emmett.stream.appending.duration" unit to be "{event}", got "s"',
    );
  });

  it('asserts only the recordings with the given attributes', () => {
    // Given
    const meter = collectingMeter();
    const duration = meter.histogram(
      histogramDefinition('test.delivery.duration', { unit: 's' }),
    );
    duration.record(1, { 'test.processor': 'p1' });
    duration.record(2, { 'test.processor': 'p2' });

    // When / Then
    assertThatMetrics(meter)
      .haveHistogramNamed('test.delivery.duration', {
        attributes: { 'test.processor': 'p2' },
      })
      .recordedTimes(1)
      .hasValue(2);
  });

  it('throws when no recording has the given attributes', () => {
    // Given
    const meter = collectingMeter();
    meter
      .counter(counterDefinition('test.deliveries', { unit: '{delivery}' }))
      .add(1, { 'test.processor': 'p1' });

    // When / Then
    expect(() =>
      assertThatMetrics(meter).haveCounterNamed('test.deliveries', {
        attributes: { 'test.processor': 'p3' },
      }),
    ).toThrow(
      'Expected counter named "test.deliveries" with attributes {"test.processor":"p3"}',
    );
  });

  it('checks attributes on every recording, not only the first one', () => {
    // Given
    const meter = collectingMeter();
    const deliveries = meter.counter(
      counterDefinition('test.deliveries', { unit: '{delivery}' }),
    );
    deliveries.add(1, { 'test.processor': 'p1' });
    deliveries.add(1, { 'test.processor': 'p2' });

    // When / Then
    expect(() =>
      assertThatMetrics(meter)
        .haveCounterNamed('test.deliveries')
        .hasAttribute('test.processor', 'p1'),
    ).toThrow(
      'Expected counter "test.deliveries" attribute "test.processor" to be "p1", got "p2"',
    );
  });
});
