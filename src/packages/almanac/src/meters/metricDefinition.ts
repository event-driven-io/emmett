import type { TelemetryName } from '../naming';

export type MetricUnit = 's' | 'By' | '1' | `{${string}}`;

export type InstrumentOptions = {
  unit: MetricUnit;
};

export type HistogramOptions = InstrumentOptions & {
  advice?: { explicitBucketBoundaries?: number[] };
};

export const DurationInSeconds = {
  unit: 's',
  advice: {
    explicitBucketBoundaries: [
      0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10,
    ],
  },
} satisfies HistogramOptions;

export type CounterDefinition<Name extends TelemetryName = TelemetryName> =
  InstrumentOptions & {
    readonly instrument: 'counter';
    readonly name: Name;
  };

export type HistogramDefinition<Name extends TelemetryName = TelemetryName> =
  HistogramOptions & {
    readonly instrument: 'histogram';
    readonly name: Name;
  };

export type GaugeDefinition<Name extends TelemetryName = TelemetryName> =
  InstrumentOptions & {
    readonly instrument: 'gauge';
    readonly name: Name;
  };

export type DurationDefinition<Name extends TelemetryName = TelemetryName> =
  HistogramOptions & {
    readonly instrument: 'duration';
    readonly name: Name;
  };

export const counterDefinition = <const Name extends TelemetryName>(
  name: Name,
  options: InstrumentOptions,
): CounterDefinition<Name> => ({ instrument: 'counter', name, ...options });

export const histogramDefinition = <const Name extends TelemetryName>(
  name: Name,
  options: HistogramOptions,
): HistogramDefinition<Name> => ({ instrument: 'histogram', name, ...options });

export const gaugeDefinition = <const Name extends TelemetryName>(
  name: Name,
  options: InstrumentOptions,
): GaugeDefinition<Name> => ({ instrument: 'gauge', name, ...options });

export const durationDefinition = <const Name extends TelemetryName>(
  name: Name,
): DurationDefinition<Name> => ({
  instrument: 'duration',
  name,
  ...DurationInSeconds,
});
