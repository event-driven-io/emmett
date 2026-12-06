import { describe, expect, expectTypeOf, it } from 'vitest';
import { collectingMeter } from '../testing';
import {
  DurationInSeconds,
  counterDefinition,
  durationDefinition,
  gaugeDefinition,
  histogramDefinition,
  type CounterDefinition,
  type DurationDefinition,
} from './metricDefinition';

describe('metric definitions', () => {
  it('keep the metric name as its literal type', () => {
    expectTypeOf(
      counterDefinition('emmett.events.appended', { unit: '{event}' }),
    ).toEqualTypeOf<CounterDefinition<'emmett.events.appended'>>();
    expectTypeOf(
      durationDefinition('emmett.command.handling.duration'),
    ).toEqualTypeOf<DurationDefinition<'emmett.command.handling.duration'>>();
  });

  it('accept only telemetry names', () => {
    // @ts-expect-error a name must be lowercase and have a dot
    counterDefinition('Requests', { unit: '{request}' });
    // @ts-expect-error a name must have a dot
    gaugeDefinition('lag', { unit: '{event}' });
  });

  it('require a unit', () => {
    // @ts-expect-error a counter needs a unit
    counterDefinition('test.requests');
    // @ts-expect-error a histogram needs a unit
    histogramDefinition('test.request.size');
    // @ts-expect-error a gauge needs a unit
    gaugeDefinition('test.queue.depth');
  });

  it('accept only units that follow the conventions', () => {
    // @ts-expect-error durations are measured in seconds
    histogramDefinition('emmett.stream.reading.duration', { unit: 'ms' });
    expect(
      histogramDefinition('emmett.stream.reading.size', { unit: '{event}' })
        .unit,
    ).toBe('{event}');
  });

  it('measure a duration in seconds with buckets sized for seconds', () => {
    expect(durationDefinition('emmett.command.handling.duration')).toEqual({
      instrument: 'duration',
      name: 'emmett.command.handling.duration',
      ...DurationInSeconds,
    });
  });

  it('create only the instrument they define', () => {
    const meter = collectingMeter();
    const appended = counterDefinition('emmett.events.appended', {
      unit: '{event}',
    });

    // @ts-expect-error a counter definition does not create a gauge
    meter.gauge(appended);
    meter.counter(appended).add(2, { 'emmett.event.type': 'ItemAdded' });

    expect(meter.counters).toEqual([
      {
        name: 'emmett.events.appended',
        value: 2,
        unit: '{event}',
        attributes: { 'emmett.event.type': 'ItemAdded' },
      },
    ]);
  });
});
