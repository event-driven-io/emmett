import type { TelemetryAttributes } from '../attributes';
import { startStopwatch, type Clock } from './clock';
import type {
  CounterDefinition,
  DurationDefinition,
  GaugeDefinition,
  HistogramDefinition,
} from './metricDefinition';

export type Counter = {
  add(value: number, attributes?: TelemetryAttributes): void;
};

export type Histogram = {
  record(value: number, attributes?: TelemetryAttributes): void;
};

export type Gauge = {
  record(value: number, attributes?: TelemetryAttributes): void;
};

export type Timer = {
  stop(attributes?: TelemetryAttributes): void;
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
  counter(definition: CounterDefinition): Counter;
  histogram(definition: HistogramDefinition): Histogram;
  duration(definition: DurationDefinition): DurationHistogram;
  gauge(definition: GaugeDefinition): Gauge;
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
