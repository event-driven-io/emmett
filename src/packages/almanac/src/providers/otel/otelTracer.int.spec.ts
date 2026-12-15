import { spanDefinition } from '../../scopes/spanDefinition';
import { SpanKind, SpanStatusCode, logs, trace } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { SeverityNumber } from '@opentelemetry/api';
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from '@opentelemetry/sdk-logs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LogEvent, logger } from '../../loggers/logger';
import { ObservabilityScope } from '../../scopes/scope';
import { collectingTracer } from '../../testing/collectingTracer';
import type { Tracer } from '../../tracers';
import { otelLogger } from './otelLogger';
import {
  inMemoryOtelTracing,
  otelAssertions,
  type InMemoryOtelTracing,
} from './otelTesting';
import { otelTracer } from './otelTracer';

const inMilliseconds = ([seconds, nanoseconds]: [number, number]) =>
  seconds * 1_000 + nanoseconds / 1_000_000;

describe('otelTracer integration', () => {
  let tracing: InMemoryOtelTracing;

  const logExporter = new InMemoryLogRecordExporter();
  const loggerProvider = new LoggerProvider({
    processors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
  });

  beforeAll(() => {
    tracing = inMemoryOtelTracing();
    logs.setGlobalLoggerProvider(loggerProvider);
  });

  beforeEach(() => {
    tracing.reset();
    logExporter.reset();
  });

  afterAll(() => tracing.shutdown());

  it('exports command.handle span with all success attributes', async () => {
    const tracer = otelTracer('almanac-integration', { logger: otelLogger() });
    const scope = ObservabilityScope({ tracer, attributePrefix: 'emmett' });

    const result = await scope.startScope(
      spanDefinition('command.handle'),
      (s) => {
        s.setAttributes({
          'emmett.scope.type': 'command',
          'messaging.system.name': 'emmett',
          'messaging.destination.name': 'orders-stream',
          'emmett.stream.name': 'orders-stream',
        });
        s.log(
          LogEvent.info('command.validated', {
            attributes: { 'emmett.command.type': 'PlaceOrder' },
          }),
        );
        s.setAttributes({
          'emmett.command.status': 'success',
          'emmett.command.event.count': 1,
          'emmett.command.event.types': ['OrderPlaced'],
          'emmett.stream.version.before': 0,
          'emmett.stream.version.after': 1,
          error: false,
        });
        return Promise.resolve('ok');
      },
    );

    expect(result).toBe('ok');

    const spans = tracing.spans();
    expect(spans).toHaveLength(1);
    otelAssertions
      .spans(spans)
      .hasSingleSpanNamed('command.handle')
      .isMainScope('emmett')
      .hasAttributes({
        'emmett.scope.type': 'command',
        'messaging.system.name': 'emmett',
        'messaging.destination.name': 'orders-stream',
        'emmett.stream.name': 'orders-stream',
        'emmett.command.status': 'success',
        'emmett.command.event.count': 1,
        'emmett.stream.version.before': 0,
        'emmett.stream.version.after': 1,
        error: false,
      });
    expect(spans[0]!.attributes['emmett.command.event.types']).toEqual([
      'OrderPlaced',
    ]);
    expect(spans[0]!.spanContext().traceId).toMatch(/^[0-9a-f]{32}$/);

    otelAssertions
      .logs(logExporter.getFinishedLogRecords())
      .haveLogNamed('command.validated')
      .hasSeverity(SeverityNumber.INFO)
      .hasAttribute('emmett.command.type', 'PlaceOrder')
      .hasSpanContext(spans[0]!.spanContext());
  });

  it('exports command.handle span with all failure attributes', async () => {
    const tracer = otelTracer('almanac-integration', { logger: otelLogger() });
    const scope = ObservabilityScope({ tracer, attributePrefix: 'emmett' });
    const error = new Error('stream version conflict');

    await expect(
      scope.startScope(spanDefinition('command.handle'), (s) => {
        s.setAttributes({
          'emmett.scope.type': 'command',
          'messaging.system.name': 'emmett',
          'emmett.stream.name': 'orders-stream',
        });
        s.setAttributes({
          'emmett.command.status': 'failure',
          error: true,
          'exception.message': error.message,
          'exception.type': 'error',
        });
        s.log(
          LogEvent.error('test.command_failed', {
            body: 'Command failed',
            error,
          }),
        );
        return Promise.reject(error);
      }),
    ).rejects.toThrow('stream version conflict');

    const spans = tracing.spans();
    expect(spans).toHaveLength(1);
    otelAssertions
      .span(spans[0])
      .isMainScope('emmett')
      .hasAttributes({
        'emmett.scope.type': 'command',
        'messaging.system.name': 'emmett',
        'emmett.stream.name': 'orders-stream',
        'emmett.command.status': 'failure',
        error: true,
        'exception.message': 'stream version conflict',
        'exception.type': 'error',
        'error.type': 'Error',
      })
      .hasStatus(SpanStatusCode.ERROR, 'stream version conflict');

    expect(logExporter.getFinishedLogRecords()).toHaveLength(1);
    otelAssertions
      .logs(logExporter.getFinishedLogRecords())
      .haveLogWithBody('Command failed')
      .hasSeverity(SeverityNumber.ERROR)
      .hasAttribute('exception.message', 'stream version conflict')
      .hasSpanContext(spans[0]!.spanContext());
  });

  it('nested command.handle with eventStore child scopes inherits active context as parent', async () => {
    const tracer = otelTracer('almanac-integration');
    const scope = ObservabilityScope({ tracer, attributePrefix: 'emmett' });

    await scope.startScope(spanDefinition('command.handle'), async (s) => {
      s.setAttributes({
        'emmett.scope.type': 'command',
        'emmett.stream.name': 'orders-stream',
        'messaging.system.name': 'emmett',
      });

      await s.scope(spanDefinition('event_store.read_stream'), (child) => {
        child.setAttributes({
          'emmett.stream.operation': 'read',
          'emmett.stream.read.event.count': 2,
        });
        return Promise.resolve();
      });

      await s.scope(spanDefinition('event_store.append_to_stream'), (child) => {
        child.setAttributes({
          'emmett.stream.operation': 'append',
          'emmett.stream.append.batch_size': 1,
        });
        return Promise.resolve();
      });

      s.setAttributes({ 'emmett.command.status': 'success', error: false });
    });

    const spans = tracing.spans();
    expect(spans).toHaveLength(3);

    const root = spans.find((s) => s.name === 'command.handle')!;
    const read = spans.find((s) => s.name === 'event_store.read_stream')!;
    const append = spans.find(
      (s) => s.name === 'event_store.append_to_stream',
    )!;

    otelAssertions.span(root).isMainScope('emmett');
    otelAssertions.span(read).hasParent(root.spanContext());
    otelAssertions.span(append).hasParent(root.spanContext());
    // attributeTarget=both copies child attributes up to root; last write wins for emmett.stream.operation
    otelAssertions
      .span(root)
      .hasAttribute('emmett.stream.operation', 'append')
      .hasAttribute('emmett.command.status', 'success');
  });

  it('3-level nesting: processor.handle → processor.message → eventStore.readStream', async () => {
    const tracer = otelTracer('almanac-integration');
    const scope = ObservabilityScope({ tracer, attributePrefix: 'emmett' });

    await scope.startScope(
      spanDefinition('processor.handle'),
      async (batch) => {
        batch.setAttributes({
          'emmett.scope.type': 'processor',
          'emmett.processor.id': 'orders-processor',
          'emmett.processor.type': 'projector',
          'emmett.processor.batch.size': 1,
          'messaging.system.name': 'emmett',
        });

        await batch.scope(
          spanDefinition('processor.message.order_placed'),
          async (msg) => {
            msg.setAttributes({
              'emmett.scope.type': 'projector',
              'emmett.processor.id': 'orders-processor',
              'emmett.processor.type': 'projector',
              'messaging.operation.type': 'process',
              'messaging.message.id': 'msg-001',
            });

            await msg.scope(
              spanDefinition('event_store.read_stream'),
              (child) => {
                child.setAttributes({
                  'emmett.stream.operation': 'read',
                  'emmett.stream.name': 'orders-read-model',
                });
                return Promise.resolve();
              },
            );
          },
        );
      },
    );

    const spans = tracing.spans();
    expect(spans).toHaveLength(3);

    const root = spans.find((s) => s.name === 'processor.handle')!;
    const msg = spans.find((s) => s.name === 'processor.message.order_placed')!;
    const read = spans.find((s) => s.name === 'event_store.read_stream')!;

    otelAssertions.span(root).isMainScope('emmett');
    otelAssertions.span(msg).hasParent(root.spanContext());
    otelAssertions.span(read).hasParent(msg.spanContext());
  });

  it('exports eventStore.readStream span with all attributes', async () => {
    const tracer = otelTracer('almanac-integration');

    await tracer.startSpan('event_store.read_stream', (span) => {
      span.setAttributes({
        'emmett.stream.operation': 'read',
        'emmett.stream.name': 'orders-stream',
        'messaging.operation.type': 'receive',
        'messaging.destination.name': 'orders-stream',
        'messaging.system.name': 'emmett',
      });
      span.setAttributes({
        'emmett.stream.read.status': 'success',
        'emmett.stream.read.event.count': 3,
        'emmett.stream.read.event.types': [
          'OrderPlaced',
          'ItemAdded',
          'OrderConfirmed',
        ],
      });
      return Promise.resolve();
    });

    const spans = tracing.spans();
    expect(spans).toHaveLength(1);
    otelAssertions.span(spans[0]).hasAttributes({
      'emmett.stream.operation': 'read',
      'emmett.stream.name': 'orders-stream',
      'messaging.operation.type': 'receive',
      'messaging.destination.name': 'orders-stream',
      'messaging.system.name': 'emmett',
      'emmett.stream.read.status': 'success',
      'emmett.stream.read.event.count': 3,
    });
    expect(spans[0]!.attributes['emmett.stream.read.event.types']).toEqual([
      'OrderPlaced',
      'ItemAdded',
      'OrderConfirmed',
    ]);
  });

  it('exports eventStore.appendToStream span with all attributes', async () => {
    const tracer = otelTracer('almanac-integration');

    await tracer.startSpan('event_store.append_to_stream', (span) => {
      span.setAttributes({
        'emmett.stream.operation': 'append',
        'emmett.stream.name': 'orders-stream',
        'emmett.stream.append.batch_size': 1,
        'messaging.operation.type': 'send',
        'messaging.batch.message_count': 1,
        'messaging.destination.name': 'orders-stream',
        'messaging.system.name': 'emmett',
      });
      span.setAttributes({
        'emmett.stream.append.status': 'success',
        'emmett.stream.version.after': 5,
      });
      return Promise.resolve();
    });

    const spans = tracing.spans();
    expect(spans).toHaveLength(1);
    otelAssertions.span(spans[0]).hasAttributes({
      'emmett.stream.operation': 'append',
      'emmett.stream.name': 'orders-stream',
      'emmett.stream.append.batch_size': 1,
      'messaging.operation.type': 'send',
      'messaging.batch.message_count': 1,
      'messaging.destination.name': 'orders-stream',
      'messaging.system.name': 'emmett',
      'emmett.stream.append.status': 'success',
      'emmett.stream.version.after': 5,
    });
  });

  it('exports workflow.handle span with all attributes', async () => {
    const tracer = otelTracer('almanac-integration');
    const scope = ObservabilityScope({ tracer, attributePrefix: 'emmett' });

    await scope.startScope(spanDefinition('workflow.handle'), (s) => {
      s.setAttributes({
        'emmett.scope.type': 'workflow',
        'emmett.workflow.id': 'workflow-123',
        'emmett.workflow.type': 'OrderFulfillment',
        'emmett.workflow.input.type': 'OrderPlaced',
        'messaging.system.name': 'emmett',
      });
      s.setAttributes({
        'emmett.workflow.state_rebuild.event_count': 5,
        'emmett.workflow.output.types': [
          'ShipmentRequested',
          'InventoryReserved',
        ],
        'emmett.workflow.output.count': 2,
      });
      return Promise.resolve();
    });

    const spans = tracing.spans();
    expect(spans).toHaveLength(1);
    otelAssertions.span(spans[0]).isMainScope('emmett').hasAttributes({
      'emmett.scope.type': 'workflow',
      'emmett.workflow.id': 'workflow-123',
      'emmett.workflow.type': 'OrderFulfillment',
      'emmett.workflow.input.type': 'OrderPlaced',
      'messaging.system.name': 'emmett',
      'emmett.workflow.state_rebuild.event_count': 5,
      'emmett.workflow.output.count': 2,
    });
    expect(spans[0]!.attributes['emmett.workflow.output.types']).toEqual([
      'ShipmentRequested',
      'InventoryReserved',
    ]);
  });

  it('propagation=propagate creates a child span under the producer trace', async () => {
    const tracer = otelTracer('almanac-integration');
    const scope = ObservabilityScope({ tracer, attributePrefix: 'emmett' });

    const producerTraceId = 'a'.repeat(32);
    const producerSpanId = 'b'.repeat(16);

    await scope.startScope(
      spanDefinition('processor.message.order_placed'),
      (s) => {
        s.setAttributes({
          'emmett.scope.type': 'projector',
          'emmett.processor.id': 'orders-processor',
          'emmett.processor.type': 'projector',
          'messaging.operation.type': 'process',
        });
        return Promise.resolve();
      },
      {
        parent: { traceId: producerTraceId, spanId: producerSpanId },
        propagation: 'propagate',
      },
    );

    const spans = tracing.spans();
    expect(spans).toHaveLength(1);
    otelAssertions.span(spans[0]).hasParent({
      traceId: producerTraceId,
      spanId: producerSpanId,
    });
    expect(spans[0]!.spanContext().traceId).toBe(producerTraceId);
  });

  it('turns an explicit parent of a root scope into a link in links mode, in a new trace', async () => {
    const tracer = otelTracer('almanac-integration');
    const scope = ObservabilityScope({ tracer, attributePrefix: 'emmett' });

    const parent = { traceId: 'c'.repeat(32), spanId: 'd'.repeat(16) };

    await scope.startScope(
      spanDefinition('command.handle'),
      () => Promise.resolve(),
      { parent, propagation: 'links' },
    );

    const spans = tracing.spans();
    expect(spans).toHaveLength(1);
    otelAssertions.span(spans[0]).hasNoParent().hasLinks([parent]);
    expect(spans[0]!.spanContext().traceId).not.toBe(parent.traceId);
  });

  it('keeps a scope started inside another scope in its trace in links mode', async () => {
    const tracer = otelTracer('almanac-integration');
    const scope = ObservabilityScope({
      tracer,
      attributePrefix: 'emmett',
      propagation: 'links',
    });

    await scope.startScope(spanDefinition('command.handle'), (root) =>
      root.scope(spanDefinition('stream.read'), () => Promise.resolve()),
    );

    const spans = tracing.spans();
    const root = spans.find((s) => s.name === 'command.handle')!;
    const child = spans.find((s) => s.name === 'stream.read')!;
    otelAssertions.span(child).hasParent(root.spanContext()).hasLinks([]);
    expect(child.spanContext().traceId).toBe(root.spanContext().traceId);
  });

  it('explicit links array links the batch span to source message spans', async () => {
    const tracer = otelTracer('almanac-integration');

    const sourceLink1 = { traceId: 'e'.repeat(32), spanId: 'f'.repeat(16) };
    const sourceLink2 = { traceId: '1'.repeat(32), spanId: '2'.repeat(16) };

    await tracer.startSpan(
      'processor.handle',
      (s) => {
        s.setAttributes({
          'emmett.scope.type': 'processor',
          'emmett.processor.id': 'inventory-processor',
          'emmett.processor.type': 'projector',
          'emmett.processor.batch.size': 2,
          'messaging.system.name': 'emmett',
        });
        return Promise.resolve();
      },
      { links: [sourceLink1, sourceLink2] },
    );

    const spans = tracing.spans();
    expect(spans).toHaveLength(1);
    otelAssertions.span(spans[0]).hasLinks([sourceLink1, sourceLink2]);
  });

  it('turns only the links option into links in links mode, next to an explicit parent', async () => {
    const tracer = otelTracer('almanac-integration');

    const parent = { traceId: '3'.repeat(32), spanId: '4'.repeat(16) };
    const extraLink = { traceId: '5'.repeat(32), spanId: '6'.repeat(16) };

    await tracer.startSpan('processor.handle', () => Promise.resolve(), {
      parent,
      propagation: 'links',
      links: [extraLink],
    });

    const spans = tracing.spans();
    otelAssertions.span(spans[0]).hasParent(parent).hasLinks([extraLink]);
  });

  it('full processor batch scenario: all spans captured with correct parentage and attributes', async () => {
    const tracer = otelTracer('almanac-integration');
    const scope = ObservabilityScope({ tracer, attributePrefix: 'emmett' });

    const sourceSpan = { traceId: '7'.repeat(32), spanId: '8'.repeat(16) };

    await scope.startScope(
      spanDefinition('processor.handle'),
      async (batch) => {
        batch.setAttributes({
          'emmett.scope.type': 'processor',
          'emmett.processor.id': 'orders-processor',
          'emmett.processor.type': 'projector',
          'emmett.processor.batch.size': 1,
          'emmett.processor.event_types': ['OrderPlaced'],
          'messaging.system.name': 'emmett',
          'messaging.batch.message_count': 1,
          'emmett.processor.checkpoint.before': 10,
        });

        await batch.scope(
          spanDefinition('processor.message.order_placed'),
          async (msg) => {
            msg.setAttributes({
              'emmett.scope.type': 'projector',
              'emmett.processor.id': 'orders-processor',
              'emmett.processor.type': 'projector',
              'messaging.operation.type': 'process',
              'messaging.message.id': 'msg-001',
            });

            await msg.scope(
              spanDefinition('event_store.read_stream'),
              (child) => {
                child.setAttributes({
                  'emmett.stream.operation': 'read',
                  'emmett.stream.name': 'orders-read-model',
                  'emmett.stream.read.event.count': 3,
                });
                return Promise.resolve();
              },
            );
          },
        );

        batch.setAttributes({
          'emmett.processor.checkpoint.after': 42,
          'emmett.processor.status': 'success',
        });
      },
      { links: [sourceSpan] },
    );

    const spans = tracing.spans();
    expect(spans).toHaveLength(3);

    const root = spans.find((s) => s.name === 'processor.handle')!;
    const msg = spans.find((s) => s.name === 'processor.message.order_placed')!;
    const read = spans.find((s) => s.name === 'event_store.read_stream')!;

    otelAssertions
      .span(root)
      .isMainScope('emmett')
      .hasAttributes({
        // emmett.scope.type is overwritten to 'projector' by attributeTarget=both bubbling from the message child scope
        'emmett.scope.type': 'projector',
        'emmett.processor.id': 'orders-processor',
        'emmett.processor.type': 'projector',
        'emmett.processor.batch.size': 1,
        'messaging.system.name': 'emmett',
        'messaging.batch.message_count': 1,
        'emmett.processor.checkpoint.before': 10,
        'emmett.processor.checkpoint.after': 42,
        'emmett.processor.status': 'success',
      })
      .hasCreationLinks([sourceSpan]);
    expect(root.attributes['emmett.processor.event_types']).toEqual([
      'OrderPlaced',
    ]);

    otelAssertions.span(msg).hasParent(root.spanContext()).hasAttributes({
      'emmett.scope.type': 'projector',
      'emmett.processor.id': 'orders-processor',
      'emmett.processor.type': 'projector',
      'messaging.operation.type': 'process',
      'messaging.message.id': 'msg-001',
    });

    otelAssertions.span(read).hasParent(msg.spanContext()).hasAttributes({
      'emmett.stream.operation': 'read',
      'emmett.stream.name': 'orders-read-model',
      'emmett.stream.read.event.count': 3,
    });
  });

  it('writes a log outside a span to the provided logger, without span ids', () => {
    const logged: LogEvent[] = [];
    const tracer = otelTracer('almanac-integration', {
      logger: (e) => void logged.push(e),
    });
    const event = LogEvent.info('test.logged', { body: 'hello' });

    tracer.log(event);

    expect(logged).toEqual([event]);
  });

  it('delegates to a provided logger instead of the OTel Logs API', async () => {
    const logged: LogEvent[] = [];
    const captureLogger = logger({
      minLevel: 'trace',
      log: (e) => void logged.push(e),
    });

    const tracer = otelTracer('almanac-integration', {
      logger: captureLogger,
    });

    await tracer.startSpan('my-span', (span) => {
      span.log(
        LogEvent.info('user.registered', {
          body: 'user.registered',
          attributes: { userId: 'u1' },
        }),
      );
      span.log(LogEvent.warn('test.degraded', { body: 'degraded' }));
      span.log(LogEvent.error('test.failed', { error: new Error('boom') }));
      return Promise.resolve();
    });

    const spans = tracing.spans();
    expect(spans).toHaveLength(1);
    expect(logExporter.getFinishedLogRecords()).toHaveLength(0);

    expect(logged).toMatchObject([
      {
        metadata: { level: 'info' },
        data: { attributes: { userId: 'u1' }, body: 'user.registered' },
      },
      { metadata: { level: 'warn' }, data: { body: 'degraded' } },
      {
        metadata: { level: 'error' },
        data: { error: expect.any(Error) as unknown },
      },
    ]);
  });

  it('logs events via the OTel Logs API when the OTel logger is provided', async () => {
    const tracer = otelTracer('almanac-integration', { logger: otelLogger() });

    await tracer.startSpan('my-span', (span) => {
      span.log(
        LogEvent.info('user.registered', {
          body: 'user.registered',
          attributes: { userId: 'u1' },
        }),
      );
      return Promise.resolve();
    });

    const spans = tracing.spans();
    expect(spans).toHaveLength(1);

    otelAssertions
      .logs(logExporter.getFinishedLogRecords())
      .haveLogWithBody('user.registered')
      .hasSeverity(SeverityNumber.INFO)
      .hasAttribute('userId', 'u1')
      .hasSpanContext(spans[0]!.spanContext());
  });

  it.each([
    ['consumer', SpanKind.CONSUMER],
    ['client', SpanKind.CLIENT],
    ['producer', SpanKind.PRODUCER],
  ] as const)(
    'exports a span definition with the kind %s as that kind',
    async (kind, expectedKind) => {
      const scope = ObservabilityScope({ tracer: otelTracer() });

      await scope.startScope(
        spanDefinition('emmett.processor.handle', { kind }),
        () => Promise.resolve(),
      );

      otelAssertions
        .spans(tracing.spans())
        .hasSingleSpanNamed('emmett.processor.handle')
        .hasKind(expectedKind);
    },
  );

  it('exports a span definition without a kind as INTERNAL', async () => {
    const scope = ObservabilityScope({ tracer: otelTracer() });

    await scope.startScope(spanDefinition('emmett.stream.append'), () =>
      Promise.resolve(),
    );

    otelAssertions
      .spans(tracing.spans())
      .hasSingleSpanNamed('emmett.stream.append')
      .hasKind(SpanKind.INTERNAL);
  });

  it("stamps the span start and end with the tracer's clock", async () => {
    let now = 1_000_000;
    const scope = ObservabilityScope({
      tracer: otelTracer('test', { clock: { now: () => now } }),
    });

    await scope.startScope(spanDefinition('emmett.stream.append'), () => {
      now += 30;
      return Promise.resolve();
    });

    const [span] = tracing.spans();
    expect(inMilliseconds(span!.startTime)).toBe(1_000_000);
    expect(inMilliseconds(span!.endTime)).toBe(1_000_030);
  });

  it('exports a child scope with the kind producer as PRODUCER inside its INTERNAL parent', async () => {
    const scope = ObservabilityScope({ tracer: otelTracer() });

    await scope.startScope(spanDefinition('emmett.stream.append'), (append) =>
      append.scope(
        spanDefinition('emmett.stream.message.append', { kind: 'producer' }),
        () => Promise.resolve(),
      ),
    );

    otelAssertions
      .spans(tracing.spans())
      .hasSingleSpanNamed('emmett.stream.append')
      .hasKind(SpanKind.INTERNAL)
      .hasChildNamed('emmett.stream.message.append')
      .hasKind(SpanKind.PRODUCER);
  });

  it('names the error code of a thrown error after the scope prefix', async () => {
    class EmmettError extends Error {
      code = 'EMT_ERR_CONFLICT';
    }
    const scope = ObservabilityScope({
      tracer: otelTracer(),
      attributePrefix: 'emmett',
    });

    await expect(
      scope.startScope(spanDefinition('emmett.command.handle'), () =>
        Promise.reject(new EmmettError('boom')),
      ),
    ).rejects.toThrow('boom');

    const attributes = tracing.spans()[0]!.attributes;
    expect(attributes['emmett.error.code']).toBe('EMT_ERR_CONFLICT');
    expect(attributes).not.toHaveProperty('almanac.error.code');
  });

  it('leaves a successful span unset', async () => {
    const scope = ObservabilityScope({ tracer: otelTracer() });

    await scope.startScope(spanDefinition('emmett.stream.append'), () =>
      Promise.resolve(),
    );

    otelAssertions
      .spans(tracing.spans())
      .hasSingleSpanNamed('emmett.stream.append')
      .hasStatus(SpanStatusCode.UNSET);
  });

  it('marks a span failed through setStatus without throwing', async () => {
    class EmmettError extends Error {
      code = 'VERSION_CONFLICT';
    }
    const error = new EmmettError('stream version conflict');
    const scope = ObservabilityScope({ tracer: otelTracer() });

    await scope.startScope(spanDefinition('emmett.command.handle'), (main) =>
      main.scope(spanDefinition('emmett.command.decide'), (child) => {
        child.setStatus({ code: 'error', error });
        return Promise.resolve();
      }),
    );

    const spans = otelAssertions.spans(tracing.spans());
    spans
      .hasSingleSpanNamed('emmett.command.decide')
      .hasStatus(SpanStatusCode.ERROR, 'stream version conflict')
      .hasAttributes({
        'error.type': 'EmmettError',
        'almanac.error.code': 'VERSION_CONFLICT',
      });
    spans
      .hasSingleSpanNamed('emmett.command.handle')
      .hasStatus(SpanStatusCode.ERROR, 'stream version conflict')
      .hasAttributes({ 'error.type': 'EmmettError' });
  });

  it('exports structured attribute values as maps and arrays', async () => {
    const cart = { id: 'cart-1', items: [{ sku: 'shoes', quantity: 2 }] };

    await otelTracer().startSpan('emmett.stream.append', (span) => {
      span.setAttributes({ 'test.cart': cart, 'test.items': cart.items });
      return Promise.resolve();
    });

    expect(tracing.spans()[0]!.attributes).toEqual({
      'test.cart': cart,
      'test.items': cart.items,
    });
  });

  it('drops logs by default when no logger is provided', async () => {
    const tracer = otelTracer('almanac-integration');

    await tracer.startSpan('my-span', (span) => {
      span.log(
        LogEvent.info('user.registered', {
          body: 'user.registered',
          attributes: { userId: 'u1' },
        }),
      );
      return Promise.resolve();
    });

    expect(tracing.spans()).toHaveLength(1);
    expect(logExporter.getFinishedLogRecords()).toHaveLength(0);
  });

  describe('with recordIf', () => {
    const hasItems = (result: { items: string[] }) => result.items.length > 0;

    it('exports no span when the check fails', async () => {
      const { startScope } = ObservabilityScope({
        tracer: otelTracer('test'),
      });

      await startScope(
        spanDefinition('test.poll'),
        () => Promise.resolve({ items: [] }),
        { recordIf: hasItems },
      );

      expect(tracing.spans()).toHaveLength(0);
    });

    it('exports a span that starts when the function started, when the check passes', async () => {
      let now = 1_000_000;
      const { startScope } = ObservabilityScope({
        tracer: otelTracer('test', { clock: { now: () => now } }),
      });

      await startScope(
        spanDefinition('test.poll'),
        () => {
          now += 30;
          return Promise.resolve({ items: ['a'] });
        },
        { recordIf: hasItems },
      );

      const [span] = tracing.spans();
      expect(inMilliseconds(span!.startTime)).toBe(1_000_000);
      expect(inMilliseconds(span!.endTime)).toBe(1_000_030);
    });

    it('exports a failed span when the function throws', async () => {
      const { startScope } = ObservabilityScope({
        tracer: otelTracer('test'),
      });
      const failure = new Error('fetch failed');

      await expect(
        startScope(spanDefinition('test.poll'), () => Promise.reject(failure), {
          recordIf: hasItems,
        }),
      ).rejects.toBe(failure);

      otelAssertions
        .spans(tracing.spans())
        .hasSingleSpanNamed('test.poll')
        .hasStatus(SpanStatusCode.ERROR);
    });

    it('exports child scopes as roots, also under an active caller span', async () => {
      const { startScope } = ObservabilityScope({
        tracer: otelTracer('test'),
      });

      await trace
        .getTracer('caller')
        .startActiveSpan('caller.operation', async (caller) => {
          await startScope(
            spanDefinition('test.poll'),
            async (scope) => {
              await scope.scope(spanDefinition('test.child'), () =>
                Promise.resolve(),
              );
              return { items: ['a'] };
            },
            { recordIf: hasItems },
          );
          caller.end();
        });

      otelAssertions
        .spans(tracing.spans())
        .hasSingleSpanNamed('test.child')
        .hasNoParent();
    });

    it('exports links added via scope.addLink inside a recordIf scope', async () => {
      const { startScope } = ObservabilityScope({
        tracer: otelTracer('test'),
      });
      const link = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) };

      await startScope(
        spanDefinition('test.poll'),
        (scope) => {
          scope.addLink(link);
          return Promise.resolve({ items: ['a'] });
        },
        { recordIf: hasItems },
      );

      otelAssertions
        .spans(tracing.spans())
        .hasSingleSpanNamed('test.poll')
        .hasLinks([link]);
    });

    it('exports links added via span.addLink on an active span', async () => {
      const tracer = otelTracer('test');
      const link = { traceId: 'c'.repeat(32), spanId: 'd'.repeat(16) };

      await tracer.startSpan('test.operation', (span) => {
        span.addLink(link);
        return Promise.resolve();
      });

      otelAssertions
        .spans(tracing.spans())
        .hasSingleSpanNamed('test.operation')
        .hasLinks([link]);
    });
  });

  describe('records the shapes Emmett uses as the collecting tracer does', () => {
    type Shape = {
      name: string;
      kind: string;
      parent: string | null;
      links: string[];
    };

    const creationA = { traceId: 'a'.repeat(32), spanId: 'a'.repeat(16) };
    const creationB = { traceId: 'b'.repeat(32), spanId: 'b'.repeat(16) };

    const otelKinds: Record<number, string> = {
      [SpanKind.INTERNAL]: 'internal',
      [SpanKind.CLIENT]: 'client',
      [SpanKind.PRODUCER]: 'producer',
      [SpanKind.CONSUMER]: 'consumer',
    };

    const nameOf = (
      spanId: string,
      spans: { name: string; spanId: string }[],
    ): string => spans.find((s) => s.spanId === spanId)?.name ?? spanId;

    const exportedShapes = (spans: ReadableSpan[]): Shape[] => {
      const ids = spans.map((s) => ({
        name: s.name,
        spanId: s.spanContext().spanId,
      }));
      return spans.map((s) => ({
        name: s.name,
        kind: otelKinds[s.kind]!,
        parent: s.parentSpanContext
          ? nameOf(s.parentSpanContext.spanId, ids)
          : null,
        links: s.links.map((l) => nameOf(l.context.spanId, ids)),
      }));
    };

    const collectedShapes = async (
      run: (tracer: Tracer) => Promise<void>,
    ): Promise<Shape[]> => {
      const tracer = collectingTracer();
      await run(tracer);
      const ids = tracer.spans.map((s) => ({
        name: s.name,
        spanId: s.ownContext.spanId,
      }));
      return tracer.spans.map((s) => ({
        name: s.name,
        kind: s.startOptions.kind ?? 'internal',
        parent: s.startOptions.parent
          ? nameOf(s.startOptions.parent.spanId, ids)
          : null,
        links: (s.startOptions.links ?? []).map((l) => nameOf(l.spanId, ids)),
      }));
    };

    const byName = (shapes: Shape[]) =>
      [...shapes].sort((a, b) => a.name.localeCompare(b.name));

    const assertSameShapes = async (
      run: (tracer: Tracer) => Promise<void>,
      expected: Shape[],
    ) => {
      await run(otelTracer('test'));
      expect(byName(exportedShapes(tracing.spans()))).toEqual(byName(expected));
      expect(byName(await collectedShapes(run))).toEqual(byName(expected));
    };

    const batch = spanDefinition('test.batch', { kind: 'consumer' });
    const message = (name: 'test.message.a' | 'test.message.b') =>
      spanDefinition(name, { kind: 'consumer' });

    it('CONSUMER message spans that start their own traces, linking the batch span and their creation context', async () => {
      await assertSameShapes(
        async (tracer) => {
          const { startScope } = ObservabilityScope({
            tracer,
            propagation: 'links',
          });
          await startScope(
            batch,
            async (batchScope) => {
              const batchLink = {
                traceId: batchScope.context.traceId,
                spanId: batchScope.context.spanId,
              };
              await startScope(
                message('test.message.a'),
                () => Promise.resolve(),
                {
                  parent: creationA,
                  links: [batchLink],
                },
              );
              await startScope(
                message('test.message.b'),
                () => Promise.resolve(),
                {
                  parent: creationB,
                  links: [batchLink],
                },
              );
            },
            { links: [creationA, creationB] },
          );
        },
        [
          {
            name: 'test.batch',
            kind: 'consumer',
            parent: null,
            links: [creationA.spanId, creationB.spanId],
          },
          {
            name: 'test.message.a',
            kind: 'consumer',
            parent: null,
            links: ['test.batch', creationA.spanId],
          },
          {
            name: 'test.message.b',
            kind: 'consumer',
            parent: null,
            links: ['test.batch', creationB.spanId],
          },
        ],
      );
    });

    it('a CONSUMER message span with its creation context as the parent, linking the batch span', async () => {
      await assertSameShapes(
        async (tracer) => {
          const { startScope } = ObservabilityScope({
            tracer,
            propagation: 'propagate',
          });
          await startScope(
            batch,
            async (batchScope) => {
              const batchLink = {
                traceId: batchScope.context.traceId,
                spanId: batchScope.context.spanId,
              };
              await startScope(
                message('test.message.a'),
                () => Promise.resolve(),
                {
                  parent: creationA,
                  links: [batchLink],
                },
              );
            },
            { links: [creationA] },
          );
        },
        [
          {
            name: 'test.batch',
            kind: 'consumer',
            parent: null,
            links: [creationA.spanId],
          },
          {
            name: 'test.message.a',
            kind: 'consumer',
            parent: creationA.spanId,
            links: ['test.batch'],
          },
        ],
      );
    });

    it('a PRODUCER span inside an INTERNAL span', async () => {
      await assertSameShapes(
        async (tracer) => {
          const { startScope } = ObservabilityScope({
            tracer,
            propagation: 'links',
          });
          await startScope(spanDefinition('test.append'), (append) =>
            append.scope(
              spanDefinition('test.message.append', { kind: 'producer' }),
              () => Promise.resolve(),
            ),
          );
        },
        [
          { name: 'test.append', kind: 'internal', parent: null, links: [] },
          {
            name: 'test.message.append',
            kind: 'producer',
            parent: 'test.append',
            links: [],
          },
        ],
      );
    });

    it('a CLIENT span as a root', async () => {
      await assertSameShapes(
        async (tracer) => {
          const { startScope } = ObservabilityScope({ tracer });
          await startScope(
            spanDefinition('test.poll', { kind: 'client' }),
            () => Promise.resolve(),
            { propagation: 'links' },
          );
        },
        [{ name: 'test.poll', kind: 'client', parent: null, links: [] }],
      );
    });
  });
});
