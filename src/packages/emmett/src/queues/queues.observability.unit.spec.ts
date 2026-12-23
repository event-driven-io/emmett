import {
  MessagingAttributes,
  ObservabilitySpec,
} from '@event-driven-io/almanac';
import { describe, it, onTestFinished } from 'vitest';
import { EmmettError, TransientError } from '../errors';
import {
  EmmettAttributes,
  EmmettMetrics,
  EmmettSpans,
  EmmettTelemetryNaming,
  MessagingSystemName,
} from '../observability';
import { assertEqual } from '../testing';
import type { Event } from '../typing';
import { Clock, Scheduler } from '../utils';
import {
  getInMemoryMessageQueue,
  inMemoryQueueConsumer,
  type MessageQueue,
} from './index';

type OrderPlaced = Event<'OrderPlaced', { total: number }>;

const orderPlaced = (total: number): OrderPlaced => ({
  type: 'OrderPlaced',
  kind: 'Event',
  data: { total },
});

const A = EmmettAttributes;
const M = MessagingAttributes;
const S = EmmettSpans;
const QM = EmmettMetrics.queue;

const given = ObservabilitySpec.for({
  naming: { ...EmmettTelemetryNaming, externalNames: ['almanac.scope.main'] },
});

describe('Queue observability', () => {
  it('emits queue spans, messaging and emmett attributes, partial ack/nack/renewLease rowCount metrics, and zero messaging.* on INTERNAL spans', async () => {
    const clock = Clock.fixed(1_700_000_000_000);

    await given((config) =>
      getInMemoryMessageQueue({ clock, observability: config }),
    )
      .when(async (queue) => {
        await queue.enqueue('orders-outbox', [
          {
            ...orderPlaced(1),
            metadata: { messageId: 'msg-1', correlationId: 'corr-1' },
          },
          {
            ...orderPlaced(2),
            metadata: { messageId: 'msg-2', correlationId: 'corr-2' },
          },
        ]);

        const claimed = await queue.claim('orders-outbox', {
          batchSize: 2,
          leaseTimeoutInMs: 30_000,
          consumerId: 'consumer-1',
        });

        await queue.renewLease('orders-outbox', [
          {
            position: claimed[0]!.message.metadata.channel.position,
            leaseToken: claimed[0]!.leaseToken,
          },
          {
            position: claimed[1]!.message.metadata.channel.position,
            leaseToken: claimed[1]!.leaseToken,
          },
        ]);

        await queue.renewLease('orders-outbox', [
          {
            position: claimed[0]!.message.metadata.channel.position,
            leaseToken: claimed[0]!.leaseToken,
          },
          {
            position: claimed[1]!.message.metadata.channel.position,
            leaseToken: 'stale-token',
          },
        ]);

        await queue.renewLease('orders-outbox', [
          {
            position: claimed[0]!.message.metadata.channel.position,
            leaseToken: 'stale-token',
          },
        ]);

        await queue.ack(
          'orders-outbox',
          [
            {
              position: claimed[0]!.message.metadata.channel.position,
              leaseToken: claimed[0]!.leaseToken,
            },
            {
              position: claimed[1]!.message.metadata.channel.position,
              leaseToken: 'stale-token',
            },
          ],
          { consumerId: 'consumer-1' },
        );

        await queue.nack(
          'orders-outbox',
          [
            {
              position: claimed[1]!.message.metadata.channel.position,
              leaseToken: claimed[1]!.leaseToken,
              delayInMs: 0,
            },
            {
              position: claimed[0]!.message.metadata.channel.position,
              leaseToken: 'stale-token',
              delayInMs: 0,
            },
          ],
          { consumerId: 'consumer-1' },
        );

        await queue.peek('orders-outbox');
        await queue.move('orders-outbox', 'archive-outbox');
        const archived = await queue.peek('archive-outbox');
        await queue.delete(
          'archive-outbox',
          archived.map((m) => m.metadata.channel.position),
        );
      })
      .then(({ spans, metrics }) => {
        spans
          .hasSingleSpanNamed(S.queue.enqueue.operation)
          .hasKind('internal')
          .hasAttributes({
            [A.queue.name]: 'orders-outbox',
            [A.queue.type]: 'queue',
            [A.queue.enqueue.message.count]: 2,
          })
          .hasNoAttributeStartingWith('messaging.');

        spans
          .haveSpansNamed(`${S.queue.message.enqueue.operation} OrderPlaced`)
          .hasCount(2)
          .haveAttributes({
            [M.system.name]: MessagingSystemName,
            [M.operation.name]: 'enqueue',
            [M.operation.type]: 'create',
            [M.destination.name]: 'orders-outbox',
            [A.queue.name]: 'orders-outbox',
            [A.message.type]: 'OrderPlaced',
          });
        spans
          .hasSingleSpanNamed(
            `${S.queue.message.enqueue.operation} OrderPlaced`,
            {
              attributes: { [A.message.id]: 'msg-1' },
            },
          )
          .hasKind('producer')
          .hasAttributes({
            [M.message.id]: 'msg-1',
            [M.message.conversationId]: 'corr-1',
            [A.message.correlationId]: 'corr-1',
          });

        spans
          .hasSingleSpanNamed(S.queue.claim.operation)
          .hasKind('client')
          .hasAttributes({
            [M.system.name]: MessagingSystemName,
            [M.operation.name]: 'claim',
            [M.operation.type]: 'receive',
            [M.destination.name]: 'orders-outbox',
            [M.batch.messageCount]: 2,
            [M.client.id]: 'consumer-1',
            [A.consumer.id]: 'consumer-1',
            [A.queue.name]: 'orders-outbox',
            [A.queue.type]: 'queue',
            [A.queue.ordering]: 'standard',
            [A.queue.claim.message.count]: 2,
          });

        spans
          .hasSingleSpanNamed(S.queue.ack.operation)
          .hasKind('client')
          .hasAttributes({
            [M.system.name]: MessagingSystemName,
            [M.operation.name]: 'ack',
            [M.operation.type]: 'settle',
            [M.destination.name]: 'orders-outbox',
            [M.batch.messageCount]: 1,
            [M.client.id]: 'consumer-1',
            [A.consumer.id]: 'consumer-1',
            [A.queue.name]: 'orders-outbox',
            [A.queue.ack.message.count]: 1,
          });

        spans
          .hasSingleSpanNamed(S.queue.nack.operation)
          .hasKind('client')
          .hasAttributes({
            [M.system.name]: MessagingSystemName,
            [M.operation.name]: 'nack',
            [M.operation.type]: 'settle',
            [M.destination.name]: 'orders-outbox',
            [M.batch.messageCount]: 1,
            [M.client.id]: 'consumer-1',
            [A.consumer.id]: 'consumer-1',
            [A.queue.name]: 'orders-outbox',
            [A.queue.nack.message.count]: 1,
          });

        spans.haveSpansNamed(S.queue.lease.renew.operation).hasCount(3);
        spans
          .hasSingleSpanNamed(S.queue.lease.renew.operation, {
            attributes: { [A.queue.lease.renew.result]: 'renewed' },
          })
          .hasKind('internal')
          .hasAttribute(A.queue.lease.renew.message.count, 2)
          .hasNoAttributeStartingWith('messaging.');
        spans
          .hasSingleSpanNamed(S.queue.lease.renew.operation, {
            attributes: { [A.queue.lease.renew.result]: 'partial' },
          })
          .hasAttribute(A.queue.lease.renew.message.count, 1)
          .hasNoAttributeStartingWith('messaging.');
        spans
          .hasSingleSpanNamed(S.queue.lease.renew.operation, {
            attributes: { [A.queue.lease.renew.result]: 'expired' },
          })
          .hasAttribute(A.queue.lease.renew.message.count, 0)
          .hasNoAttributeStartingWith('messaging.');

        spans.haveSpansNamed(S.queue.peek.operation).hasCount(2);
        spans
          .hasSingleSpanNamed(S.queue.peek.operation, {
            attributes: { [A.queue.name]: 'orders-outbox' },
          })
          .hasKind('internal')
          .hasNoAttributeStartingWith('messaging.');
        spans
          .hasSingleSpanNamed(S.queue.peek.operation, {
            attributes: { [A.queue.name]: 'archive-outbox' },
          })
          .hasKind('internal')
          .hasNoAttributeStartingWith('messaging.');
        spans
          .hasSingleSpanNamed(S.queue.move.operation)
          .hasKind('internal')
          .hasAttribute(A.queue.move.message.count, 1)
          .hasNoAttributeStartingWith('messaging.');
        spans
          .hasSingleSpanNamed(S.queue.delete.operation)
          .hasKind('internal')
          .hasNoAttributeStartingWith('messaging.');

        metrics
          .haveCounterNamed(QM.enqueue.messages.name)
          .hasValue(2)
          .hasUnit('{message}');
        metrics
          .haveHistogramNamed(QM.enqueue.messageCount.name)
          .recordedValues([2])
          .hasUnit('{message}');
        metrics
          .haveCounterNamed(QM.claim.messages.name)
          .hasValue(2)
          .hasUnit('{message}');
        metrics
          .haveHistogramNamed(QM.claim.messageCount.name)
          .recordedValues([2])
          .hasUnit('{message}');
        metrics
          .haveCounterNamed(QM.ack.messages.name)
          .hasValue(1)
          .hasUnit('{message}');
        metrics
          .haveCounterNamed(QM.nack.messages.name)
          .hasValue(1)
          .hasUnit('{message}');
        metrics
          .haveCounterNamed(QM.move.messages.name)
          .hasValue(1)
          .hasUnit('{message}');
        metrics.haveHistogramNamed(QM.enqueue.duration.name).recordedTimes(1);
        metrics.haveHistogramNamed(QM.claim.duration.name).recordedTimes(1);
        metrics.haveHistogramNamed(QM.ack.duration.name).recordedTimes(1);
        metrics.haveHistogramNamed(QM.nack.duration.name).recordedTimes(1);
        metrics
          .haveHistogramNamed(QM.lease.renew.duration.name)
          .recordedTimes(3);
        metrics.haveHistogramNamed(QM.move.duration.name).recordedTimes(1);
      });
  });

  it('preserves consumer span hierarchy and links from enqueue producer spans to consumer spans by default', async () => {
    await given((config) => ({
      queue: getInMemoryMessageQueue({ observability: config }),
      config,
    }))
      .when(async ({ queue, config }) => {
        await queue.enqueue('orders-outbox', [
          { ...orderPlaced(1), metadata: { messageId: 'e2e-1' } },
          { ...orderPlaced(2), metadata: { messageId: 'e2e-2' } },
        ]);

        await using consumer = inMemoryQueueConsumer({
          queue,
          queueName: 'orders-outbox',
          stopWhen: { noMessagesLeft: true },
          observability: { ...config, pollTracing: 'verbose' },
        });
        consumer.reactor<OrderPlaced>({
          processorId: 'order-reactor',
          eachMessage: () => {},
        });
        await consumer.start();
        return config.tracer.spans;
      })
      .then(({ spans, result: collectedSpans }) => {
        const enqueueSpan1 = collectedSpans.find(
          (s) =>
            s.name === `${S.queue.message.enqueue.operation} OrderPlaced` &&
            s.attributes?.[A.message.id] === 'e2e-1',
        )!;
        const enqueueSpan2 = collectedSpans.find(
          (s) =>
            s.name === `${S.queue.message.enqueue.operation} OrderPlaced` &&
            s.attributes?.[A.message.id] === 'e2e-2',
        )!;
        const handleSpan = collectedSpans.find(
          (s) => s.name === `${S.processor.handle.operation} order-reactor`,
        )!;

        spans
          .haveSpansNamed(S.queue.claim.operation)
          .hasCount(2)
          .haveParentSpanNamed(S.consumer.read.operation);

        spans
          .hasSingleSpanNamed(`${S.consumer.deliver.operation} order-reactor`)
          .hasNoParent();

        spans
          .hasSingleSpanNamed(`${S.processor.handle.operation} order-reactor`)
          .hasKind('consumer')
          .hasAttributes({
            [M.destination.name]: 'orders-outbox',
            [M.destination.partition.id]: undefined,
          })
          .hasLinks([
            {
              traceId: enqueueSpan1.ownContext.traceId,
              spanId: enqueueSpan1.ownContext.spanId,
            },
            {
              traceId: enqueueSpan2.ownContext.traceId,
              spanId: enqueueSpan2.ownContext.spanId,
            },
          ]);

        spans
          .hasSingleSpanNamed(
            `${S.processor.message.handle.operation} OrderPlaced`,
            { attributes: { [A.message.id]: 'e2e-1' } },
          )
          .hasKind('consumer')
          .hasLinks([
            {
              traceId: handleSpan.ownContext.traceId,
              spanId: handleSpan.ownContext.spanId,
            },
            {
              traceId: enqueueSpan1.ownContext.traceId,
              spanId: enqueueSpan1.ownContext.spanId,
            },
          ])
          .hasCreationLinks([
            {
              traceId: enqueueSpan1.ownContext.traceId,
              spanId: enqueueSpan1.ownContext.spanId,
            },
          ]);

        spans
          .hasSingleSpanNamed(S.queue.ack.operation)
          .hasParentSpanNamed(S.consumer.read.operation);
      });
  });

  it('suppresses per-message producer spans when spanPerAppendedMessage is false', async () => {
    await given((config) => ({
      queue: getInMemoryMessageQueue({
        observability: { ...config, spanPerAppendedMessage: false },
      }),
      config,
    }))
      .when(async ({ queue, config }) => {
        await queue.enqueue('orders-outbox', [orderPlaced(1), orderPlaced(2)]);

        await using consumer = inMemoryQueueConsumer({
          queue,
          queueName: 'orders-outbox',
          stopWhen: { noMessagesLeft: true },
          observability: { ...config, pollTracing: 'verbose' },
        });
        consumer.reactor<OrderPlaced>({
          processorId: 'order-reactor',
          eachMessage: () => {},
        });
        await consumer.start();
      })
      .then(({ spans }) => {
        spans
          .haveSpansNamed(`${S.queue.message.enqueue.operation} OrderPlaced`)
          .hasCount(0);
        spans.hasSingleSpanNamed(
          `${S.consumer.deliver.operation} order-reactor`,
        );
        spans
          .hasSingleSpanNamed(`${S.processor.handle.operation} order-reactor`)
          .hasKind('consumer');
        spans
          .haveSpansNamed(`${S.processor.message.handle.operation} OrderPlaced`)
          .hasCount(2);
      });
  });

  it('preserves existing creation trace context across storage and links consumer spans to it', async () => {
    const upstreamTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const upstreamSpanId = '00f067aa0ba902b7';

    await given((config) => ({
      queue: getInMemoryMessageQueue({ observability: config }),
      config,
    }))
      .when(async ({ queue, config }) => {
        await queue.enqueue('orders-outbox', [
          {
            ...orderPlaced(1),
            metadata: {
              messageId: 'forwarded-1',
              traceId: upstreamTraceId,
              spanId: upstreamSpanId,
            },
          },
        ]);

        await using consumer = inMemoryQueueConsumer({
          queue,
          queueName: 'orders-outbox',
          stopWhen: { noMessagesLeft: true },
          observability: config,
        });
        consumer.reactor<OrderPlaced>({
          processorId: 'order-reactor',
          eachMessage: () => {},
        });
        await consumer.start();
      })
      .then(({ spans }) => {
        spans
          .haveSpansNamed(`${S.queue.message.enqueue.operation} OrderPlaced`)
          .hasCount(0);
        spans
          .hasSingleSpanNamed(`${S.processor.handle.operation} order-reactor`)
          .hasKind('consumer')
          .hasLinks([{ traceId: upstreamTraceId, spanId: upstreamSpanId }]);
        spans
          .hasSingleSpanNamed(
            `${S.processor.message.handle.operation} OrderPlaced`,
          )
          .hasKind('consumer')
          .hasCreationLinks([
            { traceId: upstreamTraceId, spanId: upstreamSpanId },
          ]);
      });
  });

  it('parents message handling spans under creation trace context when propagation is propagate', async () => {
    const upstreamTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const upstreamSpanId = '00f067aa0ba902b7';

    await given((config) => ({
      queue: getInMemoryMessageQueue({ observability: config }),
      config,
    }))
      .when(async ({ queue, config }) => {
        await queue.enqueue('orders-outbox', [
          {
            ...orderPlaced(1),
            metadata: {
              messageId: 'propagated-1',
              traceId: upstreamTraceId,
              spanId: upstreamSpanId,
            },
          },
        ]);

        await using consumer = inMemoryQueueConsumer({
          queue,
          queueName: 'orders-outbox',
          stopWhen: { noMessagesLeft: true },
          observability: config,
        });
        consumer.reactor<OrderPlaced>({
          processorId: 'order-reactor',
          observability: { propagation: 'propagate' },
          eachMessage: () => {},
        });
        await consumer.start();
      })
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed(
            `${S.processor.message.handle.operation} OrderPlaced`,
          )
          .hasKind('consumer')
          .hasPropagation('propagate')
          .hasParent({ traceId: upstreamTraceId, spanId: upstreamSpanId });
      });
  });

  it('does not open duplicate phantom queue spans when instrumented queue and consumer share observability during settle retries', async () => {
    const clock = Clock.fixed(1_700_000_000_000);
    const scheduler = Scheduler.fixed(clock);
    let ackAttempt = 0;

    await given((config) => {
      const baseQueue = getInMemoryMessageQueue({
        clock,
        observability: config,
      });
      const flakyQueue: MessageQueue = {
        ...baseQueue,
        ack: (name, items, opts) => {
          ackAttempt++;
          if (ackAttempt === 1) {
            return Promise.reject(new TransientError('ack blip'));
          }
          return baseQueue.ack(name, items, opts);
        },
      };
      const consumer = inMemoryQueueConsumer({
        queue: flakyQueue,
        queueName: 'orders-outbox',
        clock,
        scheduler,
        stopWhen: { noMessagesLeft: true },
        observability: config,
      });
      onTestFinished(() => consumer.close());
      consumer.reactor<OrderPlaced>({
        processorId: 'order-reactor',
        eachMessage: () => {},
      });
      return { baseQueue, consumer };
    })
      .when(async ({ baseQueue, consumer }) => {
        await baseQueue.enqueue('orders-outbox', [orderPlaced(1)]);
        const run = consumer.start();
        await scheduler.whenPending();
        await scheduler.advanceToNext();
        await run;
      })
      .then(({ spans }) => {
        spans.haveSpansNamed(S.queue.ack.operation).hasCount(1);
        spans.logged('warn', 'emmett.queue.ack.retry');
        spans.loggedCount(0, 'error');
      });
  });

  it('does not open duplicate phantom queue spans when a non-transient claim error occurs on an instrumented queue', async () => {
    const clock = Clock.fixed(1_700_000_000_000);
    const fatalError = new EmmettError('fatal claim');

    await given((config) => {
      const baseQueue = getInMemoryMessageQueue({
        clock,
        observability: config,
      });
      const brokenQueue: MessageQueue = {
        ...baseQueue,
        claim: () => Promise.reject(fatalError),
      };
      const consumer = inMemoryQueueConsumer({
        queue: brokenQueue,
        queueName: 'orders-outbox',
        clock,
        observability: config,
      });
      onTestFinished(() => consumer.close());
      consumer.reactor({ processorId: 'order-reactor', eachMessage: () => {} });
      return consumer;
    })
      .when(async (consumer) => {
        await consumer.start();
      })
      .thenThrows(({ error, spans }) => {
        assertEqual(fatalError, error);
        spans.haveSpansNamed(S.queue.claim.operation).hasCount(0);
        spans.logged('error', 'emmett.queue.claim.exception');
      });
  });

  it('collects pending, in_flight, and lag gauges via one getStats call per cycle, issues zero getStats on hot ops, and unregisters on stop/close', async () => {
    // Given
    const clock = Clock.fixed(1_700_000_000_000);
    const scheduler = Scheduler.fixed(clock);
    await using baseQueue = getInMemoryMessageQueue({ clock });
    let getStatsCalls = 0;

    const countedQueue: MessageQueue = {
      enqueue: (...args) => baseQueue.enqueue(...args),
      claim: (...args) => baseQueue.claim(...args),
      ack: (...args) => baseQueue.ack(...args),
      nack: (...args) => baseQueue.nack(...args),
      renewLease: (...args) => baseQueue.renewLease(...args),
      peek: (...args) => baseQueue.peek(...args),
      delete: (...args) => baseQueue.delete(...args),
      move: (...args) => baseQueue.move(...args),
      getStats: (name) => {
        getStatsCalls++;
        return baseQueue.getStats(name);
      },
      close: () => baseQueue.close(),
    };

    await countedQueue.enqueue('orders-outbox', [
      orderPlaced(1),
      orderPlaced(2),
    ]);
    clock.advanceBy(12_000);
    await countedQueue.enqueue('orders-outbox', [orderPlaced(3)]);
    const claimed = await countedQueue.claim('orders-outbox', {
      batchSize: 1,
      leaseTimeoutInMs: 30_000,
    });
    await countedQueue.enqueue('orders-outbox', [orderPlaced(4)], {
      delayInMs: 60_000,
    });
    const statsCallsAfterHotOps = getStatsCalls;

    let statsCallsAfterFirstCollect = -1;
    let statsCallsAfterStopCollect = -1;
    let emptyQueueLag = -1;

    await given((config) => {
      const consumer = inMemoryQueueConsumer({
        queue: {
          ...countedQueue,
          claim: () => Promise.resolve([]),
        },
        queueName: 'orders-outbox',
        clock,
        scheduler,
        observability: config,
      });
      onTestFinished(() => consumer.close());
      consumer.reactor({ processorId: 'p1', eachMessage: () => {} });
      return consumer;
    })
      .when(async (consumer, config) => {
        void consumer.start();
        await consumer.whenStarted();

        await config.meter.collect();
        statsCallsAfterFirstCollect = getStatsCalls;

        await consumer.stop();

        await config.meter.collect();
        statsCallsAfterStopCollect = getStatsCalls;

        await baseQueue.ack('orders-outbox', [
          {
            position: claimed[0]!.message.metadata.channel.position,
            leaseToken: claimed[0]!.leaseToken,
          },
        ]);
        const emptyStats = await baseQueue.getStats('empty-queue');
        emptyQueueLag = emptyStats.lagDurationInSeconds;
      })
      .then(({ metrics }) => {
        assertEqual(0, statsCallsAfterHotOps);
        assertEqual(1, statsCallsAfterFirstCollect);
        assertEqual(1, statsCallsAfterStopCollect);
        assertEqual(0, emptyQueueLag);

        metrics
          .haveGaugeNamed(QM.pending.count.name, {
            attributes: { [A.queue.name]: 'orders-outbox' },
          })
          .recordedValues([2])
          .hasUnit('{message}');
        metrics
          .haveGaugeNamed(QM.inFlight.count.name, {
            attributes: { [A.queue.name]: 'orders-outbox' },
          })
          .recordedValues([1])
          .hasUnit('{message}');
        metrics
          .haveGaugeNamed(QM.lag.duration.name, {
            attributes: { [A.queue.name]: 'orders-outbox' },
          })
          .recordedValues([12])
          .hasUnit('s');
      });
  });
});
