import {
  counterDefinition,
  durationDefinition,
  gaugeDefinition,
  histogramDefinition,
} from '../../meters/metricDefinition';
import { resetOtelGlobals } from './otelTesting';
import {
  AggregationTemporality,
  type DataPoint,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { metrics } from '@opentelemetry/api';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DurationInSeconds } from '../../meters';
import { otelMeter } from './otelMeter';

describe('otelMeter', () => {
  const exporter = new InMemoryMetricExporter(
    AggregationTemporality.CUMULATIVE,
  );
  const reader = new PeriodicExportingMetricReader({
    exporter,
    exportIntervalMillis: 60_000,
  });
  const provider = new MeterProvider({ readers: [reader] });

  beforeAll(() => {
    resetOtelGlobals();
    metrics.setGlobalMeterProvider(provider);
  });

  beforeEach(() => {
    exporter.reset();
  });

  async function collectMetrics() {
    await reader.forceFlush();
    return exporter.getMetrics();
  }

  it('counter.add creates an OTel counter and calls add', async () => {
    const meter = otelMeter('test-counter');
    meter
      .counter(counterDefinition('test.requests', { unit: '{request}' }))
      .add(5, { service: 'api' });

    const collected = await collectMetrics();
    const metric = collected
      .flatMap((rm) => rm.scopeMetrics)
      .flatMap((sm) => sm.metrics)
      .find((m) => m.descriptor.name === 'test.requests');

    expect(metric).toBeDefined();
  });

  it('histogram.record creates an OTel histogram and calls record', async () => {
    const meter = otelMeter('test-histogram');
    meter
      .histogram(histogramDefinition('request.duration', DurationInSeconds))
      .record(150, { endpoint: '/health' });

    const collected = await collectMetrics();
    const metric = collected
      .flatMap((rm) => rm.scopeMetrics)
      .flatMap((sm) => sm.metrics)
      .find((m) => m.descriptor.name === 'request.duration');

    expect(metric).toBeDefined();
  });

  it('gauge.record creates an OTel gauge and calls record', async () => {
    const meter = otelMeter('test-gauge');
    meter
      .gauge(gaugeDefinition('queue.depth', { unit: '{message}' }))
      .record(42, { queue: 'events' });

    const collected = await collectMetrics();
    const metric = collected
      .flatMap((rm) => rm.scopeMetrics)
      .flatMap((sm) => sm.metrics)
      .find((m) => m.descriptor.name === 'queue.depth');

    expect(metric).toBeDefined();
  });

  it('observableGauge reads an async callback when metrics are collected', async () => {
    let lag = 4;
    const meter = otelMeter('test-observable-gauge');
    const gauge = meter.observableGauge(
      gaugeDefinition('processor.lag', { unit: '{message}' }),
      async (result) => {
        await Promise.resolve();
        result.observe(lag, { 'processor.id': 'carts' });
      },
    );

    const first = await collectMetrics();
    lag = 2;
    exporter.reset();
    const second = await collectMetrics();
    gauge.remove();

    const points = (collected: typeof first) =>
      collected
        .flatMap((rm) => rm.scopeMetrics)
        .filter((sm) => sm.scope.name === 'test-observable-gauge')
        .flatMap((sm) => sm.metrics)
        .filter((m) => m.descriptor.name === 'processor.lag')
        .flatMap((m) => m.dataPoints as DataPoint<number>[])
        .map(({ value, attributes }) => ({ value, attributes }));
    expect(points(first)).toEqual([
      { value: 4, attributes: { 'processor.id': 'carts' } },
    ]);
    expect(points(second)).toEqual([
      { value: 2, attributes: { 'processor.id': 'carts' } },
    ]);
  });

  it.each([
    [
      'counter',
      (meter: ReturnType<typeof otelMeter>) =>
        meter
          .counter(counterDefinition('events.appended', { unit: '{event}' }))
          .add(1),
    ],
    [
      'histogram',
      (meter: ReturnType<typeof otelMeter>) =>
        meter
          .histogram(
            histogramDefinition('events.appended', { unit: '{event}' }),
          )
          .record(1),
    ],
    [
      'gauge',
      (meter: ReturnType<typeof otelMeter>) =>
        meter
          .gauge(gaugeDefinition('events.appended', { unit: '{event}' }))
          .record(1),
    ],
  ])('passes the unit of a %s to OpenTelemetry', async (kind, record) => {
    // Given
    const meter = otelMeter(`test-unit-${kind}`);

    // When
    record(meter);

    // Then
    const metric = (await collectMetrics())
      .flatMap((rm) => rm.scopeMetrics)
      .filter((sm) => sm.scope.name === `test-unit-${kind}`)
      .flatMap((sm) => sm.metrics)
      .find((m) => m.descriptor.name === 'events.appended');
    expect(metric?.descriptor.unit).toBe('{event}');
  });

  it('records durations in seconds with buckets sized for seconds', async () => {
    // Given
    const meter = otelMeter('test-duration-in-seconds');

    // When
    meter
      .histogram(histogramDefinition('handling.duration', DurationInSeconds))
      .record(0.03);

    // Then
    const metric = (await collectMetrics())
      .flatMap((rm) => rm.scopeMetrics)
      .filter((sm) => sm.scope.name === 'test-duration-in-seconds')
      .flatMap((sm) => sm.metrics)
      .find((m) => m.descriptor.name === 'handling.duration');
    expect(metric?.descriptor.unit).toBe('s');
    expect(metric?.dataPoints[0]?.value).toMatchObject({
      buckets: {
        boundaries: [
          0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5,
          10,
        ],
      },
    });
  });

  it('times a duration in seconds with its clock and buckets sized for seconds', async () => {
    // Given
    let now = 1000;
    const meter = otelMeter('test-timed-duration', {
      clock: { now: () => now },
    });
    const timer = meter
      .duration(durationDefinition('handling.duration'))
      .startTimer();

    // When
    now += 30;
    timer.stop({ status: 'success' });

    // Then
    const metric = (await collectMetrics())
      .flatMap((rm) => rm.scopeMetrics)
      .filter((sm) => sm.scope.name === 'test-timed-duration')
      .flatMap((sm) => sm.metrics)
      .find((m) => m.descriptor.name === 'handling.duration');
    expect(metric?.descriptor.unit).toBe('s');
    expect(metric?.dataPoints[0]?.attributes).toEqual({ status: 'success' });
    expect(metric?.dataPoints[0]?.value).toMatchObject({
      sum: 0.03,
      buckets: {
        boundaries: [
          0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5,
          10,
        ],
      },
    });
  });
});
