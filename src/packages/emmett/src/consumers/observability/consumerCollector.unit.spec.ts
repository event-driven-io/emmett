import {
  assertThatMetrics,
  collectingMeter,
  collectingTracer,
  defaultObservabilityContextGenerator,
  noopLogger,
  ObservabilitySpec,
  testObservabilityContextGenerator,
} from '@event-driven-io/almanac';
import { afterEach, describe, expect, it } from 'vitest';
import { EmmettError } from '../../errors';
import {
  EmmettAttributes,
  EmmettMetrics,
  EmmettTelemetryNaming,
  setDefaultObservability,
} from '../../observability';
import { consumerCollector, consumerObservability } from './consumerCollector';

const A = EmmettAttributes;

afterEach(() => setDefaultObservability(undefined));

const given = ObservabilitySpec.for({
  naming: {
    ...EmmettTelemetryNaming,
    externalNames: ['test.using_global_observability'],
  },
});

describe('consumerCollector', () => {
  it('traceDelivery records a root deliver span with the processor id and the wait time', async () => {
    await given((config) =>
      consumerCollector({ ...config, pollTracing: 'verbose' as const }),
    )
      .when((collector) =>
        collector.traceDelivery(
          { processorId: 'cart-summary', waitInSeconds: 0.5 },
          () => Promise.resolve(),
        ),
      )
      .then(({ spans, metrics }) => {
        spans
          .hasSingleSpanNamed('emmett.consumer.deliver cart-summary')
          .hasNoParent()
          .hasAttributes({
            [A.processor.id]: 'cart-summary',
            [A.consumer.poll.wait.duration]: 0.5,
          });
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.deliver.duration.name)
          .hasAttributes({ [A.processor.id]: 'cart-summary' });
      });
  });

  it('traceDelivery records a root deliver span when pollTracing=active', async () => {
    await given((config) =>
      consumerCollector({ ...config, pollTracing: 'active' as const }),
    )
      .when((collector) =>
        collector.traceDelivery({ processorId: 'p1', waitInSeconds: 0 }, () =>
          Promise.resolve(),
        ),
      )
      .then(({ spans }) =>
        spans.hasSingleSpanNamed('emmett.consumer.deliver p1').hasNoParent(),
      );
  });

  it('traceDelivery records no span when pollTracing=off, and still records the delivery duration', async () => {
    await given((config) =>
      consumerCollector({ ...config, pollTracing: 'off' as const }),
    )
      .when((collector) =>
        collector.traceDelivery({ processorId: 'p1', waitInSeconds: 0 }, () =>
          Promise.resolve(),
        ),
      )
      .then(({ spans, metrics }) => {
        spans.haveNoSpans();
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.deliver.duration.name)
          .recordedTimes(1);
      });
  });

  it('a delivery whose processor stops with an error fails the deliver span and records error.type', async () => {
    await given((config) =>
      consumerCollector({ ...config, pollTracing: 'verbose' as const }),
    )
      .when((collector) =>
        collector.traceDelivery({ processorId: 'p1', waitInSeconds: 0 }, () =>
          Promise.resolve({ type: 'STOP', error: new EmmettError('boom') }),
        ),
      )
      .then(({ spans, metrics }) => {
        spans
          .hasSingleSpanNamed('emmett.consumer.deliver p1')
          .hasStatus('error')
          .hasAttribute('error.type', 'EmmettError');
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.deliver.duration.name)
          .hasAttribute('error.type', 'EmmettError');
      });
  });

  it('a failed delivery fails the consumer.deliver span and logs nothing', async () => {
    const err = new Error('delivery failed');
    await given((config) =>
      consumerCollector({ ...config, pollTracing: 'verbose' as const }),
    )
      .when((collector) =>
        collector
          .traceDelivery({ processorId: 'p1', waitInSeconds: 0 }, () =>
            Promise.reject(err),
          )
          .catch(() => undefined),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.consumer.deliver p1')
          .hasError(err)
          .noLogs(),
      );
  });

  it('records the delivery duration in seconds for each processor it delivers to', async () => {
    let now = 0;
    const meter = collectingMeter({ clock: { now: () => now } });
    const collector = consumerCollector({
      tracer: collectingTracer(),
      meter,
      logger: noopLogger,
      pollTracing: 'active',
      contextGenerator: defaultObservabilityContextGenerator,
      attributeTarget: 'both',
    });

    await collector.traceDelivery(
      { processorId: 'p1', waitInSeconds: 0 },
      () => {
        now += 200;
        return Promise.resolve();
      },
    );
    await collector.traceDelivery(
      { processorId: 'p2', waitInSeconds: 0 },
      () => {
        now += 400;
        return Promise.resolve();
      },
    );

    const metrics = assertThatMetrics(meter);
    metrics
      .haveHistogramNamed(EmmettMetrics.consumer.deliver.duration.name)
      .recordedTimes(2)
      .hasUnit('s');
    metrics
      .haveHistogramNamed(EmmettMetrics.consumer.deliver.duration.name, {
        attributes: { [A.processor.id]: 'p1' },
      })
      .recordedValues([0.2]);
    metrics
      .haveHistogramNamed(EmmettMetrics.consumer.deliver.duration.name, {
        attributes: { [A.processor.id]: 'p2' },
      })
      .recordedValues([0.4]);
  });

  it('works with noop observability', async () => {
    const collector = consumerCollector(consumerObservability(undefined));
    await collector.traceDelivery({ processorId: 'p1', waitInSeconds: 0 }, () =>
      Promise.resolve(),
    );
  });
});

describe('consumerObservability', () => {
  it('uses consumer fields after store observability is merged', () => {
    const tracer = collectingTracer();
    const meter = collectingMeter();
    const contextGenerator = testObservabilityContextGenerator({
      traceIds: 'trace',
      spanIds: 'span',
    });
    const resolved = consumerObservability(
      { observability: { pollTracing: 'active' } },
      {
        tracer,
        meter,
        contextGenerator,
        propagation: 'propagate',
        attributeTarget: 'currentSpan',
      },
    );

    expect(resolved.tracer).toBe(tracer);
    expect(resolved.meter).toBe(meter);
    expect(resolved.contextGenerator).toBe(contextGenerator);
    expect(resolved.pollTracing).toBe('active');
    expect(resolved.attributeTarget).toBe('currentSpan');
    expect('propagation' in resolved).toBe(false);
  });

  it('returns noop tracer, meter, pollTracing=off, attributeTarget=both when no options', () => {
    const resolved = consumerObservability(undefined);
    expect(resolved.tracer).toBeDefined();
    expect(resolved.meter).toBeDefined();
    expect(resolved.pollTracing).toBe('off');
    expect(resolved.attributeTarget).toBe('both');
  });

  it('uses provided pollTracing', () => {
    const resolved = consumerObservability({
      observability: { pollTracing: 'active' },
    });
    expect(resolved.pollTracing).toBe('active');
  });

  it('uses provided pollTracing=verbose', () => {
    const resolved = consumerObservability({
      observability: { pollTracing: 'verbose' },
    });
    expect(resolved.pollTracing).toBe('verbose');
  });

  it('falls back to parent pollTracing', () => {
    const resolved = consumerObservability(undefined, {
      pollTracing: 'active',
    });
    expect(resolved.pollTracing).toBe('active');
  });

  it('uses provided attributeTarget', () => {
    const resolved = consumerObservability({
      observability: { attributeTarget: 'mainSpan' },
    });
    expect(resolved.attributeTarget).toBe('mainSpan');
  });

  it('falls back to parent attributeTarget', () => {
    const resolved = consumerObservability(undefined, {
      attributeTarget: 'currentSpan',
    });
    expect(resolved.attributeTarget).toBe('currentSpan');
  });
});
