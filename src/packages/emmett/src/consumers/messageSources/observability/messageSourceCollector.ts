import {
  LogEvent,
  MessagingAttributes,
  ObservabilityScope,
  rootContext,
} from '@event-driven-io/almanac';
import {
  EmmettAttributes,
  EmmettMetrics,
  EmmettSpans,
  MessagingSystemName,
} from '../../../observability';
import { failureAttributes } from '../../../observability/failures';
import { messageSourceAttributes } from '../../../observability/messageSourceAttributes';
import { asyncAwaiter } from '../../../utils';
import type { ConsumerReadEnd } from '../../consumerReadRetry';
import type { ResolvedConsumerObservability } from '../../observability/consumerCollector';
import type { MessageSource } from '../messageSource';

/**
 * Bound consumer and source metadata attached to poll, read, and retry telemetry.
 */
export type MessageSourceContext = {
  consumerId: string;
  messageSource?: Pick<MessageSource, 'name' | 'partition'> | undefined;
  processorCount: () => number;
};

/**
 * Handle for closing an open read span once a read attempt finishes.
 */
export type MessageSourceReadTrace = {
  end: (read: {
    end: ConsumerReadEnd;
    messages: number;
    error?: unknown;
  }) => void;
};

/**
 * Collector recording poll, read, and read-retry telemetry for a {@link MessageSource}.
 */
export type MessageSourceCollector = ReturnType<typeof messageSourceCollector>;

/**
 * Creates a telemetry collector bound to one message source and consumer.
 *
 * @param observability Resolved observability dependencies.
 * @param context Consumer identity, source origin, and active processor count.
 * @returns Collector methods for tracing polls, read lifetimes, and read retries.
 */
export const messageSourceCollector = (
  observability: ResolvedConsumerObservability,
  context: MessageSourceContext,
) => {
  const { startScope } = ObservabilityScope({
    ...observability,
    attributePrefix: 'emmett',
  });
  const A = EmmettAttributes;
  const M = MessagingAttributes;
  const pollDuration = observability.meter.duration(
    EmmettMetrics.consumer.poll.duration,
  );

  const pollAttributes = {
    [A.consumer.id]: context.consumerId,
    [M.system.name]: MessagingSystemName,
    [M.operation.name]: 'poll',
    [M.operation.type]: 'receive',
    [M.client.id]: context.consumerId,
    ...messageSourceAttributes(context.messageSource),
  };

  return {
    tracePoll: async <Result extends { messages: readonly unknown[] }>(
      fetch: () => Promise<Result>,
    ): Promise<Result> => {
      const timer = pollDuration.startTimer();
      let failure: { error: unknown } | undefined;
      try {
        if (observability.pollTracing === 'off') return await fetch();

        const processorCount = context.processorCount();
        return await startScope(
          EmmettSpans.consumer.poll,
          async (scope) => {
            const result = await fetch();
            const messageCount = result.messages.length;
            scope.setAttributes({
              [A.consumer.poll.message.count]: messageCount,
              [A.consumer.processor.count]: processorCount,
              [M.batch.messageCount]: messageCount,
              ...(messageCount === 0 ? { [A.consumer.poll.empty]: true } : {}),
            });
            return result;
          },
          {
            propagation: 'links',
            attributes: pollAttributes,
            recordIf:
              observability.pollTracing === 'active'
                ? (result) => result.messages.length > 0
                : undefined,
          },
        );
      } catch (error) {
        failure = { error };
        throw error;
      } finally {
        timer.stop(failureAttributes(failure));
      }
    },

    traceRead: (from: string): MessageSourceReadTrace => {
      const ended =
        asyncAwaiter<Parameters<MessageSourceReadTrace['end']>[0]>();
      void startScope(
        EmmettSpans.consumer.read,
        async (scope) => {
          const read = await ended.wait;
          scope.setAttributes({
            [A.consumer.read.end]: read.end,
            [A.consumer.read.message.count]: read.messages,
          });
          if (read.error !== undefined)
            scope.setStatus({ code: 'error', error: read.error });
        },
        {
          parent: rootContext,
          attributes: {
            [A.consumer.id]: context.consumerId,
            [A.consumer.processor.count]: context.processorCount(),
            [A.consumer.read.from]: from,
          },
        },
      );
      return { end: ended.resolve };
    },

    logReadRetry: (error: unknown, attempt: number): void => {
      void startScope(
        EmmettSpans.consumer.readRetry,
        (retryScope) => {
          retryScope.log(
            LogEvent.warn(`${EmmettSpans.consumer.read.operation}.retry`, {
              body: 'Consumer retrying: read failed',
              error,
              attributes: {
                [A.consumer.id]: context.consumerId,
                [A.consumer.retry.attempt]: attempt,
              },
            }),
          );
          return Promise.resolve();
        },
        {
          attributes: {
            [A.consumer.id]: context.consumerId,
            [A.consumer.processor.count]: context.processorCount(),
          },
        },
      );
    },
  };
};
