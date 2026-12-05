import {
  DurationInSeconds,
  durationHistogram,
  systemClock,
  type Clock,
  type Counter,
  type Gauge,
  type Histogram,
  type HistogramOptions,
  type InstrumentOptions,
  type Meter,
} from '../meters';

export type CollectedCounter = {
  name: string;
  value: number;
  unit: string;
  attributes?: Record<string, unknown>;
};
export type CollectedHistogram = {
  name: string;
  value: number;
  unit: string;
  attributes?: Record<string, unknown>;
};
export type CollectedGauge = {
  name: string;
  value: number;
  unit: string;
  attributes?: Record<string, unknown>;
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

  const histogram = (name: string, options: HistogramOptions): Histogram => ({
    record: (value, attributes) =>
      histograms.push({ name, value, unit: options.unit, attributes }),
  });

  return {
    counters,
    histograms,
    gauges,
    counter: (name: string, options: InstrumentOptions): Counter => ({
      add: (value, attributes) =>
        counters.push({ name, value, unit: options.unit, attributes }),
    }),
    histogram,
    duration: (name: string) =>
      durationHistogram(
        histogram(name, DurationInSeconds),
        options.clock ?? systemClock,
      ),
    gauge: (name: string, options: InstrumentOptions): Gauge => ({
      record: (value, attributes) =>
        gauges.push({ name, value, unit: options.unit, attributes }),
    }),
  };
};
