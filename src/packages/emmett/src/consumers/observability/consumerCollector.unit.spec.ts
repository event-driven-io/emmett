import { EmmettTelemetryNaming } from '../../observability/attributes';
import {
  collectingMeter,
  collectingTracer,
  defaultObservabilityContextGenerator,
  LogEvent,
  MessagingAttributes,
  noopLogger,
  ObservabilitySpec,
  testObservabilityContextGenerator,
  type CollectedHistogram,
  type CollectedSpan,
  type CollectingTracer,
  type Logger,
} from '@event-driven-io/almanac';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EmmettAttributes,
  EmmettMetrics,
  MessagingSystemName,
  setDefaultObservability,
  setupEmmettObservability,
} from '../../observability';
import {
  assertDeepEqual,
  assertDefined,
  assertEqual,
} from '../../testing/assertions';
import { consumerCollector, consumerObservability } from './consumerCollector';

const A = EmmettAttributes;

afterEach(() => setDefaultObservability(undefined));
const M = MessagingAttributes;

const given = ObservabilitySpec.for({ naming: EmmettTelemetryNaming });

const spanLogger =
  (tracer: CollectingTracer): Logger =>
  (log) => {
    const span = tracer.spans.find(
      (s) =>
        s.ownContext.traceId === log.metadata.traceId &&
        s.ownContext.spanId === log.metadata.spanId,
    );
    span?.logs.push(log);
  };

describe('consumerCollector', () => {
  it('tracePoll does not create a span when pollTracing=off', async () => {
    await given((config) =>
      consumerCollector({ ...config, pollTracing: 'off' as const }),
    )
      .when((collector) =>
        collector.tracePoll(
          { batchSize: 5, processorCount: 1, empty: false },
          () => Promise.resolve(),
        ),
      )
      .then(({ spans }) => spans.haveNoSpans());
  });

  it('tracePoll propagates fn return value when pollTracing=off', async () => {
    const result = await consumerCollector({
      tracer: collectingTracer(),
      meter: collectingMeter(),
      logger: noopLogger,
      pollTracing: 'off',
      contextGenerator: defaultObservabilityContextGenerator,
      attributeTarget: 'both',
    }).tracePoll({ batchSize: 5, processorCount: 1, empty: false }, () =>
      Promise.resolve(42),
    );
    assertEqual(result, 42);
  });

  it('tracePoll does not create a span for empty polls when pollTracing=active', async () => {
    await given((config) =>
      consumerCollector({ ...config, pollTracing: 'active' as const }),
    )
      .when((collector) =>
        collector.tracePoll(
          { batchSize: 0, processorCount: 1, empty: true },
          () => Promise.resolve(),
        ),
      )
      .then(({ spans }) => spans.haveNoSpans());
  });

  it('tracePoll creates a span for non-empty polls when pollTracing=active', async () => {
    await given((config) =>
      consumerCollector({ ...config, pollTracing: 'active' as const }),
    )
      .when(async (collector) => {
        await collector.tracePoll(
          { batchSize: 3, processorCount: 1, empty: false },
          (scope) => {
            scope.log(LogEvent.info('using global observability'));
            return Promise.resolve();
          },
        );
      })
      .then(({ spans, metrics }) => {
        spans
          .hasSingleSpanNamed('emmett.consumer.poll')
          .hasAttributes({
            [A.scope.type]: 'consumer',
            [A.scope.main]: true,
            [A.consumer.batchSize]: 3,
            [A.consumer.processorCount]: 1,
            [M.system]: MessagingSystemName,
            [M.operation.type]: 'receive',
          })
          .logged('info', 'using global observability');
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.pollDuration)
          .recordedTimes(1)
          .hasUnit('s');
      });
  });

  it('tracePoll creates consumer.poll span with emmett.scope.type=consumer and emmett.scope.main=true', async () => {
    await given((config) =>
      consumerCollector({
        ...config,
        pollTracing: 'active' as const,
      }),
    )
      .when((collector) =>
        collector.tracePoll(
          { batchSize: 3, processorCount: 1, empty: false },
          () => Promise.resolve(),
        ),
      )
      .then(({ spans }) =>
        spans.hasSingleSpanNamed('emmett.consumer.poll').hasAttributes({
          [A.scope.type]: 'consumer',
          [A.scope.main]: true,
          [A.consumer.batchSize]: 3,
          [A.consumer.processorCount]: 1,
          [M.system]: MessagingSystemName,
          [M.operation.type]: 'receive',
        }),
      );
  });

  it('tracePoll creates consumer.poll span with emmett.scope.type=consumer and emmett.scope.main=true', async () => {
    await given((config) =>
      consumerCollector({
        ...config,
        pollTracing: 'verbose' as const,
      }),
    )
      .when((collector) =>
        collector.tracePoll(
          { batchSize: 5, processorCount: 2, empty: false },
          () => Promise.resolve(),
        ),
      )
      .then(({ spans }) =>
        spans.hasSingleSpanNamed('emmett.consumer.poll').hasAttributes({
          [A.scope.type]: 'consumer',
          [A.scope.main]: true,
        }),
      );
  });

  it('tracePoll sets emmett.consumer.batch_size, emmett.consumer.processor_count', async () => {
    await given((config) =>
      consumerCollector({
        ...config,
        pollTracing: 'verbose' as const,
      }),
    )
      .when((collector) =>
        collector.tracePoll(
          { batchSize: 25, processorCount: 4, empty: false },
          () => Promise.resolve(),
        ),
      )
      .then(({ spans }) =>
        spans.hasSingleSpanNamed('emmett.consumer.poll').hasAttributes({
          [A.consumer.batchSize]: 25,
          [A.consumer.processorCount]: 4,
        }),
      );
  });

  it('tracePoll sets messaging.system=emmett and messaging.operation.type=receive', async () => {
    await given((config) =>
      consumerCollector({
        ...config,
        pollTracing: 'verbose' as const,
      }),
    )
      .when((collector) =>
        collector.tracePoll(
          { batchSize: 1, processorCount: 1, empty: false },
          () => Promise.resolve(),
        ),
      )
      .then(({ spans }) =>
        spans.hasSingleSpanNamed('emmett.consumer.poll').hasAttributes({
          [M.system]: MessagingSystemName,
          [M.operation.type]: 'receive',
        }),
      );
  });

  it('tracePoll marks empty polls', async () => {
    await given((config) =>
      consumerCollector({
        ...config,
        pollTracing: 'verbose' as const,
      }),
    )
      .when((collector) =>
        collector.tracePoll(
          { batchSize: 0, processorCount: 1, empty: true },
          () => Promise.resolve(),
        ),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.consumer.poll')
          .hasAttribute(A.consumer.poll.empty, true),
      );
  });

  it('tracePoll sets how long the poll waited for messages in seconds', async () => {
    await given((config) =>
      consumerCollector({
        ...config,
        pollTracing: 'verbose' as const,
      }),
    )
      .when((collector) =>
        collector.tracePoll(
          { batchSize: 0, processorCount: 1, empty: true, waitInSeconds: 0.5 },
          () => Promise.resolve(),
        ),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.consumer.poll')
          .hasAttribute(A.consumer.poll.waitDuration, 0.5),
      );
  });

  it('traceDelivery creates child scope per processor with emmett.consumer.delivery.processor_id', async () => {
    await given((config) =>
      consumerCollector({
        ...config,
        pollTracing: 'verbose' as const,
      }),
    )
      .when((collector) =>
        collector.tracePoll(
          { batchSize: 3, processorCount: 1, empty: false },
          (scope) =>
            collector.traceDelivery(scope, 'ShoppingCartProjection', () =>
              Promise.resolve(),
            ),
        ),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.consumer.deliver ShoppingCartProjection')
          .hasAttribute(
            A.consumer.delivery.processorId,
            'ShoppingCartProjection',
          ),
      );
  });

  it('a failed delivery fails the consumer.deliver span and logs nothing', async () => {
    const tracer = collectingTracer();
    const meter = collectingMeter();
    const collector = consumerCollector({
      tracer,
      meter,
      logger: spanLogger(tracer),
      pollTracing: 'verbose',
      contextGenerator: defaultObservabilityContextGenerator,
      attributeTarget: 'both',
    });

    const err = new Error('delivery failed');
    await collector.tracePoll(
      { batchSize: 1, processorCount: 1, empty: false },
      async (scope) => {
        try {
          await collector.traceDelivery(scope, 'p1', () => Promise.reject(err));
        } catch {
          // expected
        }
      },
    );

    const deliverySpan: CollectedSpan | undefined = tracer.spans.find(
      (s) => s.name === 'emmett.consumer.deliver p1',
    );
    assertDefined(deliverySpan);
    assertEqual(deliverySpan.error, err);
    assertEqual(deliverySpan.logs.length, 0);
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

    await collector.tracePoll(
      { batchSize: 1, processorCount: 1, empty: false },
      () => {
        now += 123;
        return Promise.resolve();
      },
    );

    const h: CollectedHistogram | undefined = meter.histograms.find(
      (h) => h.name === EmmettMetrics.consumer.pollDuration,
    );
    assertDefined(h);
    assertEqual(h.value, 0.123);
    assertEqual(h.unit, 's');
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
    await collector.tracePoll(
      { batchSize: 1, processorCount: 2, empty: false },
      async (scope) => {
        await collector.traceDelivery(scope, 'p1', () => {
          now += 200;
          return Promise.resolve();
        });
        await collector.traceDelivery(scope, 'p2', () => {
          now += 400;
          return Promise.resolve();
        });
      },
    );

    // Then
    assertDeepEqual(
      meter.histograms
        .filter((h) => h.name === EmmettMetrics.consumer.deliveryDuration)
        .map(({ value, unit, attributes }) => ({ value, unit, attributes })),
      [
        {
          value: 0.2,
          unit: 's',
          attributes: { [A.consumer.delivery.processorId]: 'p1' },
        },
        {
          value: 0.4,
          unit: 's',
          attributes: { [A.consumer.delivery.processorId]: 'p2' },
        },
      ],
    );
  });

  it('works with noop observability', async () => {
    const o11y = consumerObservability(undefined);
    const collector = consumerCollector(o11y);
    await collector.tracePoll(
      { batchSize: 0, processorCount: 0, empty: true },
      () => Promise.resolve(),
    );
  });
});

describe('consumerObservability', () => {
  it('uses default observability when polling', async () => {
    await given((observability) => {
      setupEmmettObservability({ ...observability, pollTracing: 'active' });
      return consumerCollector(consumerObservability(undefined));
    })
      .when((collector) =>
        collector.tracePoll(
          { batchSize: 3, processorCount: 1, empty: false },
          () => Promise.resolve(),
        ),
      )
      .then(({ spans }) =>
        spans.hasSingleSpanNamed('emmett.consumer.poll').hasAttributes({
          [A.scope.type]: 'consumer',
          [A.scope.main]: true,
          [A.consumer.batchSize]: 3,
          [A.consumer.processorCount]: 1,
          [M.system]: MessagingSystemName,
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
