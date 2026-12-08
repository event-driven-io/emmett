import { spanDefinition } from '@event-driven-io/almanac';
import {
  inMemoryOtelTracing,
  otelAssertions,
  type InMemoryOtelTracing,
} from '@event-driven-io/almanac/otel';
import {
  currentDefaultObservability,
  mergeWithDefaultObservability,
  ObservabilityScope,
  setupEmmettObservability,
  type EmmettObservabilityConfig,
  type ScopeObservability,
} from '@event-driven-io/emmett';
import {
  EmmettInstrumentation,
  otelTracer,
} from '@event-driven-io/emmett/otel';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';

describe('EmmettInstrumentation integration', () => {
  let globalTracing: InMemoryOtelTracing;

  beforeAll(() => {
    globalTracing = inMemoryOtelTracing();
  });

  beforeEach(() => {
    globalTracing.reset();
    setupEmmettObservability(undefined);
  });

  afterEach(() => {
    setupEmmettObservability(undefined);
  });

  afterAll(() => globalTracing.shutdown());

  it('publishes a working observability that emits a real span through the merge chain', async () => {
    new EmmettInstrumentation();

    const observability = mergeWithDefaultObservability(undefined, undefined);
    const scope = ObservabilityScope(observability as ScopeObservability);

    await scope.startScope(spanDefinition('emmett.command.handle'), (s) => {
      s.setAttributes({ 'emmett.command.type': 'AddProductItem' });
      return Promise.resolve();
    });

    otelAssertions
      .spans(globalTracing.spans())
      .hasSingleSpanNamed('emmett.command.handle')
      .isMainScope('emmett')
      .hasAttribute('emmett.command.type', 'AddProductItem');
  });

  it('routes spans to an injected tracer provider instead of the global one', async () => {
    const injected = inMemoryOtelTracing({ global: false });

    const instrumentation = new EmmettInstrumentation();
    instrumentation.setTracerProvider(injected.provider);

    const observability = mergeWithDefaultObservability(undefined, undefined);
    const scope = ObservabilityScope(observability as ScopeObservability);

    await scope.startScope(spanDefinition('emmett.command.handle'), () =>
      Promise.resolve(),
    );

    otelAssertions
      .spans(injected.spans())
      .hasSingleSpanNamed('emmett.command.handle')
      .isMainScope('emmett');
    otelAssertions.spans(globalTracing.spans()).haveNoSpans();

    await injected.shutdown();
  });

  it('restores the prior observability on disable and routes spans back through it', async () => {
    const priorTracing = inMemoryOtelTracing({ global: false });
    const prior: EmmettObservabilityConfig = {
      tracer: otelTracer('prior', {
        tracer: priorTracing.provider.getTracer('prior'),
      }),
      attributePrefix: 'emmett',
    };
    setupEmmettObservability(prior);

    const instrumentation = new EmmettInstrumentation();
    expect(currentDefaultObservability()).not.toBe(prior);

    instrumentation.disable();
    expect(currentDefaultObservability()).toBe(prior);

    const scope = ObservabilityScope(
      currentDefaultObservability() as ScopeObservability,
    );
    await scope.startScope(spanDefinition('emmett.command.handle'), () =>
      Promise.resolve(),
    );

    otelAssertions
      .spans(priorTracing.spans())
      .hasSingleSpanNamed('emmett.command.handle')
      .isMainScope('emmett');
    otelAssertions.spans(globalTracing.spans()).haveNoSpans();

    await priorTracing.shutdown();
  });
});
