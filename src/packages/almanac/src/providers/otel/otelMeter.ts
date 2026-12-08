import {
  metrics,
  type ObservableCallback as OtelObservableCallback,
} from '@opentelemetry/api';
import { systemClock, type Clock } from '../../meters/clock';
import {
  durationHistogram,
  type Histogram,
  type Meter,
} from '../../meters/meter';
import type { HistogramOptions } from '../../meters/metricDefinition';

export const otelMeter = (
  meterName = 'almanac',
  meterOptions: { clock?: Clock } = {},
): Meter => {
  const meter = metrics.getMeter(meterName);
  const histogram = ({
    name,
    unit,
    advice,
  }: HistogramOptions & { name: string }): Histogram => {
    const otelHistogram = meter.createHistogram(name, { unit, advice });
    return {
      record: (value, attrs) => otelHistogram.record(value, attrs),
    };
  };
  return {
    counter: ({ name, unit }) => {
      const counter = meter.createCounter(name, { unit });
      return { add: (value, attrs) => counter.add(value, attrs) };
    },
    histogram,
    duration: (definition) =>
      durationHistogram(
        histogram(definition),
        meterOptions.clock ?? systemClock,
      ),
    gauge: ({ name, unit }) => {
      const gauge = meter.createGauge(name, { unit });
      return {
        record: (value, attrs) => gauge.record(value, attrs),
      };
    },
    observableGauge: ({ name, unit }, callback) => {
      const gauge = meter.createObservableGauge(name, { unit });
      const otelCallback: OtelObservableCallback = (result) =>
        callback({ observe: (value, attrs) => result.observe(value, attrs) });
      gauge.addCallback(otelCallback);
      return { remove: () => gauge.removeCallback(otelCallback) };
    },
  };
};
