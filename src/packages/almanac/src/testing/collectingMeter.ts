import type { MetricAttributes } from '../attributes';
import {
  durationHistogram,
  systemClock,
  type Clock,
  type Counter,
  type Gauge,
  type Histogram,
  type HistogramOptions,
  type Meter,
  type MetricUnit,
  type ObservableCallback,
} from '../meters';

export type CollectedCounter = {
  name: string;
  value: number;
  unit: MetricUnit;
  attributes?: MetricAttributes;
};
export type CollectedHistogram = {
  name: string;
  value: number;
  unit: MetricUnit;
  attributes?: MetricAttributes;
};
export type CollectedGauge = {
  name: string;
  value: number;
  unit: MetricUnit;
  attributes?: MetricAttributes;
};

export type CollectingMeter = Meter & {
  counters: CollectedCounter[];
  histograms: CollectedHistogram[];
  gauges: CollectedGauge[];
  collect(): Promise<void>;
};

export const collectingMeter = (
  options: { clock?: Clock } = {},
): CollectingMeter => {
  const counters: CollectedCounter[] = [];
  const histograms: CollectedHistogram[] = [];
  const gauges: CollectedGauge[] = [];
  const observers = new Set<() => Promise<void>>();

  const histogram = ({
    name,
    unit,
  }: HistogramOptions & { name: string }): Histogram => ({
    record: (value, attributes) =>
      histograms.push({ name, value, unit, attributes }),
  });

  return {
    counters,
    histograms,
    gauges,
    counter: ({ name, unit }): Counter => ({
      add: (value, attributes) =>
        counters.push({ name, value, unit, attributes }),
    }),
    histogram,
    duration: (definition) =>
      durationHistogram(histogram(definition), options.clock ?? systemClock),
    gauge: ({ name, unit }): Gauge => ({
      record: (value, attributes) =>
        gauges.push({ name, value, unit, attributes }),
    }),
    observableGauge: ({ name, unit }, callback: ObservableCallback) => {
      const observe = async () =>
        callback({
          observe: (value, attributes) =>
            gauges.push({ name, value, unit, attributes }),
        });
      observers.add(observe);
      return { remove: () => observers.delete(observe) };
    },
    collect: async () => {
      for (const observe of observers) await observe();
    },
  };
};
