import { EmmettTelemetryNaming } from '../../observability/attributes';
import {
  assertThatMetrics,
  collectingMeter,
  collectingTracer,
  defaultObservabilityContextGenerator,
  MessagingAttributes,
  noopLogger,
  ObservabilitySpec,
  testObservabilityContextGenerator,
} from '@event-driven-io/almanac';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EmmettAttributes,
  EmmettMetrics,
  MessagingSystemName,
  setDefaultObservability,
  setupEmmettObservability,
} from '../../observability';
import { EmmettError } from '../../errors';
import { assertDeepEqual } from '../../testing/assertions';
import { consumerCollector, consumerObservability } from './consumerCollector';

const A = EmmettAttributes;

afterEach(() => setDefaultObservability(undefined));
const M = MessagingAttributes;

const given = ObservabilitySpec.for({
  naming: {
    ...EmmettTelemetryNaming,
    externalNames: ['test.using_global_observability'],
  },
});

const fetched = (count: number) => () =>
  Promise.resolve({ messages: Array.from({ length: count }, (_, i) => i) });
const processors = (count: number) => ({
  consumerId: 'c-1',
  processorCount: () => count,
});

describe('consumerCollector', () => {
  it('tracePoll does not create a span when pollTracing=off', async () => {
    await given((config) =>
      consumerCollector({ ...config, pollTracing: 'off' as const }),
    )
      .when((collector) => collector.tracePoll(processors(1), fetched(5)))
      .then(({ spans }) => spans.haveNoSpans());
  });

  it('tracePoll returns what the fetch returned', async () => {
    const result = await consumerCollector({
      tracer: collectingTracer(),
      meter: collectingMeter(),
      logger: noopLogger,
      pollTracing: 'off',
      contextGenerator: defaultObservabilityContextGenerator,
      attributeTarget: 'both',
    }).tracePoll(processors(1), fetched(2));
    assertDeepEqual(result, { messages: [0, 1] });
  });

  it('tracePoll does not create a span for an empty fetch when pollTracing=active, and still records the poll duration', async () => {
    await given((config) =>
      consumerCollector({ ...config, pollTracing: 'active' as const }),
    )
      .when((collector) => collector.tracePoll(processors(1), fetched(0)))
      .then(({ spans, metrics }) => {
        spans.haveNoSpans();
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.poll.duration.name)
          .recordedTimes(1);
      });
  });

  it('tracePoll creates a span for a fetch with messages when pollTracing=active', async () => {
    await given((config) =>
      consumerCollector({ ...config, pollTracing: 'active' as const }),
    )
      .when((collector) => collector.tracePoll(processors(1), fetched(3)))
      .then(({ spans, metrics }) => {
        spans.hasSingleSpanNamed('emmett.consumer.poll').hasAttributes({
          [A.scope.main]: true,
          [A.consumer.poll.message.count]: 3,
          [A.consumer.processor.count]: 1,
          [M.system.name]: MessagingSystemName,
          [M.operation.type]: 'receive',
        });
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.poll.duration.name)
          .recordedTimes(1)
          .hasUnit('s');
      });
  });

  it('tracePoll records a failed poll span with error.type when the fetch fails with pollTracing=active', async () => {
    await given((config) =>
      consumerCollector({ ...config, pollTracing: 'active' as const }),
    )
      .when((collector) =>
        collector.tracePoll(processors(1), () =>
          Promise.reject(new EmmettError('boom')),
        ),
      )
      .thenThrows(({ spans, metrics }) => {
        spans
          .hasSingleSpanNamed('emmett.consumer.poll')
          .hasStatus('error')
          .hasAttributes({
            'error.type': 'EmmettError',
            [A.consumer.id]: 'c-1',
            [M.system.name]: MessagingSystemName,
            [M.operation.name]: 'poll',
            [M.operation.type]: 'receive',
            [M.client.id]: 'c-1',
          });
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.poll.duration.name)
          .hasAttribute('error.type', 'EmmettError');
      });
  });

  it('tracePoll records the message and processor counts with pollTracing=verbose', async () => {
    await given((config) =>
      consumerCollector({ ...config, pollTracing: 'verbose' as const }),
    )
      .when((collector) => collector.tracePoll(processors(2), fetched(5)))
      .then(({ spans }) =>
        spans.hasSingleSpanNamed('emmett.consumer.poll').hasAttributes({
          [A.scope.main]: true,
          [A.consumer.poll.message.count]: 5,
          [A.consumer.processor.count]: 2,
          [A.consumer.poll.wait.duration]: undefined,
        }),
      );
  });

  it('tracePoll reads the processor count when the poll starts', async () => {
    let processorCount = 2;
    await given((config) =>
      consumerCollector({ ...config, pollTracing: 'verbose' as const }),
    )
      .when((collector) =>
        collector.tracePoll(
          { consumerId: 'c-1', processorCount: () => processorCount },
          () => {
            processorCount = 1;
            return fetched(1)();
          },
        ),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.consumer.poll')
          .hasAttribute(A.consumer.processor.count, 2),
      );
  });

  it('tracePoll marks empty polls', async () => {
    await given((config) =>
      consumerCollector({ ...config, pollTracing: 'verbose' as const }),
    )
      .when((collector) => collector.tracePoll(processors(1), fetched(0)))
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.consumer.poll')
          .hasAttribute(A.consumer.poll.empty, true),
      );
  });

  it('a failed fetch ends the poll span with status error, and its duration with error.type', async () => {
    await given((config) =>
      consumerCollector({ ...config, pollTracing: 'verbose' as const }),
    )
      .when((collector) =>
        collector.tracePoll(processors(1), () =>
          Promise.reject(new EmmettError('boom')),
        ),
      )
      .thenThrows(({ spans, metrics }) => {
        spans
          .hasSingleSpanNamed('emmett.consumer.poll')
          .hasStatus('error')
          .hasAttributes({
            'error.type': 'EmmettError',
            [A.consumer.id]: 'c-1',
            [M.system.name]: MessagingSystemName,
            [M.operation.name]: 'poll',
            [M.operation.type]: 'receive',
            [M.client.id]: 'c-1',
          });
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.poll.duration.name)
          .hasAttribute('error.type', 'EmmettError');
      });
  });

  it('a successful poll records no error.type and no status on its duration', async () => {
    await given((config) =>
      consumerCollector({ ...config, pollTracing: 'verbose' as const }),
    )
      .when((collector) => collector.tracePoll(processors(1), fetched(1)))
      .then(({ metrics }) =>
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.poll.duration.name)
          .hasAttributes({
            'error.type': undefined,
            'emmett.consumer.poll.status': undefined,
          }),
      );
  });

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

  it('tracePoll records the poll duration in seconds regardless of pollTracing', async () => {
    let now = 0;
    const meter = collectingMeter({ clock: { now: () => now } });
    const collector = consumerCollector({
      tracer: collectingTracer(),
      meter,
      logger: noopLogger,
      pollTracing: 'off',
      contextGenerator: defaultObservabilityContextGenerator,
      attributeTarget: 'both',
    });

    await collector.tracePoll(processors(1), () => {
      now += 123;
      return fetched(1)();
    });

    assertThatMetrics(meter)
      .haveHistogramNamed(EmmettMetrics.consumer.poll.duration.name)
      .recordedTimes(1)
      .hasValue(0.123)
      .hasUnit('s');
  });

  it('records the delivery duration in seconds for each processor it delivers to', async () => {
    // Given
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

    // When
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

    // Then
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
    const o11y = consumerObservability(undefined);
    const collector = consumerCollector(o11y);
    await collector.tracePoll(processors(0), fetched(0));
  });
});

describe('consumerObservability', () => {
  it('uses default observability when polling', async () => {
    await given((observability) => {
      setupEmmettObservability({ ...observability, pollTracing: 'active' });
      return consumerCollector(consumerObservability(undefined));
    })
      .when((collector) => collector.tracePoll(processors(1), fetched(3)))
      .then(({ spans }) =>
        spans.hasSingleSpanNamed('emmett.consumer.poll').hasAttributes({
          [A.scope.main]: true,
          [A.consumer.poll.message.count]: 3,
          [A.consumer.processor.count]: 1,
          [M.system.name]: MessagingSystemName,
          [M.operation.type]: 'receive',
        }),
      );
  });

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
