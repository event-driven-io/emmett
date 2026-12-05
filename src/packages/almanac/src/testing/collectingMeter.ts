import type {
  Counter,
  Gauge,
  Histogram,
  InstrumentOptions,
  Meter,
} from '../meters';

export type CollectedCounter = {
  name: string;
  value: number;
  unit?: string;
  attributes?: Record<string, unknown>;
};
export type CollectedHistogram = {
  name: string;
  value: number;
  unit?: string;
  attributes?: Record<string, unknown>;
};
export type CollectedGauge = {
  name: string;
  value: number;
  unit?: string;
  attributes?: Record<string, unknown>;
};

export type CollectingMeter = Meter & {
  counters: CollectedCounter[];
  histograms: CollectedHistogram[];
  gauges: CollectedGauge[];
};

export const collectingMeter = (): CollectingMeter => {
  const counters: CollectedCounter[] = [];
  const histograms: CollectedHistogram[] = [];
  const gauges: CollectedGauge[] = [];

  return {
    counters,
    histograms,
    gauges,
    counter: (name: string, options?: InstrumentOptions): Counter => ({
      add: (value, attributes) =>
        counters.push({ name, value, unit: options?.unit, attributes }),
    }),
    histogram: (name: string, options?: InstrumentOptions): Histogram => ({
      record: (value, attributes) =>
        histograms.push({ name, value, unit: options?.unit, attributes }),
    }),
    gauge: (name: string, options?: InstrumentOptions): Gauge => ({
      record: (value, attributes) =>
        gauges.push({ name, value, unit: options?.unit, attributes }),
    }),
  };
};
