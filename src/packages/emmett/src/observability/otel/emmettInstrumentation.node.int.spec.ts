import { spanDefinition } from '@event-driven-io/almanac';
import {
  inMemoryOtelTracing,
  otelAssertions,
  resetOtelGlobals,
} from '@event-driven-io/almanac/otel';
import {
  mergeWithDefaultObservability,
  observability,
  ObservabilityScope,
  setupEmmettObservability,
  type ScopeObservability,
} from '@event-driven-io/emmett';
import { EmmettInstrumentation } from '@event-driven-io/emmett/otel';
import { otel } from '@event-driven-io/emmett/otel-node';
import { NodeSDK } from '@opentelemetry/sdk-node';
import {
  afterEach,
  beforeEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

describe('EmmettInstrumentation with NodeSDK', () => {
  beforeAll(() => {
    resetOtelGlobals();
  });

  const tracing = inMemoryOtelTracing({ global: false });
  let sdk: NodeSDK | undefined;

  beforeEach(() => {
    tracing.reset();
    setupEmmettObservability(undefined);
  });

  afterEach(async () => {
    await sdk?.shutdown();
    sdk = undefined;
    setupEmmettObservability(undefined);
  });

  it('emits a real span when registered in a NodeSDK instrumentations array', async () => {
    sdk = new NodeSDK({
      spanProcessors: [tracing.spanProcessor],
      instrumentations: [new EmmettInstrumentation()],
    });

    sdk.start();

    const merged = mergeWithDefaultObservability(undefined, undefined);
    const scope = ObservabilityScope(merged as ScopeObservability);
    await scope.startScope(spanDefinition('emmett.command.handle'), (s) => {
      s.setAttributes({ 'emmett.command.type': 'AddProductItem' });
      return Promise.resolve();
    });

    // NodeSDK's span processor exports asynchronously, so flush before asserting.
    await tracing.spanProcessor.forceFlush();

    otelAssertions
      .spans(tracing.spans())
      .hasSingleSpanNamed('emmett.command.handle')
      .isMainScope('emmett')
      .hasAttribute('emmett.command.type', 'AddProductItem');
  });

  it('builds working observability from an injected SDK via @event-driven-io/emmett/otel-node', () => {
    const injectedSdk = {
      start: vi.fn<() => void>(),
      shutdown: vi.fn<() => void>(),
    };

    const configured = observability(otel({ sdk: injectedSdk }));

    expect(configured.tracer).toBeDefined();
    expect(injectedSdk.start).toHaveBeenCalledOnce();
  });
});
