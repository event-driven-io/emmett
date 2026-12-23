import { trace } from '@opentelemetry/api';
import {
  inMemoryOtelTracing,
  otelAssertions,
  otelTracer,
  type InMemoryOtelTracing,
} from '@event-driven-io/almanac/otel';
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import { EmmettAttributes, EmmettSpans } from '../observability';
import { ProcessorCheckpoint, reactor } from '../processors';
import { assertEqual, assertTrue } from '../testing';
import type {
  AnyRecordedMessageMetadata,
  Message,
  RecordedMessage,
} from '../typing';
import { Clock, type FixedClock } from '../utils/clock';
import { Scheduler, type FixedScheduler } from '../utils/scheduler';
import { consumer, type MessageConsumerUntilCondition } from './consumers';
import type { MessageSource } from './messageSources/messageSource';
import { pollingMessageSource } from './messageSources/pollingMessageSource';

type ReadableSpan = ReturnType<InMemoryOtelTracing['spans']>[number];

let clock: FixedClock;
let scheduler: FixedScheduler;

const A = EmmettAttributes;
const S = EmmettSpans;

const messageAt = (checkpoint: string): RecordedMessage =>
  ({
    type: 'Tested',
    data: {},
    metadata: {
      checkpoint: ProcessorCheckpoint(checkpoint),
      messageId: `msg-${checkpoint}`,
    },
  }) as unknown as RecordedMessage;

const messagesUpTo = (count: number) =>
  Array.from({ length: count }, (_, index) => messageAt(String(index + 1)));

const pollingSource = (
  fetches: RecordedMessage[][],
  options?: { pullingFrequencyInMs?: number },
) => {
  let fetch = 0;
  return pollingMessageSource({
    readBatch: () => {
      const messages = fetches[fetch] ?? [];
      fetch++;
      return {
        messages,
        currentCheckpoint: null,
        areMessagesLeft: fetch < fetches.length,
      };
    },
    readLastMessageCheckpoint: () => null,
    pullingFrequencyInMs: options?.pullingFrequencyInMs ?? 1,
    scheduler,
  });
};

const inMilliseconds = ([seconds, nanoseconds]: [number, number]) =>
  seconds * 1_000 + nanoseconds / 1_000_000;

const startOf = (span: ReadableSpan) => inMilliseconds(span.startTime);
const endOf = (span: ReadableSpan) => inMilliseconds(span.endTime);

const named = (spans: ReadableSpan[], name: string) =>
  spans.filter((span) => span.name === name);

const finishingSource = (
  messages: RecordedMessage[],
  options: { waitInMs: number },
): MessageSource<Message, AnyRecordedMessageMetadata> => ({
  read: async function* () {
    clock.advanceBy(options.waitInMs);
    await Promise.resolve();
    yield* messages;
    clock.advanceBy(options.waitInMs);
  },
  readLastMessageCheckpoint: () => Promise.resolve(null),
  close: () => Promise.resolve(),
});

const consumeWith = async (options: {
  startedInside?: (start: () => Promise<void>) => Promise<void>;
  source: MessageSource<Message, AnyRecordedMessageMetadata>;
  until?: MessageConsumerUntilCondition;
  handlingTimeInMs?: number;
  pollTracing?: 'active' | 'verbose';
}) => {
  const tracer = otelTracer('emmett-consumer-test', { clock });
  const messageConsumer = consumer({
    source: options.source,
    processors: [
      reactor<Message>({
        processorId: 'cart-summary',
        eachMessage: () => {
          clock.advanceBy(options.handlingTimeInMs ?? 0);
        },
        observability: { tracer },
      }),
    ],
    until: options.until,
    clock,
    scheduler,
    observability: { tracer, pollTracing: options.pollTracing ?? 'verbose' },
    reactorFactory: () => {
      throw new Error('Not used');
    },
    projectorFactory: () => {
      throw new Error('Not used');
    },
    workflowProcessorFactory: () => {
      throw new Error('Not used');
    },
  });

  const start = () => messageConsumer.start();
  const consuming = options.startedInside
    ? options.startedInside(start)
    : start();
  await scheduler.advanceBy(1_000);
  await consuming;
};

describe('consumer with OTel', () => {
  let tracing: InMemoryOtelTracing;

  beforeAll(() => {
    tracing = inMemoryOtelTracing();
  });

  beforeEach(() => {
    tracing.reset();
    clock = Clock.fixed(1_000_000);
    scheduler = Scheduler.fixed(clock);
  });

  afterAll(() => tracing.shutdown());

  it('records the read span from the start of the read to its end', async () => {
    await consumeWith({
      source: finishingSource(messagesUpTo(7), { waitInMs: 25 }),
    });

    const spans = tracing.spans();
    const read = named(spans, S.consumer.read.operation)[0]!;

    otelAssertions
      .spans(spans)
      .hasSingleSpanNamed(S.consumer.read.operation)
      .hasAttributes({
        [A.consumer.read.message.count]: 7,
        [A.consumer.read.end]: 'completed',
        'emmett.consumer.read.duration': undefined,
      });
    assertEqual(50, endOf(read) - startOf(read));
  });

  it('ends the poll span when the fetch returns, before the batch is handled, and keeps the deliver span out of it', async () => {
    await consumeWith({
      source: pollingSource([messagesUpTo(3)]),
      until: { noMessagesLeft: true },
      handlingTimeInMs: 50,
    });

    const spans = tracing.spans();
    const poll = named(spans, S.consumer.poll.operation)[0]!;
    const deliver = named(
      spans,
      `${S.consumer.deliver.operation} cart-summary`,
    )[0]!;

    assertEqual(3, poll.attributes[A.consumer.poll.message.count]);
    assertTrue(endOf(poll) <= startOf(deliver));
    assertEqual(0, endOf(poll) - startOf(poll));
    otelAssertions
      .spans(spans)
      .hasSingleSpanNamed(`${S.consumer.deliver.operation} cart-summary`)
      .hasNoParent();
  });

  it('leaves the pause between fetches outside the poll spans', async () => {
    await consumeWith({
      source: pollingSource([[], [messageAt('1')]], {
        pullingFrequencyInMs: 100,
      }),
      until: { noMessagesLeft: true },
    });

    const [firstPoll, secondPoll] = named(
      tracing.spans(),
      S.consumer.poll.operation,
    );

    assertEqual(100, startOf(secondPoll!) - endOf(firstPoll!));
  });

  it('keeps the poll and deliver spans out of the trace of the caller that started the consumer', async () => {
    await consumeWith({
      source: pollingSource([messagesUpTo(1)]),
      until: { noMessagesLeft: true },
      startedInside: (start) =>
        trace
          .getTracer('caller')
          .startActiveSpan('caller.bootstrap', async (span) => {
            await start();
            span.end();
          }),
    });

    const spans = tracing.spans();
    otelAssertions
      .spans(spans)
      .hasSingleSpanNamed(S.consumer.read.operation)
      .hasNoParent();
    otelAssertions
      .spans(spans)
      .hasSingleSpanNamed(`${S.consumer.deliver.operation} cart-summary`)
      .hasNoParent();
    const polls = named(spans, S.consumer.poll.operation);
    assertTrue(polls.length > 0);
    assertEqual(
      0,
      polls.filter((poll) => poll.parentSpanContext !== undefined).length,
    );
  });

  it('starts the poll span before a slow fetch that returns messages with pollTracing active', async () => {
    let fetches = 0;
    await consumeWith({
      source: pollingMessageSource({
        readBatch: () => {
          fetches++;
          if (fetches > 1)
            return {
              messages: [],
              currentCheckpoint: null,
              areMessagesLeft: false,
            };
          clock.advanceBy(30);
          return {
            messages: [messageAt('1')],
            currentCheckpoint: null,
            areMessagesLeft: false,
          };
        },
        readLastMessageCheckpoint: () => null,
        pullingFrequencyInMs: 1,
        scheduler,
      }),
      until: { noMessagesLeft: true },
      pollTracing: 'active',
    });

    const [poll] = named(tracing.spans(), S.consumer.poll.operation);
    assertEqual(30, endOf(poll!) - startOf(poll!));
  });
});
