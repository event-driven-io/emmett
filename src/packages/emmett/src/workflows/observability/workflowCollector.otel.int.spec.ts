import { context, ROOT_CONTEXT } from '@opentelemetry/api';
import {
  inMemoryOtelTracing,
  otelAssertions,
  otelTracer,
  type InMemoryOtelTracing,
} from '@event-driven-io/almanac/otel';
import { MessagingAttributes } from '@event-driven-io/almanac';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getInMemoryEventStore } from '../../eventStore';
import {
  EmmettAttributes,
  EmmettMetrics,
  MessagingSystemName,
} from '../../observability';
import type { Event } from '../../typing';
import { workflowCollector, workflowObservability } from './workflowCollector';

describe('workflowCollector with OTel', () => {
  const M = MessagingAttributes;
  let tracing: InMemoryOtelTracing;

  beforeAll(() => {
    tracing = inMemoryOtelTracing();
  });

  beforeEach(() => tracing.reset());

  afterAll(() => tracing.shutdown());

  it('exports workflow.handle span through the OTel provider', async () => {
    const collector = workflowCollector(
      workflowObservability({
        observability: { tracer: otelTracer('emmett-workflow-test') },
      }),
    );

    await collector.startScope(
      {
        workflowId: 'checkout-1',
        workflowType: 'GroupCheckoutWorkflow',
        inputType: 'GuestCheckedOut',
      },
      (scope) => {
        collector.recordStateRebuild(scope, 2);
        collector.recordOutputs(scope, [{ type: 'GroupCheckoutCompleted' }]);
        return Promise.resolve();
      },
    );

    const spans = tracing.spans();
    expect(spans).toHaveLength(1);

    otelAssertions
      .spans(spans)
      .hasSingleSpanNamed('emmett.workflow.handle GuestCheckedOut')
      .isMainScope('emmett')
      .hasAttributes({
        [EmmettAttributes.scope.type]: 'workflow',
        [EmmettAttributes.workflow.id]: 'checkout-1',
        [EmmettAttributes.workflow.type]: 'GroupCheckoutWorkflow',
        [EmmettAttributes.workflow.input.type]: 'GuestCheckedOut',
        [EmmettAttributes.workflow.stateRebuild.eventCount]: 2,
        [EmmettAttributes.workflow.output.count]: 1,
        [M.system.name]: MessagingSystemName,
      });
    expect(
      spans[0]!.attributes[EmmettAttributes.workflow.output.types],
    ).toStrictEqual(['GroupCheckoutCompleted']);
  });

  it('records workflow duration metric name in the resolved collector contract', () => {
    expect(EmmettMetrics.workflow.processingDuration.name).toBe(
      'emmett.workflow.processing.duration',
    );
  });

  it('exports event store append/read spans from a plugged in-memory event store', async () => {
    const store = getInMemoryEventStore({
      observability: { tracer: otelTracer('emmett-event-store-test') },
    });

    await context.with(ROOT_CONTEXT, async () => {
      await store.appendToStream('orders-1', [
        { type: 'OrderPlaced', data: { orderId: 'orders-1' } },
      ]);
      await store.readStream('orders-1');
      await store.aggregateStream<{ orders: number }, Event>('orders-1', {
        initialState: () => ({ orders: 0 }),
        evolve: (state: { orders: number }) => ({ orders: state.orders + 1 }),
      });
    });

    const spans = tracing.spans();
    expect(spans).toHaveLength(4);

    otelAssertions
      .spans(spans)
      .hasSingleSpanNamed('emmett.stream.append', { noParent: true })
      .hasAttributes({
        [EmmettAttributes.scope.main]: true,
        [EmmettAttributes.stream.operation]: 'append',
        [EmmettAttributes.stream.name]: 'orders-1',
        [EmmettAttributes.stream.append.batchSize]: 1,
        [EmmettAttributes.stream.append.status]: 'success',
        [EmmettAttributes.stream.version.after]: 1,
        [M.operation.type]: 'send',
        [M.batch.messageCount]: 1,
        [M.destination.name]: 'orders-1',
        [M.system.name]: MessagingSystemName,
      });

    otelAssertions
      .spans(spans)
      .haveSpansNamed('emmett.stream.read')
      .hasCount(2)
      .haveAttributes({
        [EmmettAttributes.stream.operation]: 'read',
        [EmmettAttributes.stream.name]: 'orders-1',
        [EmmettAttributes.stream.read.status]: 'success',
        [EmmettAttributes.stream.read.event.count]: 1,
        [EmmettAttributes.stream.read.event.types]: ['OrderPlaced'],
        [M.operation.type]: 'receive',
        [M.destination.name]: 'orders-1',
        [M.system.name]: MessagingSystemName,
      });

    otelAssertions
      .spans(spans)
      .hasSingleSpanNamed('emmett.stream.read', { noParent: true })
      .hasAttributes({
        [EmmettAttributes.scope.main]: true,
      });

    const aggregateSpan = otelAssertions
      .spans(spans)
      .hasSingleSpanNamed('emmett.stream.aggregate', { noParent: true })
      .hasAttributes({
        [EmmettAttributes.scope.main]: true,
        [EmmettAttributes.stream.operation]: 'aggregate',
        [EmmettAttributes.stream.name]: 'orders-1',
        [EmmettAttributes.stream.aggregate.status]: 'success',
        [EmmettAttributes.stream.version.after]: 1,
        [M.operation.type]: 'process',
        [M.destination.name]: 'orders-1',
        [M.system.name]: MessagingSystemName,
      });

    aggregateSpan.hasChildNamed('emmett.stream.read').hasAttributes({
      [EmmettAttributes.scope.main]: undefined,
    });
  });
});
