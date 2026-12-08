import { EmmettTelemetryNaming } from '../../observability/attributes';
import {
  assertThatMetrics,
  collectingMeter,
  collectingTracer,
  defaultObservabilityContextGenerator,
  LogEvent,
  noopLogger,
  ObservabilityScope,
  ObservabilitySpec,
  testObservabilityContextGenerator,
  spanDefinition,
} from '@event-driven-io/almanac';
import { afterEach, describe, expect, it } from 'vitest';
import { setDefaultObservability } from '../../observability';
import {
  EmmettAttributes,
  EmmettMetrics,
  EmmettSpans,
  MessagingSystemName,
} from '../../observability/attributes';
import type { AnyRecordedMessageMetadata } from '../../typing';
import {
  processorCollector,
  processorObservability,
} from './processorCollector';

const A = EmmettAttributes;

afterEach(() => setDefaultObservability(undefined));
const M = {
  system: { name: 'messaging.system.name' },
  batchMessageCount: 'messaging.batch.message_count',
  operationType: 'messaging.operation.type',
  messageId: 'messaging.message.id',
};

const makeMessage = (type: string, meta: Record<string, unknown> = {}) => ({
  type,
  data: {},
  kind: 'Event' as const,
  schemaVersion: 1 as const,
  metadata: meta as unknown as AnyRecordedMessageMetadata,
});

const given = ObservabilitySpec.for({
  naming: {
    ...EmmettTelemetryNaming,
    externalNames: ['test.using_global_observability'],
  },
});

describe('processorCollector', () => {
  it('creates processor.handle span with emmett.scope.type=processor and emmett.scope.main=true', async () => {
    await given((config) => processorCollector(config))
      .when((collector) =>
        collector.startScope(
          { processorId: 'p1', type: 'reactor', checkpoint: null },
          [],
          () => Promise.resolve(),
        ),
      )
      .then(({ spans }) =>
        spans.hasSingleSpanNamed('emmett.processor.handle p1').hasAttributes({
          [A.scope.type]: 'processor',
          [A.scope.main]: true,
        }),
      );
  });

  it('sets emmett.processor.id, emmett.processor.type, emmett.processor.batch.size', async () => {
    const messages = [makeMessage('OrderPlaced'), makeMessage('ItemAdded')];
    await given((config) => processorCollector(config))
      .when((collector) =>
        collector.startScope(
          { processorId: 'my-processor', type: 'projector', checkpoint: null },
          messages,
          () => Promise.resolve(),
        ),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.processor.handle my-processor')
          .hasAttributes({
            [A.processor.id]: 'my-processor',
            [A.processor.type]: 'projector',
            [A.processor.batch.size]: 2,
          }),
      );
  });

  it('sets messaging.system.name and messaging.batch.message_count', async () => {
    const messages = [makeMessage('OrderPlaced')];
    await given((config) => processorCollector(config))
      .when((collector) =>
        collector.startScope(
          { processorId: 'p1', type: 'reactor', checkpoint: null },
          messages,
          () => Promise.resolve(),
        ),
      )
      .then(({ spans }) =>
        spans.hasSingleSpanNamed('emmett.processor.handle p1').hasAttributes({
          [M.system.name]: MessagingSystemName,
          [M.batchMessageCount]: 1,
        }),
      );
  });

  it('sets emmett.processor.event_types, deduplicating repeated types', async () => {
    const messages = [
      makeMessage('OrderPlaced'),
      makeMessage('OrderPlaced'),
      makeMessage('ItemAdded'),
    ];
    await given((config) => processorCollector(config))
      .when((collector) =>
        collector.startScope(
          { processorId: 'p1', type: 'reactor', checkpoint: null },
          messages,
          () => Promise.resolve(),
        ),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.processor.handle p1')
          .hasAttribute(A.processor.eventTypes, ['OrderPlaced', 'ItemAdded']),
      );
  });

  it('root span carries source links from message trace context', async () => {
    const messages = [
      makeMessage('OrderPlaced', { traceId: 'trace-A', spanId: 'span-x' }),
      makeMessage('ItemAdded', { traceId: 'trace-B', spanId: 'span-y' }),
    ];
    await given((config) => processorCollector(config), {
      propagation: 'links',
    })
      .when((collector) =>
        collector.startScope(
          { processorId: 'p1', type: 'reactor', checkpoint: null },
          messages,
          () => Promise.resolve(),
        ),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.processor.handle p1')
          .hasCreationLinks([
            { traceId: 'trace-A', spanId: 'span-x' },
            { traceId: 'trace-B', spanId: 'span-y' },
          ]),
      );
  });

  it('deduplicates source links when messages share the same trace context', async () => {
    const messages = [
      makeMessage('OrderPlaced', { traceId: 'trace-1', spanId: 'span-1' }),
      makeMessage('ItemAdded', { traceId: 'trace-1', spanId: 'span-1' }),
      makeMessage('OrderShipped', { traceId: 'trace-2', spanId: 'span-2' }),
    ];
    await given((config) => processorCollector(config), {
      propagation: 'links',
    })
      .when((collector) =>
        collector.startScope(
          { processorId: 'p1', type: 'reactor', checkpoint: null },
          messages,
          () => Promise.resolve(),
        ),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.processor.handle p1')
          .hasCreationLinks([
            { traceId: 'trace-1', spanId: 'span-1' },
            { traceId: 'trace-2', spanId: 'span-2' },
          ]),
      );
  });

  it('creates child scopes per message with messaging.operation.type=process', async () => {
    const messages = [makeMessage('OrderPlaced'), makeMessage('ItemAdded')];
    await given((config) => processorCollector(config))
      .when((collector) =>
        collector.startScope(
          { processorId: 'p1', type: 'reactor', checkpoint: null },
          messages,
          async (scope) => {
            for (const msg of messages) {
              await scope.scope(
                spanDefinition('emmett.processor.message.handle', {
                  requiresTarget: true,
                }),
                () => Promise.resolve(),
                {
                  target: msg.type,
                  attributes: { [M.operationType]: 'process' },
                },
              );
            }
          },
        ),
      )
      .then(({ spans }) =>
        spans
          .containSpanNamed('emmett.processor.message.handle OrderPlaced')
          .containSpanNamed('emmett.processor.message.handle ItemAdded'),
      );
  });

  it('per-message child scopes carry messaging.operation.type and messaging.message.id', async () => {
    const messages = [makeMessage('OrderPlaced', { messageId: 'msg-42' })];
    await given((config) => processorCollector(config))
      .when((collector) =>
        collector.startScope(
          { processorId: 'p1', type: 'reactor', checkpoint: null },
          messages,
          async (scope) => {
            for (const msg of messages) {
              const meta = msg.metadata as unknown as Record<string, unknown>;
              await scope.scope(
                spanDefinition('emmett.processor.message.handle', {
                  requiresTarget: true,
                }),
                () => Promise.resolve(),
                {
                  target: msg.type,
                  attributes: {
                    [M.operationType]: 'process',
                    [M.messageId]: meta.messageId as string,
                  },
                },
              );
            }
          },
        ),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.processor.message.handle OrderPlaced')
          .hasAttributes({
            [M.operationType]: 'process',
            [M.messageId]: 'msg-42',
          }),
      );
  });

  it('startMessageScope uses message trace context as parent', async () => {
    const message = makeMessage('OrderPlaced', {
      messageId: 'msg-42',
      traceId: 'trace-A',
      spanId: 'span-x',
    });

    await given((config) => processorCollector(config))
      .when((collector) =>
        collector.startScope(
          { processorId: 'p1', type: 'reactor', checkpoint: null },
          [message],
          (scope) =>
            collector.startMessageScope(
              {
                processorId: 'p1',
                type: 'reactor',
                checkpoint: null,
                archetypeType: 'reactor',
              },
              message,
              scope,
              () => Promise.resolve(),
            ),
        ),
      )
      .then(({ spans }) => {
        spans.hasSingleSpanNamed('emmett.processor.handle p1').hasAttributes({
          [A.scope.type]: 'processor',
          [A.scope.main]: true,
          [A.processor.id]: 'p1',
          [A.processor.type]: 'reactor',
          [A.processor.batch.size]: 1,
          [A.processor.eventTypes]: ['OrderPlaced'],
          [M.system.name]: MessagingSystemName,
          [M.batchMessageCount]: 1,
        });

        spans
          .hasSingleSpanNamed('emmett.processor.message.handle OrderPlaced')
          .hasParent({ traceId: 'trace-A', spanId: 'span-x' })
          .hasAttributes({
            [A.scope.type]: 'reactor',
            [A.processor.id]: 'p1',
            [A.processor.type]: 'reactor',
            [M.operationType]: 'process',
            [M.messageId]: 'msg-42',
          });
      });
  });

  it("startMessageScope uses message trace context as parent when propagation is 'propagate'", async () => {
    const message = makeMessage('OrderPlaced', {
      traceId: 'trace-A',
      spanId: 'span-x',
    });

    await given((config) => processorCollector(config), {
      propagation: 'propagate',
    })
      .when((collector) =>
        collector.startScope(
          { processorId: 'p1', type: 'reactor', checkpoint: null },
          [message],
          (scope) =>
            collector.startMessageScope(
              {
                processorId: 'p1',
                type: 'reactor',
                checkpoint: null,
                archetypeType: 'reactor',
              },
              message,
              scope,
              () => Promise.resolve(),
            ),
        ),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.processor.message.handle OrderPlaced')
          .hasPropagation('propagate')
          .hasParent({ traceId: 'trace-A', spanId: 'span-x' })
          .hasAttributes({
            [A.scope.type]: 'reactor',
            [A.processor.id]: 'p1',
            [A.processor.type]: 'reactor',
            [M.operationType]: 'process',
          }),
      );
  });

  it('records the processing duration in seconds with processor attributes', async () => {
    let now = 0;
    const tracer = collectingTracer();
    const meter = collectingMeter({ clock: { now: () => now } });
    const obs = {
      tracer,
      meter,
      logger: noopLogger,
      propagation: 'links' as const,
      contextGenerator: defaultObservabilityContextGenerator,
      attributeTarget: 'both' as const,
      includeMessagePayloads: false,
    };
    const collector = processorCollector(obs);
    await collector.startScope(
      { processorId: 'p1', type: 'reactor', checkpoint: null },
      [],
      () => {
        now += 1500;
        return Promise.resolve();
      },
    );
    assertThatMetrics(meter)
      .haveHistogramNamed(EmmettMetrics.processor.processingDuration.name)
      .recordedTimes(1)
      .hasValue(1.5)
      .hasUnit('s')
      .hasAttributes({ [A.processor.id]: 'p1', [A.processor.type]: 'reactor' });
  });

  it('records the emmett.processor.lag gauge in events via recordLag', () => {
    const meter = collectingMeter();
    const obs = {
      tracer: collectingTracer(),
      meter,
      logger: noopLogger,
      propagation: 'links' as const,
      contextGenerator: defaultObservabilityContextGenerator,
      attributeTarget: 'both' as const,
      includeMessagePayloads: false,
    };
    const collector = processorCollector(obs);
    collector.recordLag('p1', 42);
    assertThatMetrics(meter)
      .haveGaugeNamed(EmmettMetrics.processor.lag.name)
      .recordedTimes(1)
      .hasValue(42)
      .hasUnit('{event}')
      .hasAttribute(A.processor.id, 'p1');
  });

  it("writes Emmett id names on a lifecycle span under a caller's scope with the default prefix", async () => {
    await ObservabilitySpec.for()((config) => processorCollector(config))
      .when((collector, config) =>
        ObservabilityScope(config).startScope(
          spanDefinition('test.request'),
          (request) =>
            collector.lifecycleScope(
              EmmettSpans.processor.close,
              { processorId: 'p1', instanceId: 'i1', type: 'reactor' },
              () => Promise.resolve(),
              request,
            ),
          { context: { correlationId: 'corr-1' } },
        ),
      )
      .then(({ spans }) => {
        spans.hasSingleSpanNamed('emmett.processor.close').hasAttributes({
          [A.message.correlationId]: 'corr-1',
          'almanac.message.correlation_id': undefined,
        });
      });
  });

  it('works with noop observability', async () => {
    const o11y = processorObservability(undefined);
    const collector = processorCollector(o11y);
    await collector.startScope(
      { processorId: 'p1', type: 'reactor', checkpoint: null },
      [],
      () => Promise.resolve(),
    );
  });
});

describe('processorObservability', () => {
  it('uses default observability when handling a batch', async () => {
    await given((observability) => {
      setDefaultObservability(observability);
      return processorCollector(processorObservability(undefined));
    })
      .when((collector) =>
        collector.startScope(
          { processorId: 'p1', type: 'reactor', checkpoint: null },
          [],
          (scope) => {
            scope.log(
              LogEvent.info('test.using_global_observability', {
                body: 'using global observability',
              }),
            );
            return Promise.resolve();
          },
        ),
      )
      .then(({ spans, metrics }) => {
        spans
          .hasSingleSpanNamed('emmett.processor.handle p1')
          .logged('info', 'test.using_global_observability');
        metrics
          .haveHistogramNamed(EmmettMetrics.processor.processingDuration.name)
          .hasValueAtLeast(0);
      });
  });

  it('applies default, parent and processor observability in order', () => {
    const defaultTracer = collectingTracer();
    const parentTracer = collectingTracer();
    const meter = collectingMeter();
    const defaultLogger = () => {};
    const processorLogger = () => {};
    setDefaultObservability({
      tracer: defaultTracer,
      meter,
      logger: defaultLogger,
      propagation: 'links',
      includeMessagePayloads: false,
    });

    const configured = processorObservability(
      {
        observability: {
          logger: processorLogger,
          includeMessagePayloads: true,
        },
      },
      { tracer: parentTracer, propagation: 'propagate' },
    );

    expect(configured).toEqual({
      tracer: parentTracer,
      meter,
      logger: processorLogger,
      propagation: 'propagate',
      contextGenerator: defaultObservabilityContextGenerator,
      attributeTarget: 'both',
      includeMessagePayloads: true,
    });
  });

  it('returns noop tracer, meter, propagation=links, attributeTarget=both when no options', () => {
    const resolved = processorObservability(undefined);
    expect(resolved.tracer).toBeDefined();
    expect(resolved.meter).toBeDefined();
    expect(resolved.propagation).toBe('links');
    expect(resolved.attributeTarget).toBe('both');
  });

  it('uses provided propagation', () => {
    const resolved = processorObservability({
      observability: { propagation: 'propagate' },
    });
    expect(resolved.propagation).toBe('propagate');
  });

  it('uses provided attributeTarget', () => {
    const resolved = processorObservability({
      observability: { attributeTarget: 'currentSpan' },
    });
    expect(resolved.attributeTarget).toBe('currentSpan');
  });

  it('falls back to parent', () => {
    const resolved = processorObservability(undefined, {
      propagation: 'propagate',
    });
    expect(resolved.propagation).toBe('propagate');
  });

  it('child overrides parent', () => {
    const resolved = processorObservability(
      { observability: { propagation: 'propagate' } },
      { propagation: 'links' },
    );
    expect(resolved.propagation).toBe('propagate');
  });

  it('uses processor fields after store or consumer observability is merged', () => {
    const tracer = collectingTracer();
    const meter = collectingMeter();
    const contextGenerator = testObservabilityContextGenerator({
      traceIds: 'trace',
      spanIds: 'span',
    });
    const resolved = processorObservability(
      { observability: { propagation: 'propagate' } },
      {
        tracer,
        meter,
        contextGenerator,
        pollTracing: 'verbose',
        attributeTarget: 'currentSpan',
      },
    );

    expect(resolved.tracer).toBe(tracer);
    expect(resolved.meter).toBe(meter);
    expect(resolved.contextGenerator).toBe(contextGenerator);
    expect(resolved.propagation).toBe('propagate');
    expect(resolved.attributeTarget).toBe('currentSpan');
    expect('pollTracing' in resolved).toBe(false);
  });

  it('defaults includeMessagePayloads to false', () => {
    const resolved = processorObservability(undefined);
    expect(resolved.includeMessagePayloads).toBe(false);
  });

  it('uses provided includeMessagePayloads', () => {
    const resolved = processorObservability({
      observability: { includeMessagePayloads: true },
    });
    expect(resolved.includeMessagePayloads).toBe(true);
  });
});
