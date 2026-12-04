import { assertDeepEqual } from '../testing';
import { EmmettAttributes } from '../observability';
import { projections, type ProjectionHandlerContext } from '../projections';
import type { Event, ReadEvent } from '../typing';
import { ObservabilitySpec } from '@event-driven-io/almanac';
import {
  noopTracer,
  testObservabilityContextGenerator,
  type MessageIdGenerationContext,
} from '@event-driven-io/almanac';
import { describe, expect, it } from 'vitest';
import { getInMemoryEventStore } from './inMemoryEventStore';

describe('inMemoryEventStore observability context', () => {
  it('uses the destination stream when appending the same message to different streams', async () => {
    const store = getInMemoryEventStore({
      observability: {
        contextGenerator: {
          ...testObservabilityContextGenerator({
            traceIds: 'trace',
            spanIds: 'span',
          }),
          generateMessageId: (context) =>
            `${context?.streamName}-${context?.message.type}`,
        },
      },
    });
    const event = { type: 'AccountOpened', data: {} };

    await store.appendToStream('account-1', [event]);
    await store.appendToStream('account-2', [event]);

    const firstStream = await store.readStream('account-1');
    const secondStream = await store.readStream('account-2');
    expect(firstStream.events[0]?.metadata.messageId).toBe(
      'account-1-AccountOpened',
    );
    expect(secondStream.events[0]?.metadata.messageId).toBe(
      'account-2-AccountOpened',
    );
  });

  it('generates each appended id from its stream and original message', async () => {
    type AmountRecorded = Event<
      'AmountRecorded',
      { amount: number },
      { tenant: string },
      2
    >;
    type StoredAmountRecorded = Event<
      'AmountRecorded',
      { amount: string },
      { tenant: string }
    >;
    const streamName = 'account-123';
    const firstEvent: AmountRecorded = {
      type: 'AmountRecorded',
      data: { amount: 10 },
      metadata: { tenant: 'tenant-1' },
      schemaVersion: 2,
    };
    const secondEvent: AmountRecorded = {
      type: 'AmountRecorded',
      data: { amount: 20 },
      metadata: { tenant: 'tenant-2' },
      schemaVersion: 2,
    };
    const receivedContexts: (MessageIdGenerationContext | undefined)[] = [];
    const observability = {
      contextGenerator: {
        ...testObservabilityContextGenerator({
          traceIds: 'trace',
          spanIds: 'span',
        }),
        generateMessageId: (context?: MessageIdGenerationContext) => {
          receivedContexts.push(context);
          return `${context?.streamName}-${String(context?.message.metadata?.tenant)}`;
        },
      },
    };
    const store = getInMemoryEventStore({ observability });

    await store.appendToStream<AmountRecorded, StoredAmountRecorded>(
      streamName,
      [firstEvent, secondEvent],
      {
        schema: {
          versioning: {
            downcast: (message) => ({
              ...message,
              data: { amount: String(message.data.amount) },
              metadata: { ...message.metadata, tenant: 'stored-tenant' },
              schemaVersion: 1,
            }),
          },
        },
      },
    );

    const { events } = await store.readStream(streamName);
    assertDeepEqual(
      events.map((event) => event.metadata.messageId),
      [`${streamName}-tenant-1`, `${streamName}-tenant-2`],
    );
    assertDeepEqual(receivedContexts, [
      { streamName, message: firstEvent },
      { streamName, message: secondEvent },
    ]);
  });

  it('creates individual projection scopes and preserves matching-only event delivery', async () => {
    // Given
    const handled: string[][] = [];
    await ObservabilitySpec.for()((config) =>
      getInMemoryEventStore({
        projections: projections.inline(
          ['ItemAdded', 'CartOpened'].map((type, index) => ({
            name: `projection_${index}`,
            version: 2,
            canHandle: [type],
            handle: async (
              events: ReadEvent<Event>[],
              { observabilityScope }: ProjectionHandlerContext,
            ) => {
              handled.push(events.map((event) => event.type));
              await observabilityScope.scope('app.update', () =>
                Promise.resolve(),
              );
            },
          })),
        ),
        observability: config,
      }),
    )
      .when((store) => {
        // When
        return store.appendToStream<Event>('shopping_cart-projection-spans', [
          { type: 'ItemAdded', data: {} },
          { type: 'CartOpened', data: {} },
        ]);
      })
      .then(({ spans }) => {
        // Then
        assertDeepEqual(handled, [['ItemAdded'], ['CartOpened']]);
        for (const index of [0, 1]) {
          spans
            .hasSingleSpanNamed('eventStore.inlineProjection')
            .hasChildNamed(`projection.handle.projection_${index}`)
            .hasNoError()
            .hasAttributes({
              [EmmettAttributes.projection.name]: `projection_${index}`,
              [EmmettAttributes.projection.version]: 2,
              [EmmettAttributes.projection.handlingType]: 'inline',
              [EmmettAttributes.projection.eventCount]: 1,
            })
            .hasChildNamed('app.update')
            .hasNoError();
        }
      });
  });

  it('generates persisted message ids from the configured context generator', async () => {
    const eventStore = getInMemoryEventStore({
      observability: {
        contextGenerator: testObservabilityContextGenerator({
          traceIds: 'trace',
          spanIds: 'span',
          messageIds: ['message-1', 'message-2'],
        }),
      },
    });

    await eventStore.appendToStream('shopping_cart-1', [
      {
        type: 'ProductItemAdded',
        kind: 'Event',
        data: { productId: 'product-1' },
      },
      {
        type: 'ProductItemAdded',
        kind: 'Event',
        data: { productId: 'product-2' },
      },
    ]);

    const { events } = await eventStore.readStream('shopping_cart-1');

    expect(events.map((event) => event.metadata.messageId)).toEqual([
      'message-1',
      'message-2',
    ]);
  });

  it('a direct append self-instruments the observability id set onto persisted events', async () => {
    const eventStore = getInMemoryEventStore({
      observability: {
        tracer: noopTracer(),
        contextGenerator: testObservabilityContextGenerator({
          traceIds: 'trace-1',
          spanIds: 'span-1',
          correlationIds: 'corr-1',
          messageIds: ['message-1', 'message-2'],
        }),
      },
    });

    await eventStore.appendToStream('shopping_cart-1', [
      {
        type: 'ProductItemAdded',
        kind: 'Event',
        data: { productId: 'product-1' },
      },
      {
        type: 'ProductItemAdded',
        kind: 'Event',
        data: { productId: 'product-2' },
      },
    ]);

    const { events } = await eventStore.readStream('shopping_cart-1');

    expect(
      events.map((event) => ({
        messageId: event.metadata.messageId,
        correlationId: event.metadata.correlationId,
        causationId: event.metadata.causationId,
        traceId: event.metadata.traceId,
        spanId: event.metadata.spanId,
      })),
    ).toEqual([
      {
        messageId: 'message-1',
        correlationId: 'corr-1',
        causationId: 'corr-1',
        traceId: 'trace-1',
        spanId: 'span-1',
      },
      {
        messageId: 'message-2',
        correlationId: 'corr-1',
        causationId: 'corr-1',
        traceId: 'trace-1',
        spanId: 'span-1',
      },
    ]);
  });

  it('a raw append seeds correlation from observability.context', async () => {
    const eventStore = getInMemoryEventStore({
      observability: {
        contextGenerator: testObservabilityContextGenerator({
          traceIds: 'trace-1',
          spanIds: 'span-1',
          messageIds: ['message-1'],
        }),
      },
    });

    await eventStore.appendToStream(
      'shopping_cart-1',
      [
        {
          type: 'ProductItemAdded',
          kind: 'Event',
          data: { productId: 'product-1' },
        },
      ],
      { observability: { context: { correlationId: 'seeded-correlation' } } },
    );

    const { events } = await eventStore.readStream('shopping_cart-1');

    expect(events[0]!.metadata.correlationId).toBe('seeded-correlation');
  });

  it('a raw append persists the triggering messageId as causationId when seeded', async () => {
    const eventStore = getInMemoryEventStore({
      observability: {
        contextGenerator: testObservabilityContextGenerator({
          traceIds: 'trace-1',
          spanIds: 'span-1',
          messageIds: ['message-1'],
        }),
      },
    });

    await eventStore.appendToStream(
      'shopping_cart-1',
      [
        {
          type: 'ProductItemAdded',
          kind: 'Event',
          data: { productId: 'product-1' },
        },
      ],
      {
        observability: {
          context: {
            correlationId: 'seeded-correlation',
            causationId: 'triggering-message',
          },
        },
      },
    );

    const { events } = await eventStore.readStream('shopping_cart-1');

    expect(events[0]!.metadata.causationId).toBe('triggering-message');
  });
});
