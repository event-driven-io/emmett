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
  unit?: string;
};

export type Meter = {
  counter(name: string, options?: InstrumentOptions): Counter;
  histogram(name: string, options?: InstrumentOptions): Histogram;
  gauge(name: string, options?: InstrumentOptions): Gauge;
};

const noMetrics: Meter = {
  counter: () => ({ add: () => {} }),
  histogram: () => ({ record: () => {} }),
  gauge: () => ({ record: () => {} }),
};

export const noopMeter = (): Meter => noMetrics;
