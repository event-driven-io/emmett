import type {
  Counter,
  Gauge,
  Histogram,
  InstrumentOptions,
  Meter,
} from './meter';

export const compositeMeter = (...meters: Meter[]): Meter => ({
  counter: (name: string, options?: InstrumentOptions): Counter => ({
    add: (value, attributes) =>
      meters.forEach((m) => m.counter(name, options).add(value, attributes)),
  }),
  histogram: (name: string, options?: InstrumentOptions): Histogram => ({
    record: (value, attributes) =>
      meters.forEach((m) =>
        m.histogram(name, options).record(value, attributes),
      ),
  }),
  gauge: (name: string, options?: InstrumentOptions): Gauge => ({
    record: (value, attributes) =>
      meters.forEach((m) => m.gauge(name, options).record(value, attributes)),
  }),
});
