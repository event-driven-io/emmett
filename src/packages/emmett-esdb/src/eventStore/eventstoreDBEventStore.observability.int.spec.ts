import {
  MessagingAttributes,
  ObservabilitySpec,
  testObservabilityContextGenerator,
  type MessageIdGenerationContext,
} from '@event-driven-io/almanac';
import {
  assertDeepEqual,
  EmmettAttributes,
  MessagingSystemName,
  type Event,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import { beforeAll, describe, it } from 'vitest';
import {
  getSharedEventStoreDB,
  type SharedEventStoreDB,
} from '../testing/sharedEventStoreDB';
import { getEventStoreDBEventStore } from './eventstoreDBEventStore';

type ProductItemAdded = Event<
  'ProductItemAdded',
  { productItem: { productId: string; quantity: number; price: number } }
>;

void describe('EventStoreDBEventStore observability', () => {
  it('generates each appended id from its stream and original message', async () => {
    type AmountRecorded = Event<
      'AmountRecorded',
      { amount: number },
      { tenant: string; requestedId: string },
      2
    >;
    type StoredAmountRecorded = Event<
      'AmountRecorded',
      { amount: string },
      { tenant: string; requestedId: string }
    >;
    const streamName = `account-${uuid()}`;
    const firstId = uuid();
    const secondId = uuid();
    const firstEvent: AmountRecorded = {
      type: 'AmountRecorded',
      data: { amount: 10 },
      metadata: { tenant: 'tenant-1', requestedId: firstId },
      schemaVersion: 2,
    };
    const secondEvent: AmountRecorded = {
      type: 'AmountRecorded',
      data: { amount: 20 },
      metadata: { tenant: 'tenant-2', requestedId: secondId },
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
          return String(context?.message.metadata?.requestedId);
        },
      },
    };
    const store = getEventStoreDBEventStore(eventStoreDB.getClient(), {
      observability,
    });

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
      [firstId, secondId],
    );
    assertDeepEqual(receivedContexts, [
      { streamName, message: firstEvent },
      { streamName, message: secondEvent },
    ]);
  });

  const M = MessagingAttributes;
  const given = ObservabilitySpec.for();
  const withDeadline = { timeout: 30000 };
  let eventStoreDB: SharedEventStoreDB;

  beforeAll(() => {
    eventStoreDB = getSharedEventStoreDB();
  });

  const productItem = {
    productId: '123',
    quantity: 10,
    price: 3,
  };

  void it(
    'should record observability while appending',
    withDeadline,
    async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await given((observability) => ({
        eventStore: getEventStoreDBEventStore(eventStoreDB.getClient(), {
          observability,
        }),
      }))
        .when(({ eventStore }) =>
          eventStore.appendToStream<ProductItemAdded>(streamName, [
            { type: 'ProductItemAdded', data: { productItem } },
          ]),
        )
        .then(({ spans }) => {
          spans.hasSingleSpanNamed('eventStore.appendToStream').hasAttributes({
            [EmmettAttributes.scope.main]: true,
            [EmmettAttributes.eventStore.operation]: 'appendToStream',
            [EmmettAttributes.stream.name]: streamName,
            [EmmettAttributes.eventStore.append.batchSize]: 1,
            [EmmettAttributes.eventStore.append.status]: 'success',
            [EmmettAttributes.stream.versionAfter]: 0,
            [M.operation.type]: 'send',
            [M.batch.messageCount]: 1,
            [M.destination.name]: streamName,
            [M.system]: MessagingSystemName,
          });
        });
    },
  );

  void it(
    'persists the observability id set onto appended events',
    withDeadline,
    async () => {
      const streamName = `shopping_cart-${uuid()}`;
      const appendedMessageId = uuid();

      await given(
        async (observability) => {
          const eventStore = getEventStoreDBEventStore(
            eventStoreDB.getClient(),
            { observability },
          );
          await eventStore.appendToStream<ProductItemAdded>(streamName, [
            { type: 'ProductItemAdded', data: { productItem } },
          ]);
          return eventStore;
        },
        {
          contextGenerator: testObservabilityContextGenerator({
            traceIds: 'append-trace',
            spanIds: 'append-span',
            // EventStoreDB rejects an event id that isn't a UUID
            messageIds: appendedMessageId,
            correlationIds: 'generated-correlation',
          }),
        },
      )
        .when((eventStore) =>
          eventStore.readStream<ProductItemAdded>(streamName),
        )
        .then(({ result }) => {
          const { messageId, correlationId, causationId, traceId, spanId } =
            result.events[0]!.metadata;

          assertDeepEqual(
            { messageId, correlationId, causationId, traceId, spanId },
            {
              messageId: appendedMessageId,
              correlationId: 'generated-correlation',
              // an unseeded causation roots itself on the correlation
              causationId: 'generated-correlation',
              traceId: 'append-trace',
              spanId: 'append-span',
            },
          );
        });
    },
  );

  void it(
    'persists the triggering messageId as causationId when seeded',
    withDeadline,
    async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await given(async (observability) => {
        const eventStore = getEventStoreDBEventStore(eventStoreDB.getClient(), {
          observability,
        });
        await eventStore.appendToStream<ProductItemAdded>(
          streamName,
          [{ type: 'ProductItemAdded', data: { productItem } }],
          {
            observability: {
              context: {
                correlationId: 'seeded-correlation',
                causationId: 'triggering-message',
              },
            },
          },
        );
        return eventStore;
      })
        .when((eventStore) =>
          eventStore.readStream<ProductItemAdded>(streamName),
        )
        .then(({ result }) => {
          const { correlationId, causationId } = result.events[0]!.metadata;

          assertDeepEqual(
            { correlationId, causationId },
            {
              correlationId: 'seeded-correlation',
              causationId: 'triggering-message',
            },
          );
        });
    },
  );

  void it(
    'should record observability while reading',
    withDeadline,
    async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await given(async (observability) => {
        const eventStore = getEventStoreDBEventStore(eventStoreDB.getClient(), {
          observability,
        });
        await eventStore.appendToStream<ProductItemAdded>(streamName, [
          { type: 'ProductItemAdded', data: { productItem } },
        ]);
        return eventStore;
      })
        .when((eventStore) =>
          eventStore.readStream<ProductItemAdded>(streamName),
        )
        .then(({ spans }) => {
          spans
            .hasSingleSpanNamed('eventStore.readStream', { noParent: true })
            .hasAttributes({
              [EmmettAttributes.scope.main]: true,
              [EmmettAttributes.eventStore.operation]: 'readStream',
              [EmmettAttributes.stream.name]: streamName,
              [EmmettAttributes.eventStore.read.status]: 'success',
              [EmmettAttributes.eventStore.read.eventCount]: 1,
              [EmmettAttributes.eventStore.read.eventTypes]: [
                'ProductItemAdded',
              ],
              [M.operation.type]: 'receive',
              [M.destination.name]: streamName,
              [M.system]: MessagingSystemName,
            });
        });
    },
  );

  void it(
    'should record observability while aggregating stream',
    withDeadline,
    async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await given(async (observability) => {
        const eventStore = getEventStoreDBEventStore(eventStoreDB.getClient(), {
          observability,
        });
        await eventStore.appendToStream<ProductItemAdded>(streamName, [
          { type: 'ProductItemAdded', data: { productItem } },
        ]);
        return eventStore;
      })
        .when((eventStore) =>
          eventStore.aggregateStream<
            { productItemsCount: number },
            ProductItemAdded
          >(streamName, {
            initialState: () => ({ productItemsCount: 0 }),
            evolve: (state: { productItemsCount: number }) => ({
              productItemsCount: state.productItemsCount + 1,
            }),
          }),
        )
        .then(({ spans }) => {
          const aggregateSpan = spans
            .hasSingleSpanNamed('eventStore.aggregateStream', {
              noParent: true,
            })
            .hasAttributes({
              [EmmettAttributes.scope.main]: true,
              [EmmettAttributes.eventStore.operation]: 'aggregateStream',
              [EmmettAttributes.stream.name]: streamName,
              [EmmettAttributes.eventStore.aggregate.status]: 'success',
              [EmmettAttributes.stream.versionAfter]: 0,
              [M.operation.type]: 'process',
              [M.destination.name]: streamName,
              [M.system]: MessagingSystemName,
            });

          aggregateSpan.hasChildNamed('eventStore.readStream').hasAttributes({
            [EmmettAttributes.scope.main]: undefined,
            [EmmettAttributes.eventStore.operation]: 'readStream',
            [EmmettAttributes.stream.name]: streamName,
            [EmmettAttributes.eventStore.read.status]: 'success',
            [EmmettAttributes.eventStore.read.eventCount]: 1,
            [EmmettAttributes.eventStore.read.eventTypes]: ['ProductItemAdded'],
            [M.operation.type]: 'receive',
            [M.destination.name]: streamName,
            [M.system]: MessagingSystemName,
          });
        });
    },
  );
});
