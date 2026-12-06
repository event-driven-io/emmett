import type { TelemetryAttributes } from '../attributes';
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
} from '../meters';

export type CollectedCounter = {
  name: string;
  value: number;
  unit: MetricUnit;
  attributes?: TelemetryAttributes;
};
export type CollectedHistogram = {
  name: string;
  value: number;
  unit: MetricUnit;
  attributes?: TelemetryAttributes;
};
export type CollectedGauge = {
  name: string;
  value: number;
  unit: MetricUnit;
  attributes?: TelemetryAttributes;
};

export type CollectingMeter = Meter & {
  counters: CollectedCounter[];
  histograms: CollectedHistogram[];
  gauges: CollectedGauge[];
};

export const collectingMeter = (
  options: { clock?: Clock } = {},
): CollectingMeter => {
  const counters: CollectedCounter[] = [];
  const histograms: CollectedHistogram[] = [];
  const gauges: CollectedGauge[] = [];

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
  };
};
