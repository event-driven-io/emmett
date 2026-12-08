import {
  counterDefinition,
  durationDefinition,
  gaugeDefinition,
} from './metricDefinition';
import { describe, expect, it } from 'vitest';
import { assertThatMetrics, collectingMeter } from '../testing';
import { compositeMeter } from './compositeMeter';

describe('compositeMeter', () => {
  it('counter.add calls add on all inner meters', () => {
    const m1 = collectingMeter();
    const m2 = collectingMeter();

    compositeMeter(m1, m2)
      .counter(counterDefinition('test.x', { unit: '{item}' }))
      .add(1);

    expect(m1.counters).toEqual([
      { name: 'test.x', value: 1, unit: '{item}', attributes: undefined },
    ]);
    expect(m2.counters).toEqual([
      { name: 'test.x', value: 1, unit: '{item}', attributes: undefined },
    ]);
  });

  it('registers an observable gauge on all inner meters and removes it from all', async () => {
    const m1 = collectingMeter();
    const m2 = collectingMeter();

    const gauge = compositeMeter(m1, m2).observableGauge(
      gaugeDefinition('test.lag', { unit: '{message}' }),
      (result) => result.observe(4, { 'test.processor.id': 'carts' }),
    );
    await m1.collect();
    await m2.collect();
    gauge.remove();
    await m1.collect();
    await m2.collect();

    const expected = [
      {
        name: 'test.lag',
        value: 4,
        unit: '{message}',
        attributes: { 'test.processor.id': 'carts' },
      },
    ];
    expect(m1.gauges).toEqual(expected);
    expect(m2.gauges).toEqual(expected);
  });

  it('passes the unit to all inner meters', () => {
    // Given
    const m1 = collectingMeter();
    const m2 = collectingMeter();

    // When
    compositeMeter(m1, m2)
      .gauge(gaugeDefinition('emmett.processor.lag', { unit: '{event}' }))
      .record(3);

    // Then
    assertThatMetrics(m1)
      .haveGaugeNamed('emmett.processor.lag')
      .hasUnit('{event}');
    assertThatMetrics(m2)
      .haveGaugeNamed('emmett.processor.lag')
      .hasUnit('{event}');
  });

  it('times a duration on all inner meters, each with its own clock', () => {
    // Given
    let first = 0;
    let second = 500;
    const m1 = collectingMeter({ clock: { now: () => first } });
    const m2 = collectingMeter({ clock: { now: () => second } });
    const timer = compositeMeter(m1, m2)
      .duration(durationDefinition('emmett.stream.appending.duration'))
      .startTimer();

    // When
    first += 1500;
    second += 250;
    timer.stop({ status: 'success' });

    // Then
    expect(m1.histograms).toEqual([
      {
        name: 'emmett.stream.appending.duration',
        value: 1.5,
        unit: 's',
        attributes: { status: 'success' },
      },
    ]);
    expect(m2.histograms).toEqual([
      {
        name: 'emmett.stream.appending.duration',
        value: 0.25,
        unit: 's',
        attributes: { status: 'success' },
      },
    ]);
  });

  it('records a duration measured elsewhere on all inner meters', () => {
    const m1 = collectingMeter();
    const m2 = collectingMeter();

    compositeMeter(m1, m2)
      .duration(durationDefinition('emmett.consumer.poll.duration'))
      .record(2);

    assertThatMetrics(m1)
      .haveHistogramNamed('emmett.consumer.poll.duration')
      .hasValue(2)
      .hasUnit('s');
    assertThatMetrics(m2)
      .haveHistogramNamed('emmett.consumer.poll.duration')
      .hasValue(2)
      .hasUnit('s');
  });
});
