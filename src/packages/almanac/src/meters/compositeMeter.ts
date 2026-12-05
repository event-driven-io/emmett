import type {
  Counter,
  DurationHistogram,
  Gauge,
  Histogram,
  HistogramOptions,
  InstrumentOptions,
  Meter,
} from './meter';

export const compositeMeter = (...meters: Meter[]): Meter => ({
  counter: (name: string, options: InstrumentOptions): Counter => ({
    add: (value, attributes) =>
      meters.forEach((m) => m.counter(name, options).add(value, attributes)),
  }),
  histogram: (name: string, options: HistogramOptions): Histogram => ({
    record: (value, attributes) =>
      meters.forEach((m) =>
        m.histogram(name, options).record(value, attributes),
      ),
  }),
  duration: (name: string): DurationHistogram => ({
    record: (seconds, attributes) =>
      meters.forEach((m) => m.duration(name).record(seconds, attributes)),
    startTimer: () => {
      const timers = meters.map((m) => m.duration(name).startTimer());
      return {
        stop: (attributes) => timers.forEach((t) => t.stop(attributes)),
      };
    },
  }),
  gauge: (name: string, options: InstrumentOptions): Gauge => ({
    record: (value, attributes) =>
      meters.forEach((m) => m.gauge(name, options).record(value, attributes)),
  }),
});
