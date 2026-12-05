import { startStopwatch, type Clock } from './clock';

export type Counter = {
  add(value: number, attributes?: Record<string, unknown>): void;
};

export type Histogram = {
  record(value: number, attributes?: Record<string, unknown>): void;
};

export type Gauge = {
  record(value: number, attributes?: Record<string, unknown>): void;
};

export type InstrumentOptions = {
  unit: string;
};

export type HistogramOptions = InstrumentOptions & {
  advice?: { explicitBucketBoundaries?: number[] };
};

export const DurationInSeconds: HistogramOptions = {
  unit: 's',
  advice: {
    explicitBucketBoundaries: [
      0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10,
    ],
  },
};

export type Timer = {
  stop(attributes?: Record<string, unknown>): void;
};

export type DurationHistogram = Histogram & {
  startTimer(): Timer;
};

export const durationHistogram = (
  histogram: Histogram,
  clock: Clock,
): DurationHistogram => ({
  record: (seconds, attributes) => histogram.record(seconds, attributes),
  startTimer: () => {
    const stopwatch = startStopwatch(clock);
    return {
      stop: (attributes) =>
        histogram.record(stopwatch.elapsedSeconds(), attributes),
    };
  },
});

export type Meter = {
  counter(name: string, options: InstrumentOptions): Counter;
  histogram(name: string, options: HistogramOptions): Histogram;
  duration(name: string): DurationHistogram;
  gauge(name: string, options: InstrumentOptions): Gauge;
};

const noMetrics: Meter = {
  counter: () => ({ add: () => {} }),
  histogram: () => ({ record: () => {} }),
  duration: () => ({
    record: () => {},
    startTimer: () => ({ stop: () => {} }),
  }),
  gauge: () => ({ record: () => {} }),
};

export const noopMeter = (): Meter => noMetrics;
