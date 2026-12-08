import type {
  Counter,
  DurationHistogram,
  Gauge,
  Histogram,
  Meter,
  ObservableCallback,
  ObservableGauge,
} from './meter';
import type {
  CounterDefinition,
  DurationDefinition,
  GaugeDefinition,
  HistogramDefinition,
} from './metricDefinition';

export const compositeMeter = (...meters: Meter[]): Meter => ({
  counter: (definition: CounterDefinition): Counter => ({
    add: (value, attributes) =>
      meters.forEach((m) => m.counter(definition).add(value, attributes)),
  }),
  histogram: (definition: HistogramDefinition): Histogram => ({
    record: (value, attributes) =>
      meters.forEach((m) => m.histogram(definition).record(value, attributes)),
  }),
  duration: (definition: DurationDefinition): DurationHistogram => ({
    record: (seconds, attributes) =>
      meters.forEach((m) => m.duration(definition).record(seconds, attributes)),
    startTimer: () => {
      const timers = meters.map((m) => m.duration(definition).startTimer());
      return {
        stop: (attributes) => timers.forEach((t) => t.stop(attributes)),
      };
    },
  }),
  gauge: (definition: GaugeDefinition): Gauge => ({
    record: (value, attributes) =>
      meters.forEach((m) => m.gauge(definition).record(value, attributes)),
  }),
  observableGauge: (
    definition: GaugeDefinition,
    callback: ObservableCallback,
  ): ObservableGauge => {
    const gauges = meters.map((m) => m.observableGauge(definition, callback));
    return { remove: () => gauges.forEach((g) => g.remove()) };
  },
});
