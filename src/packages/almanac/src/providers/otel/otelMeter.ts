import { metrics } from '@opentelemetry/api';
import { systemClock, type Clock } from '../../meters/clock';
import {
  DurationInSeconds,
  durationHistogram,
  type Histogram,
  type HistogramOptions,
  type Meter,
} from '../../meters/meter';

export const otelMeter = (
  meterName = 'almanac',
  meterOptions: { clock?: Clock } = {},
): Meter => {
  const meter = metrics.getMeter(meterName);
  const histogram = (name: string, options: HistogramOptions): Histogram => {
    const otelHistogram = meter.createHistogram(name, options);
    return {
      record: (value, attrs) => otelHistogram.record(value, attrs),
    };
  };
  return {
    counter: (name, options) => {
      const counter = meter.createCounter(name, options);
      return { add: (value, attrs) => counter.add(value, attrs) };
    },
    histogram,
    duration: (name) =>
      durationHistogram(
        histogram(name, DurationInSeconds),
        meterOptions.clock ?? systemClock,
      ),
    gauge: (name, options) => {
      const gauge = meter.createGauge(name, options);
      return {
        record: (value, attrs) => gauge.record(value, attrs),
      };
    },
  };
};
