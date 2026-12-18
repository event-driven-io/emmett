import { Scheduler } from '@event-driven-io/emmett';
import {
  assertThatSpans,
  collectingMeter,
  collectingTracer,
  LogEvent,
} from '@event-driven-io/almanac';
import type {
  AnyRecordedMessageMetadata,
  ReadEventMetadataWithGlobalPosition,
} from '@event-driven-io/emmett';
import type { EventStoreDBClient } from '@eventstore/db-client';
import { describe, it } from 'vitest';
import { eventStoreDBEventStoreConsumer } from './eventStoreDBEventStoreConsumer';

const makeMessage = (
  type: string,
  metadata: Partial<ReadEventMetadataWithGlobalPosition> = {},
) => ({
  type,
  kind: 'Event' as const,
  schemaVersion: 1 as const,
  data: {},
  metadata: {
    globalPosition: 1n,
    ...metadata,
  } as AnyRecordedMessageMetadata,
});

describe('EventStoreDB consumer observability', () => {
  it('passes consumer observability to processors registered from it', async () => {
    const tracer = collectingTracer();
    const meter = collectingMeter();
    await using consumer = eventStoreDBEventStoreConsumer({
      scheduler: Scheduler.fixed(),
      client: {} as EventStoreDBClient,
      observability: { tracer, meter },
    });
    const processor = consumer.reactor({
      processorId: 'test',
      checkpoints: 'DISABLED',
      eachMessage: () => Promise.resolve(),
    });

    await processor.start({});
    await processor.handle([makeMessage('OrderPlaced')], {});
    await processor.close({});

    assertThatSpans(tracer.spans).hasSingleSpanNamed(
      'emmett.processor.handle test',
    );
  });

  it('lets processor observability override consumer observability', async () => {
    const consumerTracer = collectingTracer();
    const processorTracer = collectingTracer();
    const meter = collectingMeter();
    await using consumer = eventStoreDBEventStoreConsumer({
      scheduler: Scheduler.fixed(),
      client: {} as EventStoreDBClient,
      observability: { tracer: consumerTracer, meter },
    });
    const processor = consumer.reactor({
      processorId: 'test',
      checkpoints: 'DISABLED',
      eachMessage: () => Promise.resolve(),
      observability: { tracer: processorTracer, meter },
    });

    await processor.start({});
    await processor.handle([makeMessage('OrderPlaced')], {});
    await processor.close({});

    assertThatSpans(processorTracer.spans).hasSingleSpanNamed(
      'emmett.processor.handle test',
    );
    assertThatSpans(consumerTracer.spans)
      .haveSpansNamed('emmett.processor.handle test')
      .hasCount(0);
  });

  it('keeps logging disabled by default', async () => {
    await using consumer = eventStoreDBEventStoreConsumer({
      scheduler: Scheduler.fixed(),
      client: {} as EventStoreDBClient,
    });
    const processor = consumer.reactor({
      processorId: 'test',
      checkpoints: 'DISABLED',
      eachMessage: (_, context) => {
        context.observabilityScope.log(
          LogEvent.info('test.not_exported', { body: 'not exported' }),
        );
      },
    });

    await processor.start({});
    await processor.handle([makeMessage('OrderPlaced')], {});
    await processor.close({});
  });
});
