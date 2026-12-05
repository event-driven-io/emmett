import { metrics } from '@opentelemetry/api';
import type { Meter } from '../../meters/meter';

export const otelMeter = (meterName = 'almanac'): Meter => {
  const meter = metrics.getMeter(meterName);
  return {
    counter: (name, options) => {
      const counter = meter.createCounter(name, options);
      return { add: (value, attrs) => counter.add(value, attrs) };
    },
    histogram: (name, options) => {
      const histogram = meter.createHistogram(name, options);
      return {
        record: (value, attrs) => histogram.record(value, attrs),
      };
    },
    gauge: (name, options) => {
      const gauge = meter.createGauge(name, options);
      return {
        record: (value, attrs) => gauge.record(value, attrs),
      };
    },
  };
};
