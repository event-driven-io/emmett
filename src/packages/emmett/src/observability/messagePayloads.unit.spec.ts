import {
  ObservabilitySpec,
  testObservabilityContextGenerator,
  type ObservabilityTestConfig,
} from '@event-driven-io/almanac';
import { describe, expect, it } from 'vitest';
import { DeciderCommandHandler } from '../commandHandling';
import { getInMemoryEventStore } from '../eventStore';
import type { Event } from '../typing';
import { EmmettTelemetryNaming } from './attributes';
import type { EmmettObservabilityConfig } from './options';
import { Scheduler } from '../utils';

type AddProductItem = {
  type: 'AddProductItem';
  data: { productId: string; quantity: number };
};
type ProductItemAdded = Event<
  'ProductItemAdded',
  {
    productId: string;
    quantity: number;
    price: { amount: number; currency: string };
  }
>;

const given = ObservabilitySpec.for({
  naming: { ...EmmettTelemetryNaming, externalNames: ['shop.message.kind'] },
});

const appendAndReact = async (
  observability: Omit<ObservabilityTestConfig, 'includeMessagePayloads'> &
    EmmettObservabilityConfig,
) => {
  await using eventStore = getInMemoryEventStore({
    observability: {
      ...observability,
      contextGenerator: testObservabilityContextGenerator({
        traceIds: 'unused-trace',
        spanIds: 'unused-span',
        messageIds: 'msg-1',
      }),
    },
  });
  await eventStore.appendToStream<ProductItemAdded>('shopping_cart-123', [
    {
      type: 'ProductItemAdded',
      data: {
        productId: 'p-1',
        quantity: 2,
        price: { amount: 10, currency: 'EUR' },
      },
    },
  ]);

  const scheduler = Scheduler.fixed();
  const consumer = eventStore.consumer({ observability, scheduler });
  consumer.reactor<ProductItemAdded>({
    processorId: 'cart-summary',
    canHandle: ['ProductItemAdded'],
    stopAfter: () => true,
    eachMessage: () => Promise.resolve(),
  });
  await scheduler.advanceUntil(consumer.start());
};

describe('message payloads across append and processing', () => {
  it('puts the message fields on its create span and on its processor message span', () =>
    given((observability) => ({
      ...observability,
      includeMessagePayloads: true,
    }))
      .when((observability) => appendAndReact(observability))
      .then(({ spans }) => {
        for (const name of [
          'emmett.stream.message.append ProductItemAdded',
          'emmett.processor.message.handle ProductItemAdded',
        ])
          spans.hasSingleSpanNamed(name).hasAttributes({
            'emmett.message.data.productId': 'p-1',
            'emmett.message.data.quantity': 2,
            'emmett.message.data.price': { amount: 10, currency: 'EUR' },
            'messaging.message.body.size': undefined,
          });
      }));

  it('puts the messageAttributes output on the create span and on the processor message span', () =>
    given(
      (observability): ObservabilityTestConfig & EmmettObservabilityConfig => ({
        ...observability,
        messageAttributes: (message) => ({
          'shop.message.kind': message.type,
        }),
      }),
    )
      .when((observability) => appendAndReact(observability))
      .then(({ spans }) => {
        for (const name of [
          'emmett.stream.message.append ProductItemAdded',
          'emmett.processor.message.handle ProductItemAdded',
        ])
          spans
            .hasSingleSpanNamed(name)
            .hasAttribute('shop.message.kind', 'ProductItemAdded');
      }));

  it('records no message fields on any span by default', () =>
    given(({ includeMessagePayloads: _, ...observability }) => observability)
      .when(async (observability) => {
        const handle = DeciderCommandHandler<
          { count: number },
          AddProductItem,
          ProductItemAdded
        >({
          evolve: (state) => ({ count: state.count + 1 }),
          initialState: () => ({ count: 0 }),
          decide: (command) => ({
            type: 'ProductItemAdded',
            data: { ...command.data, price: { amount: 10, currency: 'EUR' } },
          }),
          observability,
        });
        await using eventStore = getInMemoryEventStore({ observability });
        await handle(eventStore, 'shopping_cart-123', {
          type: 'AddProductItem',
          data: { productId: 'p-1', quantity: 2 },
        });
        await appendAndReact(observability);

        return observability.tracer.spans.map((span) => ({
          name: span.name,
          dataAttributes: Object.keys(span.attributes).filter((key) =>
            key.startsWith('emmett.message.data.'),
          ),
        }));
      })
      .then(({ result }) => {
        expect(result.map(({ name }) => name)).toEqual(
          expect.arrayContaining([
            'emmett.command.decide AddProductItem',
            'emmett.stream.message.append ProductItemAdded',
            'emmett.processor.message.handle ProductItemAdded',
          ]),
        );
        expect(
          result.filter(({ dataAttributes }) => dataAttributes.length > 0),
        ).toEqual([]);
      }));

  it('picks allowlisted fields before serializing so un-allowlisted non-serializable fields do not fail', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    return given((observability) => ({
      ...observability,
      includeMessagePayloads: { ProductItemAdded: ['productId'] },
    }))
      .when(async (observability) => {
        await using eventStore = getInMemoryEventStore({ observability });
        await eventStore.appendToStream('shopping_cart-123', [
          {
            type: 'ProductItemAdded',
            data: { productId: 'p-1', extra: circular },
          },
        ]);
      })
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
          .hasAttribute('emmett.message.data.productId', 'p-1')
          .noLogs();
      });
  });
});
