import type {
  TelemetryAttributeValue,
  TelemetryAttributes,
} from '../attributes';
import type { MetricUnit } from '../meters';
import type {
  CollectedCounter,
  CollectedGauge,
  CollectedHistogram,
  CollectingMeter,
} from './collectingMeter';

type CollectedEntry = {
  value: number;
  unit?: MetricUnit;
  attributes?: TelemetryAttributes;
};

type CounterAssertions = {
  hasValue(value: number): CounterAssertions;
  recordedTimes(n: number): CounterAssertions;
  recordedValues(values: number[]): CounterAssertions;
  hasAttribute(
    key: string,
    value: TelemetryAttributeValue | undefined,
  ): CounterAssertions;
  hasAttributes(attrs: TelemetryAttributes): CounterAssertions;
  hasUnit(unit: MetricUnit): CounterAssertions;
};

type HistogramAssertions = {
  hasValue(value: number): HistogramAssertions;
  hasValueAtLeast(min: number): HistogramAssertions;
  recordedTimes(n: number): HistogramAssertions;
  recordedValues(values: number[]): HistogramAssertions;
  hasAttribute(
    key: string,
    value: TelemetryAttributeValue | undefined,
  ): HistogramAssertions;
  hasAttributes(attrs: TelemetryAttributes): HistogramAssertions;
  hasUnit(unit: MetricUnit): HistogramAssertions;
};

type GaugeAssertions = {
  hasValue(value: number): GaugeAssertions;
  recordedTimes(n: number): GaugeAssertions;
  recordedValues(values: number[]): GaugeAssertions;
  hasAttribute(
    key: string,
    value: TelemetryAttributeValue | undefined,
  ): GaugeAssertions;
  hasAttributes(attrs: TelemetryAttributes): GaugeAssertions;
  hasUnit(unit: MetricUnit): GaugeAssertions;
};

export type MetricFilter = {
  attributes?: TelemetryAttributes;
};

export type MeterCollectionAssertions = {
  haveCounterNamed(name: string, filter?: MetricFilter): CounterAssertions;
  haveNoCounterNamed(name: string): void;
  haveHistogramNamed(name: string, filter?: MetricFilter): HistogramAssertions;
  haveGaugeNamed(name: string, filter?: MetricFilter): GaugeAssertions;
};

const assertAttribute = (
  kind: string,
  name: string,
  attributes: Record<string, unknown> | undefined,
  key: string,
  value: unknown,
) => {
  const actual = attributes?.[key];
  const isEqual =
    Array.isArray(value) || (typeof value === 'object' && value !== null)
      ? JSON.stringify(actual) === JSON.stringify(value)
      : actual === value;
  if (!isEqual)
    throw new Error(
      `Expected ${kind} "${name}" attribute "${key}" to be ${JSON.stringify(value)}, got ${JSON.stringify(actual)}.\nExisting attributes: ${JSON.stringify(attributes ?? {}, null, 2)}`,
    );
};

const metricsAssertions = <Self>(
  kind: string,
  name: string,
  entries: CollectedEntry[],
  self: () => Self,
) => ({
  recordedTimes(n: number): Self {
    if (entries.length !== n)
      throw new Error(
        `Expected ${kind} "${name}" to be recorded ${n} time(s), got ${entries.length}`,
      );
    return self();
  },
  recordedValues(values: number[]): Self {
    const actual = entries.map((e) => e.value);
    if (JSON.stringify(actual) !== JSON.stringify(values))
      throw new Error(
        `Expected ${kind} "${name}" recorded values to be ${JSON.stringify(values)}, got ${JSON.stringify(actual)}`,
      );
    return self();
  },
  hasAttribute(key: string, value: TelemetryAttributeValue | undefined): Self {
    if (entries.length === 0)
      throw new Error(
        `Expected ${kind} "${name}" to exist but it was not recorded`,
      );
    for (const entry of entries)
      assertAttribute(kind, name, entry.attributes, key, value);
    return self();
  },
  hasAttributes(attrs: TelemetryAttributes): Self {
    for (const [key, value] of Object.entries(attrs))
      for (const entry of entries)
        assertAttribute(kind, name, entry.attributes, key, value);
    return self();
  },
  hasUnit(unit: MetricUnit): Self {
    const actual = entries[0]?.unit;
    if (actual !== unit)
      throw new Error(
        `Expected ${kind} "${name}" unit to be "${unit}", got "${actual}"`,
      );
    return self();
  },
});

const assertThatCounter = (
  entries: CollectedCounter[],
  name: string,
): CounterAssertions => {
  const self: CounterAssertions = {
    hasValue(value) {
      const total = entries.reduce((sum, e) => sum + e.value, 0);
      if (total !== value)
        throw new Error(
          `Expected counter "${name}" total value to be ${value}, got ${total} (across ${entries.length} recording(s))`,
        );
      return self;
    },
    ...metricsAssertions('counter', name, entries, () => self),
  };
  return self;
};

const assertThatHistogram = (
  entries: CollectedHistogram[],
  name: string,
): HistogramAssertions => {
  const self: HistogramAssertions = {
    hasValue(value) {
      const entry = entries[0];
      if (!entry)
        throw new Error(
          `Expected histogram "${name}" to exist but it was not recorded`,
        );
      if (entry.value !== value)
        throw new Error(
          `Expected histogram "${name}" value to be ${value}, got ${entry.value}`,
        );
      return self;
    },
    hasValueAtLeast(min) {
      const entry = entries[0];
      if (!entry)
        throw new Error(
          `Expected histogram "${name}" to exist but it was not recorded`,
        );
      if (entry.value < min)
        throw new Error(
          `Expected histogram "${name}" value to be >= ${min}, got ${entry.value}`,
        );
      return self;
    },
    ...metricsAssertions('histogram', name, entries, () => self),
  };
  return self;
};

const assertThatGauge = (
  entries: CollectedGauge[],
  name: string,
): GaugeAssertions => {
  const self: GaugeAssertions = {
    hasValue(value) {
      const entry = entries[0];
      if (!entry)
        throw new Error(
          `Expected gauge "${name}" to exist but it was not recorded`,
        );
      if (entry.value !== value)
        throw new Error(
          `Expected gauge "${name}" value to be ${value}, got ${entry.value}`,
        );
      return self;
    },
    ...metricsAssertions('gauge', name, entries, () => self),
  };
  return self;
};

const hasAttributes = (
  entry: CollectedEntry,
  filter: MetricFilter | undefined,
): boolean =>
  Object.entries(filter?.attributes ?? {}).every(([key, value]) =>
    Array.isArray(value)
      ? JSON.stringify(entry.attributes?.[key]) === JSON.stringify(value)
      : entry.attributes?.[key] === value,
  );

const findRecordings = <Entry extends CollectedEntry & { name: string }>(
  kind: string,
  recorded: Entry[],
  name: string,
  filter: MetricFilter | undefined,
): Entry[] => {
  const entries = recorded.filter(
    (entry) => entry.name === name && hasAttributes(entry, filter),
  );
  if (entries.length === 0)
    throw new Error(
      `Expected ${kind} named "${name}"${
        filter?.attributes
          ? ` with attributes ${JSON.stringify(filter.attributes)}`
          : ''
      } but found: [${[...new Set(recorded.map((entry) => entry.name))].join(', ')}]`,
    );
  return entries;
};

export const assertThatMetrics = (
  meter: CollectingMeter,
): MeterCollectionAssertions => ({
  haveNoCounterNamed(name) {
    if (meter.counters.some((counter) => counter.name === name))
      throw new Error(`Expected no counter named "${name}"`);
  },
  haveCounterNamed(name, filter) {
    return assertThatCounter(
      findRecordings('counter', meter.counters, name, filter),
      name,
    );
  },
  haveHistogramNamed(name, filter) {
    return assertThatHistogram(
      findRecordings('histogram', meter.histograms, name, filter),
      name,
    );
  },
  haveGaugeNamed(name, filter) {
    return assertThatGauge(
      findRecordings('gauge', meter.gauges, name, filter),
      name,
    );
  },
});
