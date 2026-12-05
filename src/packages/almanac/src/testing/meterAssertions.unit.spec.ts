import { describe, expect, it } from 'vitest';
import { collectingMeter } from './collectingMeter';
import { assertThatMetrics } from './meterAssertions';

describe('meterAssertions', () => {
  it('accepts an absent counter when other counters have been recorded', () => {
    // Given
    const meter = collectingMeter();
    meter.counter('events.appended', { unit: '{event}' }).add(1);

    // When / Then
    assertThatMetrics(meter).haveNoCounterNamed(
      'projections.lock_not_acquired',
    );
  });

  it('rejects an absent-counter assertion when that counter has been recorded', () => {
    // Given
    const meter = collectingMeter();
    meter.counter('projections.lock_not_acquired', { unit: '{item}' }).add(1);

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
      .histogram('emmett.stream.appending.duration', { unit: 's' })
      .record(1);

    // When / Then
    expect(() =>
      assertThatMetrics(meter)
        .haveHistogramNamed('emmett.stream.appending.duration')
        .hasUnit('ms'),
    ).toThrow(
      'Expected histogram "emmett.stream.appending.duration" unit to be "ms", got "s"',
    );
  });
});
