import { assertThatSpans } from '../testing/spanAssertions';
import { counterDefinition } from '../meters/metricDefinition';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { alwaysSample, neverSample } from '../configuration/options';
import { LogEvent, noopLogger, type AnyLogEvent } from '../loggers/logger';
import {
  collectingTracer,
  collectingMeter,
  assertThatMetrics,
  ObservabilitySpec,
  testObservabilityContextGenerator,
} from '../testing';
import {
  defaultObservabilityContextGenerator,
  noopSpan,
  noopTracer,
  rootContext,
} from '../tracers';
import type { ScopeObservability, StartScopeOptions } from './scope';
import { noopScope, ObservabilityScope } from './scope';
import {
  spanDefinition,
  type SpanDefinitionWithoutTarget,
  type SpanDefinitionWithTarget,
} from './spanDefinition';

const processorHandle = spanDefinition('emmett.processor.handle', {
  requiresTarget: true,
});
const projectionHandle = spanDefinition('emmett.projection.handle', {
  requiresTarget: true,
});
const commandHandle = spanDefinition('emmett.command.handle', {
  requiresTarget: true,
});

const defaultObservability = (
  overrides?: Partial<ScopeObservability>,
): ScopeObservability => ({
  tracer: collectingTracer(),
  sampler: alwaysSample,
  attributePrefix: 'almanac',
  ...overrides,
});

describe('ObservabilityScope', () => {
  for (const sampler of [alwaysSample, neverSample]) {
    it(`records metrics through nested scopes with ${sampler === alwaysSample ? 'enabled' : 'disabled'} tracing`, async () => {
      const given = ObservabilitySpec.for();

      await given((config) => ObservabilityScope({ ...config, sampler }))
        .when((observability) =>
          observability.startScope(
            spanDefinition('test.root'),
            async (scope) => {
              scope.meter
                .counter(counterDefinition('work.count', { unit: '{item}' }))
                .add(1);
              await scope.scope(spanDefinition('test.child'), async (child) => {
                child.meter
                  .counter(counterDefinition('work.count', { unit: '{item}' }))
                  .add(2);
                await child.scope(spanDefinition('test.nested'), (nested) => {
                  nested.meter
                    .counter(
                      counterDefinition('work.count', { unit: '{item}' }),
                    )
                    .add(3);
                  return Promise.resolve();
                });
              });
            },
          ),
        )
        .then(({ metrics }) => {
          metrics
            .haveCounterNamed('work.count')
            .recordedTimes(3)
            .recordedValues([1, 2, 3])
            .hasValue(6);
        });
    });
  }

  it('selects a child meter during scope creation and leaves its parent and siblings unchanged', async () => {
    const parentMeter = collectingMeter();
    const given = ObservabilitySpec.for();

    await given((config) =>
      ObservabilityScope({ ...config, meter: parentMeter }),
    )
      .when((observability, config) =>
        observability.startScope(
          spanDefinition('test.parent'),
          async (parent) => {
            parent.meter
              .counter(counterDefinition('parent.work', { unit: '{item}' }))
              .add(1);
            await parent.scope(
              spanDefinition('test.selected'),
              async (child) => {
                child.meter
                  .counter(
                    counterDefinition('selected.work', { unit: '{item}' }),
                  )
                  .add(1);
                await child.scope(spanDefinition('test.nested'), (nested) => {
                  nested.meter
                    .counter(
                      counterDefinition('selected.work', { unit: '{item}' }),
                    )
                    .add(1);
                  return Promise.resolve();
                });
              },
              { meter: config.meter },
            );
            await parent.scope(spanDefinition('test.sibling'), (sibling) => {
              sibling.meter
                .counter(counterDefinition('parent.work', { unit: '{item}' }))
                .add(1);
              return Promise.resolve();
            });
          },
        ),
      )
      .then(({ metrics }) => {
        metrics.haveCounterNamed('selected.work').recordedTimes(2).hasValue(2);
        metrics.haveNoCounterNamed('parent.work');
        assertThatMetrics(parentMeter)
          .haveCounterNamed('parent.work')
          .recordedTimes(2)
          .hasValue(2);
        assertThatMetrics(parentMeter).haveNoCounterNamed('selected.work');
      });
  });

  it('starts under a supplied scope using its tracing, logging and context with the configured meter', async () => {
    const parentMeter = collectingMeter();
    const given = ObservabilitySpec.for();

    await given((config) => ({
      parent: ObservabilityScope({ ...config, meter: parentMeter }),
      operation: ObservabilityScope(
        {
          tracer: noopTracer(),
          logger: noopLogger,
          meter: config.meter,
          sampler: neverSample,
        },
        {
          defaultAttributes: { component: 'store' },
        },
      ),
    }))
      .when(({ parent, operation }) =>
        parent.startScope(
          spanDefinition('test.request'),
          (scope) =>
            operation.startScope(
              spanDefinition('test.operation'),
              async (child) => {
                child.meter
                  .counter(
                    counterDefinition('operation.work', { unit: '{item}' }),
                  )
                  .add(1);
                child.log(
                  LogEvent.warn('test.operation_started', {
                    body: 'operation started',
                  }),
                );
                const nestedContext = await child.scope(
                  spanDefinition('test.nested'),
                  (nested) => {
                    nested.meter
                      .counter(
                        counterDefinition('operation.work', { unit: '{item}' }),
                      )
                      .add(1);
                    return Promise.resolve(nested.context);
                  },
                );
                return {
                  parent: scope.context,
                  child: child.context,
                  nested: nestedContext,
                };
              },
              {
                scope,
                attributes: { phase: 'append' },
                context: { causationId: 'operation-cause' },
                links: [{ traceId: 'linked-trace', spanId: 'linked-span' }],
              },
            ),
          {
            context: {
              correlationId: 'request-correlation',
              causationId: 'request-cause',
            },
          },
        ),
      )
      .then(({ result, metrics, spans }) => {
        metrics.haveCounterNamed('operation.work').recordedTimes(2).hasValue(2);
        assertThatMetrics(parentMeter).haveNoCounterNamed('operation.work');
        spans
          .hasSingleSpanNamed('test.request')
          .hasChildNamed('test.operation')
          .hasAttributes({ component: 'store', phase: 'append' })
          .hasCreationLinks([
            { traceId: 'linked-trace', spanId: 'linked-span' },
          ])
          .logged('warn', 'test.operation_started')
          .hasChildNamed('test.nested')
          .hasNoError();
        expect(result.child.correlationId).toBe('request-correlation');
        expect(result.child.causationId).toBe('operation-cause');
        expect(result.nested.causationId).toBe('operation-cause');
        expect(result.child.spanId).not.toBe(result.parent.spanId);
        expect(result.parent.causationId).toBe('request-cause');
      });
  });

  it('inherits the parent meter when the scope factory has no meter configured', async () => {
    const given = ObservabilitySpec.for();

    await given((config) => ObservabilityScope(config))
      .when((parent) =>
        parent.startScope(spanDefinition('test.request'), (scope) =>
          ObservabilityScope({ tracer: noopTracer() }).startScope(
            spanDefinition('test.operation'),
            (child) => {
              child.meter
                .counter(
                  counterDefinition('inherited.work', { unit: '{item}' }),
                )
                .add(1);
              return Promise.resolve();
            },
            { scope },
          ),
        ),
      )
      .then(({ metrics, spans }) => {
        metrics.haveCounterNamed('inherited.work').recordedTimes(1).hasValue(1);
        spans
          .hasSingleSpanNamed('test.request')
          .hasChildNamed('test.operation')
          .hasNoError();
      });
  });

  it('accepts one parent representation when starting a scope', () => {
    expectTypeOf<{ scope: ObservabilityScope }>().toExtend<StartScopeOptions>();
    expectTypeOf<{
      parent: { traceId: string; spanId: string };
    }>().toExtend<StartScopeOptions>();
    expectTypeOf<{
      scope: ObservabilityScope;
      parent: { traceId: string; spanId: string };
    }>().not.toExtend<StartScopeOptions>();
  });

  it('can record metrics when no meter is configured', async () => {
    // Given
    const observability = ObservabilityScope(defaultObservability());
    expectTypeOf<
      Omit<ObservabilityScope, 'meter'>
    >().not.toExtend<ObservabilityScope>();

    // When / Then
    await observability.startScope(spanDefinition('test.root'), (scope) => {
      expect(scope.meter).toBeDefined();
      scope.meter
        .counter(counterDefinition('work.count', { unit: '{item}' }))
        .add(1);
      noopScope.meter
        .counter(counterDefinition('work.count', { unit: '{item}' }))
        .add(1);
      return Promise.resolve();
    });
  });

  it('startScope executes the function and returns its result', async () => {
    const o11y = defaultObservability();
    const result = await ObservabilityScope(o11y).startScope(
      spanDefinition('test.span'),
      () => Promise.resolve(42),
    );
    expect(result).toBe(42);
  });

  it('root scope setAttributes sets on root span', async () => {
    const tracer = collectingTracer();
    const o11y = defaultObservability({ tracer });

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.root'),
      (scope) => {
        scope.setAttributes({ x: 1 });
        return Promise.resolve();
      },
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.root')
      .hasAttribute('x', 1);
  });

  it('child scope with target=mainSpan sets attributes on root span only', async () => {
    const tracer = collectingTracer();
    const o11y = defaultObservability({
      tracer,
      attributeTarget: 'mainSpan',
    });

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.root'),
      async (scope) => {
        await scope.scope(spanDefinition('test.child'), (child) => {
          child.setAttributes({ x: 1 });
          return Promise.resolve();
        });
      },
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.root')
      .hasAttribute('x', 1);
    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.child')
      .hasAttribute('x', undefined);
  });

  it('child scope with target=currentSpan sets attributes on child span only', async () => {
    const tracer = collectingTracer();
    const o11y = defaultObservability({
      tracer,
      attributeTarget: 'currentSpan',
    });

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.root'),
      async (scope) => {
        await scope.scope(spanDefinition('test.child'), (child) => {
          child.setAttributes({ x: 1 });
          return Promise.resolve();
        });
      },
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.root')
      .hasAttribute('x', undefined);
    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.child')
      .hasAttribute('x', 1);
  });

  it('child scope with target=both sets attributes on both spans', async () => {
    const tracer = collectingTracer();
    const o11y = defaultObservability({ tracer, attributeTarget: 'both' });

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.root'),
      async (scope) => {
        await scope.scope(spanDefinition('test.child'), (child) => {
          child.setAttributes({ x: 1 });
          return Promise.resolve();
        });
      },
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.root')
      .hasAttribute('x', 1);
    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.child')
      .hasAttribute('x', 1);
  });

  it('child scope setStatus with the default target marks the child and the main span failed', async () => {
    class EmmettError extends Error {}
    const error = new EmmettError('boom');
    const tracer = collectingTracer();

    await ObservabilityScope(defaultObservability({ tracer })).startScope(
      spanDefinition('test.root'),
      (scope) =>
        scope.scope(spanDefinition('test.child'), (child) => {
          child.setStatus({ code: 'error', error });
          return Promise.resolve();
        }),
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.child')
      .hasStatus('error')
      .hasAttribute('error.type', 'EmmettError');
    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.root')
      .hasStatus('error')
      .hasAttribute('error.type', 'EmmettError');
  });

  it('child scope setStatus with target=currentSpan leaves the main span unset', async () => {
    const tracer = collectingTracer();

    await ObservabilityScope(defaultObservability({ tracer })).startScope(
      spanDefinition('test.root'),
      (scope) =>
        scope.scope(spanDefinition('test.child'), (child) => {
          child.setStatus(
            { code: 'error', error: new Error('boom') },
            { target: 'currentSpan' },
          );
          return Promise.resolve();
        }),
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.child')
      .hasStatus('error');
    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.root')
      .hasStatus('unset')
      .hasAttribute('error.type', undefined);
  });

  it('every scope span carries the correlation and causation ids of its context, generated ones included', async () => {
    const tracer = collectingTracer();
    const o11y = defaultObservability({
      tracer,
      contextGenerator: testObservabilityContextGenerator({
        traceIds: ['trace-1'],
        spanIds: ['span-1', 'span-2'],
        correlationIds: ['corr-generated'],
      }),
    });

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.root'),
      (scope) =>
        scope.scope(spanDefinition('test.child'), () => Promise.resolve(), {
          context: { causationId: 'cause-1' },
        }),
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.root')
      .hasAttributes({
        'almanac.message.correlation_id': 'corr-generated',
        'almanac.message.causation_id': 'corr-generated',
      });
    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.child')
      .hasAttributes({
        'almanac.message.correlation_id': 'corr-generated',
        'almanac.message.causation_id': 'cause-1',
      });
  });

  it('writes a child scope and its children under the prefix passed for that call', async () => {
    const tracer = collectingTracer();
    const o11y = defaultObservability({
      tracer,
      contextGenerator: testObservabilityContextGenerator({
        traceIds: ['trace-1'],
        spanIds: ['span-1', 'span-2', 'span-3'],
        correlationIds: ['corr-1'],
      }),
    });

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.request'),
      (scope) =>
        scope.scope(
          spanDefinition('emmett.command.handle'),
          (child) =>
            child.scope(spanDefinition('emmett.stream.append'), () =>
              Promise.resolve(),
            ),
          { attributePrefix: 'emmett' },
        ),
    );

    const spans = assertThatSpans(tracer.spans);
    spans.hasSingleSpanNamed('test.request').hasAttributes({
      'almanac.message.correlation_id': 'corr-1',
      'emmett.message.correlation_id': undefined,
    });
    spans.hasSingleSpanNamed('emmett.command.handle').hasAttributes({
      'emmett.message.correlation_id': 'corr-1',
      'emmett.message.causation_id': 'corr-1',
      'almanac.message.correlation_id': undefined,
    });
    spans.hasSingleSpanNamed('emmett.stream.append').hasAttributes({
      'emmett.message.correlation_id': 'corr-1',
      'almanac.message.correlation_id': undefined,
    });
  });

  it('starts a scope under a supplied scope with the prefix of its own factory', async () => {
    const tracer = collectingTracer();
    const callerScope = ObservabilityScope(defaultObservability({ tracer }));
    const emmettScope = ObservabilityScope(
      defaultObservability({ tracer, attributePrefix: 'emmett' }),
    );

    await callerScope.startScope(spanDefinition('test.request'), (scope) =>
      emmettScope.startScope(
        spanDefinition('emmett.command.handle'),
        () => Promise.resolve(),
        { scope },
      ),
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('emmett.command.handle')
      .hasAttribute('almanac.message.correlation_id', undefined)
      .hasAttribute(
        'emmett.message.correlation_id',
        tracer.spans[0]!.attributes['almanac.message.correlation_id'],
      );
  });

  it('names the error code of a failed span after the scope prefix', async () => {
    class EmmettError extends Error {
      code = 'EMT_ERR_CONFLICT';
    }
    const tracer = collectingTracer();

    await ObservabilityScope(defaultObservability({ tracer })).startScope(
      spanDefinition('test.request'),
      (scope) =>
        scope.scope(
          spanDefinition('emmett.command.handle'),
          (child) => {
            child.setStatus(
              { code: 'error', error: new EmmettError('boom') },
              { target: 'currentSpan' },
            );
            return Promise.resolve();
          },
          { attributePrefix: 'emmett' },
        ),
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('emmett.command.handle')
      .hasAttributes({
        'emmett.error.code': 'EMT_ERR_CONFLICT',
        'almanac.error.code': undefined,
      });
  });

  it('generates no ids for a scope whose tracer records nothing', async () => {
    const generate = (): string => {
      throw new Error('generated an id');
    };

    await ObservabilityScope(
      defaultObservability({
        tracer: noopTracer(),
        contextGenerator: {
          generateTraceId: generate,
          generateSpanId: generate,
          generateCorrelationId: generate,
          generateMessageId: generate,
          generateCausationId: generate,
        },
      }),
    ).startScope(spanDefinition('test.root'), () => Promise.resolve());
  });

  it('generates no ids for a child scope whose tracer records nothing', async () => {
    const tracer = collectingTracer();

    await ObservabilityScope(
      defaultObservability({
        tracer: {
          now: () => tracer.now(),
          log: (event) => tracer.log(event),
          startSpan: (name, fn, options) =>
            name === 'test.child'
              ? fn(noopSpan)
              : tracer.startSpan(name, fn, options),
        },
        contextGenerator: {
          ...defaultObservabilityContextGenerator,
          generateSpanId: () => {
            throw new Error('generated a span id');
          },
        },
      }),
    ).startScope(spanDefinition('test.root'), (scope) =>
      scope.scope(spanDefinition('test.child'), () => Promise.resolve()),
    );
  });

  it('writes a root scope under the prefix passed for that call', async () => {
    const tracer = collectingTracer();

    await ObservabilityScope(defaultObservability({ tracer })).startScope(
      spanDefinition('emmett.command.handle'),
      () => Promise.resolve(),
      { attributePrefix: 'emmett', context: { correlationId: 'corr-1' } },
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('emmett.command.handle')
      .hasAttributes({
        'emmett.scope.main': true,
        'emmett.message.correlation_id': 'corr-1',
        'almanac.message.correlation_id': undefined,
      });
  });

  it('logs a sampled-out root scope under the prefix passed for that call', async () => {
    const logs: AnyLogEvent[] = [];

    await ObservabilityScope(
      defaultObservability({
        sampler: neverSample,
        logger: (log) => logs.push(log),
      }),
    ).startScope(
      spanDefinition('emmett.command.handle'),
      (scope) => {
        scope.log(LogEvent.info('emmett.command.handle.started', {}));
        return Promise.resolve();
      },
      { attributePrefix: 'emmett' },
    );

    expect(logs[0]!.metadata.attributePrefix).toBe('emmett');
  });

  it('passes the kind of a span definition to the tracer for root and child scopes', async () => {
    const tracer = collectingTracer();

    await ObservabilityScope(defaultObservability({ tracer })).startScope(
      spanDefinition('test.batch', { kind: 'consumer' }),
      (scope) =>
        scope.scope(spanDefinition('test.fetch', { kind: 'client' }), () =>
          Promise.resolve(),
        ),
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.batch')
      .hasKind('consumer');
    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.fetch')
      .hasKind('client');
  });

  it('log writes to the configured logger with span context', async () => {
    const tracer = collectingTracer();
    const logs: AnyLogEvent[] = [];
    const o11y = defaultObservability({
      tracer,
      logger: (log) => logs.push(log),
    });

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.root'),
      (scope) => {
        scope.log(
          LogEvent.info('test.logged', {
            body: 'test',
            attributes: { key: 'val' },
          }),
        );
        return Promise.resolve();
      },
    );

    expect(logs).toMatchObject([
      {
        metadata: {
          level: 'info',
          traceId: tracer.spans[0]!.ownContext.traceId,
          spanId: tracer.spans[0]!.ownContext.spanId,
        },
        data: { attributes: { key: 'val' }, body: 'test' },
      },
    ]);
    assertThatSpans(tracer.spans).hasSingleSpanNamed('test.root').noLogs();
  });

  it('log uses the active span logger when no logger is configured', async () => {
    const tracer = collectingTracer();
    const o11y = defaultObservability({ tracer });

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.root'),
      (scope) => {
        scope.log(LogEvent.info('test.logged', { body: 'test' }));
        return Promise.resolve();
      },
    );

    expect(tracer.spans[0]!.logs).toMatchObject([
      {
        data: { body: 'test' },
        metadata: tracer.spans[0]!.ownContext,
      },
    ]);
  });

  it('an explicitly disabled logger suppresses active span logs', async () => {
    const tracer = collectingTracer();
    const o11y = defaultObservability({ tracer, logger: noopLogger });

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.root'),
      (scope) => {
        scope.log(LogEvent.info('test.logged', { body: 'test' }));
        return Promise.resolve();
      },
    );

    assertThatSpans(tracer.spans).hasSingleSpanNamed('test.root').noLogs();
  });

  it('log preserves explicit event context over span context', async () => {
    const tracer = collectingTracer();
    const logs: AnyLogEvent[] = [];
    const o11y = defaultObservability({
      tracer,
      logger: (log) => logs.push(log),
    });

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.root'),
      (scope) => {
        scope.log(
          LogEvent.info(
            'test.logged',
            { body: 'test' },
            {
              traceId: 'explicit-trace',
              spanId: 'explicit-span',
            },
          ),
        );
        return Promise.resolve();
      },
    );

    expect(logs[0]!.metadata.traceId).toBe('explicit-trace');
    expect(logs[0]!.metadata.spanId).toBe('explicit-span');
  });

  it('log with noop tracer does not stamp empty context ids', async () => {
    const logs: AnyLogEvent[] = [];
    const o11y = defaultObservability({
      tracer: noopTracer(),
      logger: (log) => logs.push(log),
    });

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.root'),
      (scope) => {
        scope.log(LogEvent.info('test.logged', { body: 'test' }));
        return Promise.resolve();
      },
    );

    expect(logs).toHaveLength(1);
    expect(logs[0]!.metadata.traceId).toBeUndefined();
    expect(logs[0]!.metadata.spanId).toBeUndefined();
  });

  it('sampled out scopes still use the configured logger without span context', async () => {
    const tracer = collectingTracer();
    const logs: AnyLogEvent[] = [];
    const o11y = defaultObservability({
      tracer,
      sampler: neverSample,
      logger: (log) => logs.push(log),
    });

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.root'),
      (scope) => {
        scope.log(LogEvent.info('test.logged', { body: 'test' }));
        return Promise.resolve();
      },
    );

    assertThatSpans(tracer.spans).haveNoSpans();
    expect(logs).toHaveLength(1);
    expect(logs[0]!.metadata.traceId).toBeUndefined();
    expect(logs[0]!.metadata.spanId).toBeUndefined();
  });

  it('log.error writes to the configured logger', async () => {
    const tracer = collectingTracer();
    const logs: AnyLogEvent[] = [];
    const o11y = defaultObservability({
      tracer,
      logger: (log) => logs.push(log),
    });
    const error = new Error('boom');

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.root'),
      (scope) => {
        scope.log(LogEvent.error('test.boom', { body: 'boom', error }));
        return Promise.resolve();
      },
    );

    expect(logs).toMatchObject([
      { metadata: { level: 'error' }, data: { error, body: 'boom' } },
    ]);
  });

  it('observabilityContext resolves trace/span from the underlying span', async () => {
    const tracer = collectingTracer();
    const o11y = defaultObservability({ tracer });

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.root'),
      (scope) => {
        const ctx = scope.context;
        expect(ctx.traceId).toBe(tracer.spans[0]!.ownContext.traceId);
        expect(ctx.spanId).toBe(tracer.spans[0]!.ownContext.spanId);
        return Promise.resolve();
      },
    );
  });

  it('child scopes nest correctly', async () => {
    const tracer = collectingTracer();
    const o11y = defaultObservability({ tracer });

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.root'),
      async (scope) => {
        await scope.scope(spanDefinition('test.a'), async (a) => {
          await a.scope(spanDefinition('test.b'), () => Promise.resolve());
        });
      },
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.root')
      .hasNoParent()
      .hasChildNamed('test.a')
      .hasChildNamed('test.b');
  });

  it('names a span after its operation and target, so spans of one operation share a name prefix', async () => {
    // Given
    const tracer = collectingTracer();
    const observability = ObservabilityScope(defaultObservability({ tracer }));

    // When
    await observability.startScope(
      processorHandle,
      (scope) =>
        scope.scope(projectionHandle, () => Promise.resolve(), {
          target: 'cart_summary',
        }),
      { target: 'carts-projector' },
    );

    // Then
    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('emmett.processor.handle carts-projector')
      .hasChildNamed('emmett.projection.handle cart_summary');
  });

  it('names a span without a target after its operation only', async () => {
    // Given
    const tracer = collectingTracer();
    const observability = ObservabilityScope(defaultObservability({ tracer }));

    // When
    await observability.startScope(commandHandle, () => Promise.resolve(), {
      target: undefined,
    });

    // Then
    assertThatSpans(tracer.spans).hasSingleSpanNamed('emmett.command.handle');
  });

  it('accepts only span definitions, and requires a target where the definition asks for one', async () => {
    const observability = ObservabilityScope(defaultObservability());
    const streamAppend = spanDefinition('emmett.stream.append');

    await observability.startScope(streamAppend, async (scope) => {
      await scope.scope(streamAppend, () => Promise.resolve());

      // @ts-expect-error a span that requires a target needs one
      await scope.scope(projectionHandle, () => Promise.resolve());

      await scope.scope(streamAppend, () => Promise.resolve(), {
        // @ts-expect-error a span without a target takes none
        target: 'orders',
      });

      // @ts-expect-error a span name must come from a span definition
      await scope.scope('emmett.stream.append', () => Promise.resolve());
    });

    // @ts-expect-error a span that requires a target needs one
    await observability.startScope(projectionHandle, () => Promise.resolve());

    // @ts-expect-error a span name must come from a span definition
    await observability.startScope('test.request', () => Promise.resolve());
  });

  it('keeps the operation of a span definition as its literal type', () => {
    expectTypeOf(spanDefinition('emmett.stream.append')).toEqualTypeOf<
      SpanDefinitionWithoutTarget<'emmett.stream.append'>
    >();
    expectTypeOf(projectionHandle).toEqualTypeOf<
      SpanDefinitionWithTarget<'emmett.projection.handle'>
    >();
    expectTypeOf(
      projectionHandle.operation,
    ).toEqualTypeOf<'emmett.projection.handle'>();
  });

  it('accepts only span attribute values that OpenTelemetry can export', () => {
    noopScope.setAttributes({ 'test.name': 'cart', 'test.missing': undefined });
    noopScope.setAttributes({
      'test.cart': { id: 'cart-1', items: [{ sku: 'shoes', quantity: 2 }] },
      'test.items': [{ sku: 'shoes' }, { sku: 'socks' }],
    });
    // @ts-expect-error OpenTelemetry cannot export functions
    noopScope.setAttributes({ 'test.callback': () => {} });
  });

  it('accepts only telemetry names as span operations', () => {
    // @ts-expect-error an operation must be lowercase and have a dot
    spanDefinition('Handle command');
    // @ts-expect-error an operation must have a dot
    spanDefinition('handle', { requiresTarget: true });
  });

  it('asks the sampler about the operation, not its target', async () => {
    // Given
    const sampled: string[] = [];
    const observability = ObservabilityScope(
      defaultObservability({
        sampler: {
          shouldSample: (name) => {
            sampled.push(name);
            return true;
          },
        },
      }),
    );

    // When
    await observability.startScope(commandHandle, () => Promise.resolve(), {
      target: 'AddProductItem',
    });

    // Then
    expect(sampled).toEqual(['emmett.command.handle']);
  });

  it('root scope carries {prefix}.scope.main=true', async () => {
    const tracer = collectingTracer();
    const o11y = defaultObservability({ tracer });

    await ObservabilityScope(o11y).startScope(spanDefinition('test.root'), () =>
      Promise.resolve(),
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.root')
      .hasAttribute('almanac.scope.main', true);
  });

  it('child scopes do NOT carry {prefix}.scope.main', async () => {
    const tracer = collectingTracer();
    const o11y = defaultObservability({ tracer });

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.root'),
      async (scope) => {
        await scope.scope(spanDefinition('test.child'), () =>
          Promise.resolve(),
        );
      },
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.child')
      .hasAttribute('almanac.scope.main', undefined);
  });

  it('uses custom attributePrefix when provided', async () => {
    const tracer = collectingTracer();
    const o11y = defaultObservability({ tracer, attributePrefix: 'myapp' });

    await ObservabilityScope(o11y).startScope(spanDefinition('test.root'), () =>
      Promise.resolve(),
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.root')
      .hasAttribute('myapp.scope.main', true);
  });

  it('creation-time attributes land on the local span', async () => {
    const tracer = collectingTracer();
    const o11y = defaultObservability({
      tracer,
      attributeTarget: 'mainSpan',
    });

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.root'),
      async (scope) => {
        await scope.scope(
          spanDefinition('test.child'),
          () => Promise.resolve(),
          {
            attributes: { op: 'receive' },
          },
        );
      },
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.child')
      .hasAttribute('op', 'receive');
  });

  it('per-call target override', async () => {
    const tracer = collectingTracer();
    const o11y = defaultObservability({
      tracer,
      attributeTarget: 'currentSpan',
    });

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.root'),
      async (scope) => {
        await scope.scope(spanDefinition('test.child'), (child) => {
          child.setAttributes({ x: 1 }, { target: 'mainSpan' });
          return Promise.resolve();
        });
      },
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.root')
      .hasAttribute('x', 1);
    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.child')
      .hasAttribute('x', undefined);
  });

  it('startScope creation-time attributes land on root span', async () => {
    const tracer = collectingTracer();
    const o11y = defaultObservability({ tracer });

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.root'),
      () => Promise.resolve(),
      {
        attributes: { op: 'handle' },
      },
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.root')
      .hasAttribute('op', 'handle');
  });

  it('defaultAttributes from factory land on every root span', async () => {
    const tracer = collectingTracer();
    const o11y = defaultObservability({ tracer });

    const factory = ObservabilityScope(o11y, {
      defaultAttributes: { 'stream.name': 'checkout' },
    });

    await factory.startScope(spanDefinition('test.op1'), () =>
      Promise.resolve(),
    );
    await factory.startScope(spanDefinition('test.op2'), () =>
      Promise.resolve(),
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.op1')
      .hasAttribute('stream.name', 'checkout');
    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.op2')
      .hasAttribute('stream.name', 'checkout');
  });

  it('per-operation attributes override defaultAttributes', async () => {
    const tracer = collectingTracer();
    const o11y = defaultObservability({ tracer });

    await ObservabilityScope(o11y, {
      defaultAttributes: { key: 'default' },
    }).startScope(spanDefinition('test.root'), () => Promise.resolve(), {
      attributes: { key: 'override' },
    });

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.root')
      .hasAttribute('key', 'override');
  });

  it('sampler rejection bypasses tracer but still runs fn', async () => {
    const tracer = collectingTracer();
    const o11y = defaultObservability({ tracer, sampler: neverSample });

    const result = await ObservabilityScope(o11y).startScope(
      spanDefinition('test.span'),
      () => Promise.resolve(42),
    );

    expect(result).toBe(42);
    assertThatSpans(tracer.spans).haveNoSpans();
  });

  it('scope logs carry trace, span, correlation and causation ids', async () => {
    const tracer = collectingTracer();
    const logs: AnyLogEvent[] = [];
    const o11y = defaultObservability({
      tracer,
      logger: (log) => logs.push(log),
    });
    const event = LogEvent.info('test.logged', { body: 'test' });

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.root'),
      (scope) => {
        scope.log(event);
        return Promise.resolve();
      },
      { context: { correlationId: 'corr-1', causationId: 'cause-1' } },
    );

    expect(logs).toEqual([
      {
        name: 'test.logged',
        data: { body: 'test' },
        metadata: {
          level: 'info',
          timestamp: event.metadata.timestamp,
          traceId: tracer.spans[0]!.ownContext.traceId,
          spanId: tracer.spans[0]!.ownContext.spanId,
          correlationId: 'corr-1',
          causationId: 'cause-1',
          attributePrefix: 'almanac',
        },
      },
    ]);
  });

  it('ids already set on the log event are kept', async () => {
    const logs: AnyLogEvent[] = [];
    const o11y = defaultObservability({
      logger: (log) => logs.push(log),
    });
    const event = LogEvent.info(
      'test.logged',
      { body: 'test' },
      {
        traceId: 'explicit-trace',
        spanId: 'explicit-span',
        correlationId: 'explicit-corr',
        causationId: 'explicit-cause',
      },
    );

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.root'),
      (scope) => {
        scope.log(event);
        return Promise.resolve();
      },
      { context: { correlationId: 'corr-1', causationId: 'cause-1' } },
    );

    expect(logs).toEqual([
      { ...event, metadata: { ...event.metadata, attributePrefix: 'almanac' } },
    ]);
  });

  it('a scope without a real span still adds correlation and causation ids', async () => {
    const logs: AnyLogEvent[] = [];
    const o11y = defaultObservability({
      tracer: noopTracer(),
      logger: (log) => logs.push(log),
    });
    const event = LogEvent.info('test.logged', { body: 'test' });

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.root'),
      (scope) => {
        scope.log(event);
        return Promise.resolve();
      },
      { context: { correlationId: 'corr-1', causationId: 'cause-1' } },
    );

    expect(logs).toEqual([
      {
        name: 'test.logged',
        data: { body: 'test' },
        metadata: {
          level: 'info',
          timestamp: event.metadata.timestamp,
          correlationId: 'corr-1',
          causationId: 'cause-1',
          attributePrefix: 'almanac',
        },
      },
    ]);
  });

  it("a child scope's log carries the child's span id and the inherited correlation id", async () => {
    const tracer = collectingTracer();
    const logs: AnyLogEvent[] = [];
    const o11y = defaultObservability({
      tracer,
      logger: (log) => logs.push(log),
    });
    const event = LogEvent.info('test.logged', { body: 'test' });

    await ObservabilityScope(o11y).startScope(
      spanDefinition('test.root'),
      (scope) =>
        scope.scope(spanDefinition('test.child'), (child) => {
          child.log(event);
          return Promise.resolve();
        }),
      { context: { correlationId: 'corr-1', causationId: 'cause-1' } },
    );

    expect(logs).toEqual([
      {
        name: 'test.logged',
        data: { body: 'test' },
        metadata: {
          level: 'info',
          timestamp: event.metadata.timestamp,
          traceId: tracer.spans[1]!.ownContext.traceId,
          spanId: tracer.spans[1]!.ownContext.spanId,
          correlationId: 'corr-1',
          causationId: 'cause-1',
          attributePrefix: 'almanac',
        },
      },
    ]);
  });

  describe('observabilityContext', () => {
    it('generates all four ids when nothing is seeded, rooting causation on the correlation', async () => {
      const o11y = defaultObservability({
        tracer: noopTracer(),
        contextGenerator: testObservabilityContextGenerator({
          traceIds: 'trace-1',
          spanIds: 'span-1',
          correlationIds: 'corr-1',
        }),
      });

      await ObservabilityScope(o11y).startScope(
        spanDefinition('test.root'),
        (scope) => {
          expect(scope.context).toEqual({
            traceId: 'trace-1',
            spanId: 'span-1',
            correlationId: 'corr-1',
            causationId: 'corr-1',
          });
          return Promise.resolve();
        },
      );
    });

    it('resolves the seeded correlation/causation over the generator', async () => {
      const o11y = defaultObservability({
        tracer: noopTracer(),
        contextGenerator: testObservabilityContextGenerator({
          traceIds: 'trace-1',
          spanIds: 'span-1',
        }),
      });

      await ObservabilityScope(o11y).startScope(
        spanDefinition('test.root'),
        (scope) => {
          expect(scope.context).toEqual({
            traceId: 'trace-1',
            spanId: 'span-1',
            correlationId: 'corr-1',
            causationId: 'cause-1',
          });
          return Promise.resolve();
        },
        { context: { correlationId: 'corr-1', causationId: 'cause-1' } },
      );
    });

    it('a child inherits correlation/causation and mints its own span', async () => {
      const tracer = collectingTracer();
      const o11y = defaultObservability({ tracer });

      await ObservabilityScope(o11y).startScope(
        spanDefinition('test.root'),
        async (scope) => {
          const parent = scope.context;
          await scope.scope(spanDefinition('test.child'), (child) => {
            const childContext = child.context;
            expect(childContext.correlationId).toBe(parent.correlationId);
            expect(childContext.causationId).toBe(parent.causationId);
            expect(childContext.spanId).not.toBe(parent.spanId);
            return Promise.resolve();
          });
        },
        { context: { correlationId: 'corr-1', causationId: 'cause-1' } },
      );
    });

    it('a child context overrides the inherited correlation/causation', async () => {
      const o11y = defaultObservability();

      await ObservabilityScope(o11y).startScope(
        spanDefinition('test.root'),
        async (scope) => {
          await scope.scope(
            spanDefinition('test.child'),
            (child) => {
              const childContext = child.context;
              expect(childContext.correlationId).toBe('corr-1');
              expect(childContext.causationId).toBe('cause-2');
              return Promise.resolve();
            },
            { context: { causationId: 'cause-2' } },
          );
        },
        { context: { correlationId: 'corr-1', causationId: 'cause-1' } },
      );
    });

    it('noopScope resolves generated ids', () => {
      const context = noopScope.context;
      expect(typeof context.traceId).toBe('string');
      expect(context.traceId.length).toBeGreaterThan(0);
      expect(typeof context.spanId).toBe('string');
      expect(context.spanId.length).toBeGreaterThan(0);
      expect(typeof context.correlationId).toBe('string');
      expect(context.correlationId.length).toBeGreaterThan(0);
    });

    it('a sampled-out scope still resolves its context', async () => {
      const o11y = defaultObservability({
        sampler: neverSample,
        contextGenerator: testObservabilityContextGenerator({
          traceIds: 'trace-1',
          spanIds: 'span-1',
        }),
      });

      await ObservabilityScope(o11y).startScope(
        spanDefinition('test.root'),
        (scope) => {
          expect(scope.context).toEqual({
            traceId: 'trace-1',
            spanId: 'span-1',
            correlationId: 'corr-1',
            causationId: 'corr-1',
          });
          return Promise.resolve();
        },
        { context: { correlationId: 'corr-1' } },
      );
    });

    it('importing almanac generates no random values', async () => {
      vi.resetModules();
      const getRandomValues = vi.spyOn(globalThis.crypto, 'getRandomValues');

      try {
        await import('../index');

        expect(getRandomValues).not.toHaveBeenCalled();
      } finally {
        getRandomValues.mockRestore();
      }
    });
  });
});

describe('ObservabilityScope without a span', () => {
  it('writes logs through the tracer in a scope the sampler skips', async () => {
    const tracer = collectingTracer();
    const { startScope } = ObservabilityScope({
      tracer,
      sampler: neverSample,
    });

    await startScope(spanDefinition('test.skipped'), (scope) => {
      scope.log(LogEvent.info('test.skipped', { body: 'still written' }));
      return Promise.resolve();
    });

    expect(tracer.spans).toEqual([]);
    expect(tracer.logs).toMatchObject([
      { name: 'test.skipped', data: { body: 'still written' } },
    ]);
  });
});

describe('ObservabilityScope with recordIf', () => {
  const poll = spanDefinition('test.poll');
  const recordIfAny = (result: { items: string[] }) => result.items.length > 0;

  const givenScope = () => {
    let now = 100;
    const tracer = collectingTracer({ clock: { now: () => now } });
    const { startScope } = ObservabilityScope({ tracer });
    return {
      tracer,
      startScope,
      advance: (ms: number) => {
        now += ms;
      },
    };
  };

  it('records no span when the check on the result fails, and returns the result', async () => {
    const { tracer, startScope } = givenScope();

    const result = await startScope(
      poll,
      (scope) => {
        scope.setAttributes({ 'test.items': 0 });
        return Promise.resolve({ items: [] });
      },
      { recordIf: recordIfAny },
    );

    expect(result).toEqual({ items: [] });
    expect(tracer.spans).toEqual([]);
  });

  it("records the span with the tracer's clock reading taken at the start when the check passes", async () => {
    const { tracer, startScope, advance } = givenScope();

    await startScope(
      poll,
      (scope) => {
        advance(30);
        scope.setAttributes({ 'test.items': 1 });
        return Promise.resolve({ items: ['a'] });
      },
      { recordIf: recordIfAny, attributes: { 'test.source': 'store' } },
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.poll')
      .hasAttributes({
        'almanac.scope.main': true,
        'test.source': 'store',
        'test.items': 1,
      });
    expect(tracer.spans[0]!.startOptions.startTime).toBe(100);
  });

  it('records the span with status Error and rethrows when the function throws', async () => {
    const { tracer, startScope } = givenScope();
    const failure = new Error('fetch failed');

    await expect(
      startScope(poll, () => Promise.reject(failure), {
        recordIf: recordIfAny,
      }),
    ).rejects.toBe(failure);

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.poll')
      .hasError(failure);
    expect(tracer.spans[0]!.startOptions.startTime).toBe(100);
  });

  it('records the span with status Error and rethrows when the function throws synchronously', async () => {
    const { tracer, startScope } = givenScope();
    const failure = new Error('sync failure');

    await expect(
      startScope(
        poll,
        () => {
          throw failure;
        },
        { recordIf: recordIfAny },
      ),
    ).rejects.toBe(failure);

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.poll')
      .hasError(failure);
    expect(tracer.spans[0]!.startOptions.startTime).toBe(100);
  });

  it('starts child scopes as roots', async () => {
    const { tracer, startScope } = givenScope();

    await startScope(
      poll,
      async (scope) => {
        await scope.scope(spanDefinition('test.child'), () =>
          Promise.resolve(),
        );
        return { items: ['a'] };
      },
      { recordIf: recordIfAny },
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.child')
      .hasNoParent();
    const pollSpan = tracer.spans.find(({ name }) => name === 'test.poll')!;
    const child = tracer.spans.find(({ name }) => name === 'test.child')!;
    expect(child.ownContext.traceId).not.toBe(pollSpan.ownContext.traceId);
  });

  it('gives child scopes of a recordIf scope their own main span', async () => {
    const { tracer, startScope } = givenScope();

    await startScope(
      poll,
      async (scope) => {
        await scope.scope(spanDefinition('test.child'), (child) => {
          child.setAttributes({ 'test.main': 'kept' }, { target: 'mainSpan' });
          return Promise.resolve();
        });
        return { items: [] };
      },
      { recordIf: recordIfAny },
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.child')
      .hasAttributes({
        'almanac.scope.main': true,
        'test.main': 'kept',
      });
  });

  it('writes logs straight away, whether or not the span is recorded', async () => {
    const tracer = collectingTracer();
    const logs: AnyLogEvent[] = [];
    const { startScope } = ObservabilityScope({
      tracer,
      logger: (log) => logs.push(log),
    });

    const fetch = (items: string[]) =>
      startScope(
        poll,
        (scope) => {
          scope.log(
            LogEvent.info('test.poll', { body: `fetched ${items.length}` }),
          );
          expect(logs).toHaveLength(1);
          logs.length = 0;
          return Promise.resolve({ items });
        },
        { recordIf: recordIfAny },
      );

    await fetch([]);
    await fetch(['a']);

    expect(logs).toEqual([]);
    expect(tracer.spans).toHaveLength(1);
  });

  it("writes logs through the tracer when the scope has no logger, even if the span isn't recorded", async () => {
    const tracer = collectingTracer();
    const { startScope } = ObservabilityScope({ tracer });

    await startScope(
      poll,
      (scope) => {
        scope.log(LogEvent.info('test.poll', { body: 'fetching' }));
        expect(tracer.logs).toHaveLength(1);
        return Promise.resolve({ items: [] });
      },
      { recordIf: recordIfAny },
    );

    expect(tracer.spans).toEqual([]);
    expect(tracer.logs).toMatchObject([
      { name: 'test.poll', data: { body: 'fetching' } },
    ]);
  });

  it('adds links made inside the function to the recorded span', async () => {
    const { tracer, startScope } = givenScope();
    const link = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) };

    await startScope(
      poll,
      (scope) => {
        scope.addLink(link);
        return Promise.resolve({ items: ['a'] });
      },
      { recordIf: recordIfAny },
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.poll')
      .hasLinks([link]);
  });

  it('keeps an explicit parent on a child scope of a recordIf scope in propagate mode', async () => {
    const tracer = collectingTracer();
    const { startScope } = ObservabilityScope({
      tracer,
      propagation: 'propagate',
    });
    const parent = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) };

    await startScope(
      poll,
      async (scope) => {
        await scope.scope(
          spanDefinition('test.child'),
          () => Promise.resolve(),
          { parent },
        );
        return { items: [] };
      },
      { recordIf: recordIfAny },
    );

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.child')
      .hasParent(parent)
      .hasLinks([]);
  });

  it('passes the function result to the check', () => {
    const { startScope } = givenScope();

    expectTypeOf(startScope<{ items: string[] }>)
      .parameter(2)
      .exclude<undefined>()
      .toHaveProperty('recordIf')
      .toEqualTypeOf<((result: { items: string[] }) => boolean) | undefined>();
  });
});

describe('ObservabilityScope connecting a trace', () => {
  const operation = spanDefinition('test.operation');
  const upstream = { traceId: 'trace-a', spanId: 'span-a' };
  const existingLink = { traceId: 'trace-b', spanId: 'span-b' };

  for (const propagation of ['links', 'propagate', undefined] as const) {
    it(`starts a root scope with rootContext as its parent in a new trace, with no parent and no link to it, with ${propagation ?? 'no'} propagation`, async () => {
      const tracer = collectingTracer();
      const { startScope } = ObservabilityScope({ tracer, propagation });

      await startScope(operation, () => Promise.resolve(), {
        parent: rootContext,
        links: [existingLink],
      });

      const [span] = tracer.spans;
      expect(span!.startOptions.parent).toBeUndefined();
      expect(span!.startOptions.links).toEqual([existingLink]);
      expect(span!.startOptions.propagation).toBe('links');
    });
  }

  it('turns the parent of a root scope into a link in links mode', async () => {
    const tracer = collectingTracer();
    const { startScope } = ObservabilityScope({ tracer, propagation: 'links' });

    await startScope(operation, () => Promise.resolve(), {
      parent: upstream,
      links: [existingLink],
    });

    const [span] = tracer.spans;
    expect(span!.startOptions.parent).toBeUndefined();
    expect(span!.startOptions.links).toEqual([existingLink, upstream]);
  });

  it('starts a child scope with rootContext as its parent in a new trace with no parent', async () => {
    const tracer = collectingTracer();
    const { startScope } = ObservabilityScope({ tracer });
    const child = spanDefinition('test.child');

    await startScope(operation, async (scope) => {
      await scope.scope(child, () => Promise.resolve(), {
        parent: rootContext,
        links: [existingLink],
      });
    });

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.child')
      .hasNoParent()
      .hasLinks([existingLink])
      .hasPropagation('links');
  });

  it('turns an explicit parent on a child scope into a link in links mode', async () => {
    const tracer = collectingTracer();
    const { startScope } = ObservabilityScope({ tracer, propagation: 'links' });
    const child = spanDefinition('test.child');

    await startScope(operation, async (scope) => {
      await scope.scope(child, () => Promise.resolve(), {
        parent: upstream,
        links: [existingLink],
      });
    });

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('test.child')
      .hasNoParent()
      .hasLinks([existingLink, upstream]);
  });

  it('keeps the parent of a root scope in propagate mode', async () => {
    const tracer = collectingTracer();
    const { startScope } = ObservabilityScope({
      tracer,
      propagation: 'propagate',
    });

    await startScope(operation, () => Promise.resolve(), {
      parent: upstream,
      links: [existingLink],
    });

    const [span] = tracer.spans;
    expect(span!.startOptions.parent).toEqual(upstream);
    expect(span!.startOptions.links).toEqual([existingLink]);
  });

  it('keeps the parent of a root scope when no mode is set', async () => {
    const tracer = collectingTracer();
    const { startScope } = ObservabilityScope({ tracer });

    await startScope(operation, () => Promise.resolve(), { parent: upstream });

    const [span] = tracer.spans;
    expect(span!.startOptions.parent).toEqual(upstream);
    expect(span!.startOptions.links ?? []).toEqual([]);
  });

  it('turns the parent of a recordIf scope into a link in links mode', async () => {
    const tracer = collectingTracer();
    const { startScope } = ObservabilityScope({ tracer, propagation: 'links' });

    await startScope(operation, () => Promise.resolve(true), {
      parent: upstream,
      recordIf: (recorded) => recorded,
    });

    const [span] = tracer.spans;
    expect(span!.startOptions.parent).toBeUndefined();
    expect(span!.startOptions.links).toEqual([upstream]);
  });

  it("keeps a child scope under its scope's span in links mode, with no link", async () => {
    const tracer = collectingTracer();
    const { startScope } = ObservabilityScope({ tracer, propagation: 'links' });

    await startScope(operation, (scope) =>
      scope.scope(spanDefinition('test.child'), () => Promise.resolve()),
    );

    const root = tracer.spans.find(({ name }) => name === 'test.operation')!;
    const child = tracer.spans.find(({ name }) => name === 'test.child')!;
    expect(child.startOptions.parent).toEqual(root.ownContext);
    expect(child.startOptions.links ?? []).toEqual([]);
  });
});
