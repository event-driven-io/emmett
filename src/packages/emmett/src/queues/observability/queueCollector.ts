import {
  defaultObservabilityContextGenerator,
  isNoopTracer,
  MessagingAttributes,
  noopLogger,
  noopMeter,
  noopTracer,
  ObservabilityScope,
  type AttributeTarget,
  type Logger,
  type Meter,
  type ObservableGauge,
  type ObservabilityContext,
  type ObservabilityContextGenerator,
  type Tracer,
} from '@event-driven-io/almanac';
import {
  EmmettAttributes,
  EmmettMetrics,
  EmmettSpans,
  MessagingSystemName,
  withOperationAttributes,
  type EmmettObservabilityConfig,
  type OperationObservabilityOptions,
} from '../../observability';
import { mergeWithDefaultObservability } from '../../observability/defaultObservability';
import { failureAttributes } from '../../observability/failures';
import {
  messageSpanAttributes,
  messageSpanObservability,
  type ResolvedMessageSpanObservability,
} from '../../observability/messagePayloads';
import { traceContextOf } from '../../observability/messageTraceContext';
import type { AnyMessage, ClaimedQueueMessage } from '../../typing';
import type {
  PostgreSQLQueueClaimMode,
  QueueObservabilityConfig,
  QueueOrdering,
  QueueStats,
  QueueType,
} from '../types';

/**
 * Fully resolved observability dependencies for a {@link MessageQueue}.
 */
export type ResolvedQueueObservability = ResolvedMessageSpanObservability & {
  tracer: Tracer;
  meter: Meter;
  logger: Logger;
  contextGenerator: ObservabilityContextGenerator;
  attributeTarget: AttributeTarget;
  attributePrefix: 'emmett';
  spanPerAppendedMessage: boolean;
};

/**
 * Scope passed into {@link queueCollector.instrumentEnqueue} callbacks to
 * create per-message producer spans and preserve creation trace context.
 */
export type QueueEnqueueObservabilityScope = ObservabilityScope & {
  recordMessages: (
    messages: ReadonlyArray<AnyMessage & { metadata?: unknown }>,
  ) => Promise<ObservabilityContext[]>;
};

/**
 * Resolves queue observability by merging global defaults, optional parent
 * configuration, and queue-level overrides.
 *
 * @param options Queue options containing optional observability overrides.
 * @param parent Optional parent observability configuration.
 * @returns Resolved observability dependencies with noop fallbacks.
 */
export const queueObservability = (
  options: { observability?: QueueObservabilityConfig } | undefined,
  parent?: EmmettObservabilityConfig,
): ResolvedQueueObservability => {
  const observability = mergeWithDefaultObservability(
    parent,
    options?.observability,
  );

  return {
    tracer: observability?.tracer ?? noopTracer(),
    meter: observability?.meter ?? noopMeter(),
    logger: observability?.logger ?? noopLogger,
    contextGenerator:
      observability?.contextGenerator ?? defaultObservabilityContextGenerator,
    attributeTarget: observability?.attributeTarget ?? 'both',
    attributePrefix: 'emmett',
    spanPerAppendedMessage: observability?.spanPerAppendedMessage ?? true,
    ...messageSpanObservability(observability),
  };
};

/**
 * Options configuring destination naming and claim mode recorded by
 * {@link queueCollector}.
 */
export type QueueCollectorOptions = {
  /** Maps a logical queue name to the `messaging.destination.name` attribute (e.g. schema-prefixed on PostgreSQL). */
  destinationName?: (queueName: string) => string;
  /** Optional PostgreSQL claim mode recorded on `emmett.queue.claim` spans. */
  claimMode?: PostgreSQLQueueClaimMode;
};

/**
 * Registers observable `pending.count`, `in_flight.count`, and `lag.duration`
 * gauges on `meter` for `queueName`, sharing one `statsOf()` call per
 * collection cycle.
 *
 * @param meter Almanac meter to register gauges on.
 * @param queueName Logical name of the queue.
 * @param statsOf Callback fetching current queue depth and lag statistics.
 * @returns Registered {@link ObservableGauge} handles to remove on stop/close.
 */
export const observeQueueStats = (
  meter: Meter,
  queueName: string,
  statsOf: () => Promise<QueueStats>,
): ObservableGauge[] => {
  let collected: Promise<QueueStats> | undefined;
  const getOnce = () => (collected ??= statsOf());
  const attributes = { [EmmettAttributes.queue.name]: queueName };
  const QM = EmmettMetrics.queue;

  return [
    meter.observableGauge(QM.pending.count, async (result) => {
      collected = statsOf();
      const stats = await collected;
      result.observe(stats.pendingCount, attributes);
    }),
    meter.observableGauge(QM.inFlight.count, async (result) => {
      const stats = await getOnce();
      result.observe(stats.inFlightCount, attributes);
    }),
    meter.observableGauge(QM.lag.duration, async (result) => {
      const stats = await getOnce();
      result.observe(stats.lagDurationInSeconds, attributes);
    }),
  ];
};

/**
 * Creates a reusable telemetry collector for queue storage operations.
 *
 * @param observability Resolved observability dependencies.
 * @param collectorOptions Optional destination naming and claim mode overrides.
 * @returns Collector methods for instrumenting queue operations and stats.
 */
export const queueCollector = (
  observability: ResolvedQueueObservability,
  collectorOptions?: QueueCollectorOptions,
) => {
  const { startScope } = ObservabilityScope({
    ...observability,
    attributePrefix: 'emmett',
  });
  const A = EmmettAttributes;
  const M = MessagingAttributes;
  const QM = EmmettMetrics.queue;

  const destinationNameOf = (queueName: string): string =>
    collectorOptions?.destinationName
      ? collectorOptions.destinationName(queueName)
      : queueName;

  const enqueueDuration = observability.meter.duration(QM.enqueue.duration);
  const enqueueMessages = observability.meter.counter(QM.enqueue.messages);
  const enqueueMessageCount = observability.meter.histogram(
    QM.enqueue.messageCount,
  );
  const claimDuration = observability.meter.duration(QM.claim.duration);
  const claimMessages = observability.meter.counter(QM.claim.messages);
  const claimMessageCount = observability.meter.histogram(
    QM.claim.messageCount,
  );
  const ackDuration = observability.meter.duration(QM.ack.duration);
  const ackMessages = observability.meter.counter(QM.ack.messages);
  const nackDuration = observability.meter.duration(QM.nack.duration);
  const nackMessages = observability.meter.counter(QM.nack.messages);
  const leaseRenewDuration = observability.meter.duration(
    QM.lease.renew.duration,
  );
  const moveDuration = observability.meter.duration(QM.move.duration);
  const moveMessages = observability.meter.counter(QM.move.messages);

  const recordMessage = (
    scope: ObservabilityScope,
    queueName: string,
    message: AnyMessage & { metadata?: unknown },
    hasCallerScope: boolean,
  ): Promise<ObservabilityContext> => {
    const meta = message.metadata as Record<string, unknown> | undefined;
    const explicitCorrelationId =
      typeof meta?.correlationId === 'string' ? meta.correlationId : undefined;
    const baseContext = () => {
      const ctx = scope.context;
      return {
        correlationId: explicitCorrelationId ?? ctx.correlationId,
        causationId:
          typeof meta?.causationId === 'string'
            ? meta.causationId
            : ctx.causationId,
      };
    };

    const existing = traceContextOf(message);
    if (existing) return Promise.resolve({ ...baseContext(), ...existing });

    if (observability.spanPerAppendedMessage === false) {
      const { traceId, spanId } = scope.context;
      return Promise.resolve({ ...baseContext(), traceId, spanId });
    }

    if (
      !hasCallerScope &&
      isNoopTracer(observability.tracer) &&
      !observability.includeMessagePayloads &&
      observability.messageAttributes === undefined
    ) {
      return Promise.resolve({
        ...baseContext(),
        traceId: scope.context.traceId,
        spanId: observability.contextGenerator.generateSpanId(),
      });
    }

    const span = EmmettSpans.queue.message.enqueue;
    const { attributes, logFailure } = messageSpanAttributes(
      observability,
      message,
    );
    const messageId =
      typeof meta?.messageId === 'string' ? meta.messageId : undefined;
    const messageType = message.type as string;

    return scope.scope(
      span,
      (createScope) => {
        logFailure(createScope, span);
        const { traceId, spanId } = createScope.context;
        return Promise.resolve({ ...baseContext(), traceId, spanId });
      },
      {
        target: messageType,
        ...(explicitCorrelationId !== undefined
          ? { context: { correlationId: explicitCorrelationId } }
          : {}),
        attributes: {
          ...attributes,
          [M.system.name]: MessagingSystemName,
          [M.operation.name]: 'enqueue',
          [M.operation.type]: 'create',
          [M.destination.name]: destinationNameOf(queueName),
          [A.queue.name]: queueName,
          [A.message.type]: messageType,
          ...(messageId !== undefined
            ? {
                [A.message.id]: messageId,
                [M.message.id]: messageId,
              }
            : {}),
          ...(explicitCorrelationId !== undefined
            ? {
                [A.message.correlationId]: explicitCorrelationId,
                [M.message.conversationId]: explicitCorrelationId,
              }
            : {}),
        },
      },
    );
  };

  const makeEnqueueScope = (
    scope: ObservabilityScope,
    queueName: string,
    hasCallerScope: boolean,
  ): QueueEnqueueObservabilityScope => ({
    meter: scope.meter,
    setAttributes: (attrs, opts) => scope.setAttributes(attrs, opts),
    setStatus: (status, opts) => scope.setStatus(status, opts),
    scope: ((...args: Parameters<ObservabilityScope['scope']>) =>
      (
        scope.scope as (
          ...scopeArgs: Parameters<ObservabilityScope['scope']>
        ) => Promise<unknown>
      )(...args)) as ObservabilityScope['scope'],
    log: scope.log,
    addLink: (link) => scope.addLink(link),
    get context() {
      return scope.context;
    },
    recordMessages: async (messages) => {
      if (messages.length === 0) return [];
      const contexts: ObservabilityContext[] = [];
      for (const message of messages) {
        contexts.push(
          await recordMessage(scope, queueName, message, hasCallerScope),
        );
      }
      return contexts;
    },
  });

  return {
    instrumentEnqueue: async <Result>(
      queueName: string,
      messages: ReadonlyArray<AnyMessage>,
      fn: (scope: QueueEnqueueObservabilityScope) => Promise<Result>,
      options?: {
        type?: QueueType;
        observability?: OperationObservabilityOptions;
      },
    ): Promise<Result> => {
      const queueType = options?.type ?? 'queue';
      const timer = enqueueDuration.startTimer();
      let failure: { error: unknown } | undefined;
      try {
        return await startScope(
          EmmettSpans.queue.enqueue,
          async (scope) => {
            try {
              const result = await fn(
                makeEnqueueScope(
                  scope,
                  queueName,
                  options?.observability?.scope !== undefined,
                ),
              );
              enqueueMessageCount.record(messages.length, {
                [A.queue.name]: queueName,
              });
              if (messages.length > 0) {
                enqueueMessages.add(messages.length, {
                  [A.queue.name]: queueName,
                });
              }
              return result;
            } catch (error) {
              failure = { error };
              throw error;
            }
          },
          withOperationAttributes(options?.observability, {
            [A.queue.name]: queueName,
            [A.queue.type]: queueType,
            [A.queue.enqueue.message.count]: messages.length,
          }),
        );
      } finally {
        timer.stop({
          [A.queue.name]: queueName,
          ...failureAttributes(failure),
        });
      }
    },

    instrumentClaim: async (
      queueName: string,
      fn: (scope: ObservabilityScope) => Promise<ClaimedQueueMessage[]>,
      options?: {
        type?: QueueType;
        ordering?: QueueOrdering;
        claimMode?: PostgreSQLQueueClaimMode;
        consumerId?: string;
        observability?: OperationObservabilityOptions;
      },
    ): Promise<ClaimedQueueMessage[]> => {
      const queueType = options?.type ?? 'queue';
      const ordering = options?.ordering ?? 'standard';
      const claimMode = options?.claimMode ?? collectorOptions?.claimMode;
      const timer = claimDuration.startTimer();
      let failure: { error: unknown } | undefined;
      try {
        return await startScope(
          EmmettSpans.queue.claim,
          async (scope) => {
            try {
              const claimed = await fn(scope);
              scope.setAttributes({
                [A.queue.claim.message.count]: claimed.length,
                [M.batch.messageCount]: claimed.length,
              });
              claimMessageCount.record(claimed.length, {
                [A.queue.name]: queueName,
              });
              if (claimed.length > 0) {
                claimMessages.add(claimed.length, {
                  [A.queue.name]: queueName,
                });
              }
              return claimed;
            } catch (error) {
              failure = { error };
              throw error;
            }
          },
          withOperationAttributes(options?.observability, {
            [M.system.name]: MessagingSystemName,
            [M.operation.name]: 'claim',
            [M.operation.type]: 'receive',
            [M.destination.name]: destinationNameOf(queueName),
            ...(options?.consumerId !== undefined
              ? {
                  [M.client.id]: options.consumerId,
                  [A.consumer.id]: options.consumerId,
                }
              : {}),
            [A.queue.name]: queueName,
            [A.queue.type]: queueType,
            [A.queue.ordering]: ordering,
            ...(claimMode !== undefined
              ? { [A.queue.claim.mode]: claimMode }
              : {}),
          }),
        );
      } finally {
        timer.stop({
          [A.queue.name]: queueName,
          ...failureAttributes(failure),
        });
      }
    },

    instrumentAck: async (
      queueName: string,
      fn: (scope: ObservabilityScope) => Promise<number>,
      options?: {
        consumerId?: string;
        observability?: OperationObservabilityOptions;
      },
    ): Promise<number> => {
      const timer = ackDuration.startTimer();
      let failure: { error: unknown } | undefined;
      try {
        return await startScope(
          EmmettSpans.queue.ack,
          async (scope) => {
            try {
              const rowCount = await fn(scope);
              scope.setAttributes({
                [A.queue.ack.message.count]: rowCount,
                [M.batch.messageCount]: rowCount,
              });
              if (rowCount > 0) {
                ackMessages.add(rowCount, { [A.queue.name]: queueName });
              }
              return rowCount;
            } catch (error) {
              failure = { error };
              throw error;
            }
          },
          withOperationAttributes(options?.observability, {
            [M.system.name]: MessagingSystemName,
            [M.operation.name]: 'ack',
            [M.operation.type]: 'settle',
            [M.destination.name]: destinationNameOf(queueName),
            ...(options?.consumerId !== undefined
              ? {
                  [M.client.id]: options.consumerId,
                  [A.consumer.id]: options.consumerId,
                }
              : {}),
            [A.queue.name]: queueName,
          }),
        );
      } finally {
        timer.stop({
          [A.queue.name]: queueName,
          ...failureAttributes(failure),
        });
      }
    },

    instrumentNack: async (
      queueName: string,
      fn: (scope: ObservabilityScope) => Promise<number>,
      options?: {
        consumerId?: string;
        observability?: OperationObservabilityOptions;
      },
    ): Promise<number> => {
      const timer = nackDuration.startTimer();
      let failure: { error: unknown } | undefined;
      try {
        return await startScope(
          EmmettSpans.queue.nack,
          async (scope) => {
            try {
              const rowCount = await fn(scope);
              scope.setAttributes({
                [A.queue.nack.message.count]: rowCount,
                [M.batch.messageCount]: rowCount,
              });
              if (rowCount > 0) {
                nackMessages.add(rowCount, { [A.queue.name]: queueName });
              }
              return rowCount;
            } catch (error) {
              failure = { error };
              throw error;
            }
          },
          withOperationAttributes(options?.observability, {
            [M.system.name]: MessagingSystemName,
            [M.operation.name]: 'nack',
            [M.operation.type]: 'settle',
            [M.destination.name]: destinationNameOf(queueName),
            ...(options?.consumerId !== undefined
              ? {
                  [M.client.id]: options.consumerId,
                  [A.consumer.id]: options.consumerId,
                }
              : {}),
            [A.queue.name]: queueName,
          }),
        );
      } finally {
        timer.stop({
          [A.queue.name]: queueName,
          ...failureAttributes(failure),
        });
      }
    },

    instrumentRenewLease: async (
      queueName: string,
      requestedCount: number,
      fn: (scope: ObservabilityScope) => Promise<number>,
      options?: {
        observability?: OperationObservabilityOptions;
      },
    ): Promise<number> => {
      const timer = leaseRenewDuration.startTimer();
      let failure: { error: unknown } | undefined;
      try {
        return await startScope(
          EmmettSpans.queue.lease.renew,
          async (scope) => {
            try {
              const rowCount = await fn(scope);
              const result =
                requestedCount > 0 && rowCount === requestedCount
                  ? 'renewed'
                  : rowCount > 0
                    ? 'partial'
                    : 'expired';
              scope.setAttributes({
                [A.queue.lease.renew.message.count]: rowCount,
                [A.queue.lease.renew.result]: result,
              });
              return rowCount;
            } catch (error) {
              failure = { error };
              throw error;
            }
          },
          withOperationAttributes(options?.observability, {
            [A.queue.name]: queueName,
          }),
        );
      } finally {
        timer.stop({
          [A.queue.name]: queueName,
          ...failureAttributes(failure),
        });
      }
    },

    instrumentPeek: <Result>(
      queueName: string,
      fn: (scope: ObservabilityScope) => Promise<Result>,
      options?: { observability?: OperationObservabilityOptions },
    ): Promise<Result> =>
      startScope(
        EmmettSpans.queue.peek,
        fn,
        withOperationAttributes(options?.observability, {
          [A.queue.name]: queueName,
        }),
      ),

    instrumentDelete: (
      queueName: string,
      fn: (scope: ObservabilityScope) => Promise<number>,
      options?: { observability?: OperationObservabilityOptions },
    ): Promise<number> =>
      startScope(
        EmmettSpans.queue.delete,
        fn,
        withOperationAttributes(options?.observability, {
          [A.queue.name]: queueName,
        }),
      ),

    instrumentMove: async (
      fromQueue: string,
      fn: (
        scope: ObservabilityScope,
      ) => Promise<{ movedCount: number; positions: string[] }>,
      options?: { observability?: OperationObservabilityOptions },
    ): Promise<{ movedCount: number; positions: string[] }> => {
      const timer = moveDuration.startTimer();
      let failure: { error: unknown } | undefined;
      try {
        return await startScope(
          EmmettSpans.queue.move,
          async (scope) => {
            try {
              const result = await fn(scope);
              scope.setAttributes({
                [A.queue.move.message.count]: result.movedCount,
              });
              if (result.movedCount > 0) {
                moveMessages.add(result.movedCount, {
                  [A.queue.name]: fromQueue,
                });
              }
              return result;
            } catch (error) {
              failure = { error };
              throw error;
            }
          },
          withOperationAttributes(options?.observability, {
            [A.queue.name]: fromQueue,
          }),
        );
      } finally {
        timer.stop({
          [A.queue.name]: fromQueue,
          ...failureAttributes(failure),
        });
      }
    },

    observeQueueStats: (
      queueName: string,
      statsOf: () => Promise<QueueStats>,
    ): ObservableGauge[] =>
      observeQueueStats(observability.meter, queueName, statsOf),
  };
};
