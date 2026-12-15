import { EmmettTelemetryNaming } from '../observability/attributes';
import { ObservabilitySpec } from '@event-driven-io/almanac';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'vitest';
import { getInMemoryEventStore } from '../eventStore';
import { EmmettAttributes, EmmettMetrics } from '../observability/attributes';
import { assertDeepEqual } from '../testing';
import type { Event } from '../typing';
import { DeciderCommandHandler } from './handleCommandWithDecider';
import { rejectOn } from './middleware';
import { Clock } from '../utils';

type CartCommand =
  | { type: 'AddItem'; data: { productId: string } }
  | { type: 'Confirm'; data: { confirmedAt: Date } };
type CartEvent =
  | Event<'ItemAdded', { productId: string }>
  | Event<'CartConfirmed', { confirmedAt: Date }>;
type Cart = { items: string[]; confirmed: boolean };

const decide = (command: CartCommand): CartEvent =>
  command.type === 'AddItem'
    ? { type: 'ItemAdded', data: command.data }
    : { type: 'CartConfirmed', data: command.data };

const evolve = (state: Cart, event: CartEvent): Cart =>
  event.type === 'ItemAdded'
    ? { ...state, items: [...state.items, event.data.productId] }
    : { ...state, confirmed: true };

const initialState = (): Cart => ({ items: [], confirmed: false });

type ShoppingCartCommand =
  | { type: 'AddProductItem'; data: { productId: string; quantity?: number } }
  | { type: 'ConfirmCart'; data: { reject: boolean } };
type ShoppingCartEvent =
  | Event<'ProductItemAdded', { productId: string; quantity?: number }>
  | Event<'ShoppingCartConfirmed', { reject: boolean }>
  | Event<'ShoppingCartTotalsCalculated', { itemCount: number }>;
type ShoppingCart = { itemCount: number };

const evolveShoppingCart = (
  state: ShoppingCart,
  event: ShoppingCartEvent,
): ShoppingCart =>
  event.type === 'ProductItemAdded'
    ? { itemCount: state.itemCount + 1 }
    : state;

const initialShoppingCartState = (): ShoppingCart => ({ itemCount: 0 });

const decideShoppingCart = (
  command: ShoppingCartCommand,
  state: ShoppingCart,
): ShoppingCartEvent | ShoppingCartEvent[] =>
  command.type === 'AddProductItem'
    ? { type: 'ProductItemAdded', data: command.data }
    : [
        { type: 'ShoppingCartConfirmed', data: command.data },
        {
          type: 'ShoppingCartTotalsCalculated',
          data: { itemCount: state.itemCount },
        },
      ];

describe('DeciderCommandHandler observability', () => {
  const given = ObservabilitySpec.for({
    naming: { ...EmmettTelemetryNaming, externalNames: ['shop.message.kind'] },
  });

  void it('forwards command.type to the span attribute for a single command', () => {
    const streamId = randomUUID();

    return given((observability) =>
      DeciderCommandHandler<Cart, CartCommand, CartEvent>({
        evolve,
        initialState,
        decide,
        observability,
      }),
    )
      .when(async (handler) =>
        handler(getInMemoryEventStore(), streamId, {
          type: 'AddItem',
          data: { productId: 'p1' },
        }),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.command.handle AddItem')
          .hasAttribute(EmmettAttributes.command.type, 'AddItem');
      });
  });

  void it('records each command decision on its own decide span and keeps the totals on the command span', () =>
    given((observability) =>
      DeciderCommandHandler<
        ShoppingCart,
        ShoppingCartCommand,
        ShoppingCartEvent
      >({
        evolve: evolveShoppingCart,
        initialState: initialShoppingCartState,
        decide: decideShoppingCart,
        observability: { ...observability, includeMessagePayloads: true },
      }),
    )
      .when((handler) =>
        handler(getInMemoryEventStore(), randomUUID(), [
          { type: 'AddProductItem', data: { productId: 'p-1' } },
          { type: 'ConfirmCart', data: { reject: false } },
        ]),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.command.handle')
          .hasAttributes({
            [EmmettAttributes.command.type]: ['AddProductItem', 'ConfirmCart'],
            [EmmettAttributes.command.event.count]: 3,
            [EmmettAttributes.command.result]: undefined,
          })
          .hasNoAttributeStartingWith('emmett.message.data.');
        spans
          .hasSingleSpanNamed('emmett.command.decide AddProductItem')
          .hasParentSpanNamed('emmett.command.handle')
          .hasAttributes({
            [EmmettAttributes.command.type]: 'AddProductItem',
            [EmmettAttributes.command.result]: 'append',
            [EmmettAttributes.command.event.count]: 1,
            [EmmettAttributes.command.event.types]: ['ProductItemAdded'],
          });
        spans
          .hasSingleSpanNamed('emmett.command.decide ConfirmCart')
          .hasParentSpanNamed('emmett.command.handle')
          .hasAttributes({
            [EmmettAttributes.command.type]: 'ConfirmCart',
            [EmmettAttributes.command.result]: 'append',
            [EmmettAttributes.command.event.count]: 2,
            [EmmettAttributes.command.event.types]: [
              'ShoppingCartConfirmed',
              'ShoppingCartTotalsCalculated',
            ],
          });
      }));

  void it('records one decide span for a single command', () =>
    given((observability) =>
      DeciderCommandHandler<
        ShoppingCart,
        ShoppingCartCommand,
        ShoppingCartEvent
      >({
        evolve: evolveShoppingCart,
        initialState: initialShoppingCartState,
        decide: decideShoppingCart,
        observability,
      }),
    )
      .when((handler) =>
        handler(getInMemoryEventStore(), randomUUID(), {
          type: 'AddProductItem',
          data: { productId: 'p-1' },
        }),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.command.decide AddProductItem')
          .hasParentSpanNamed('emmett.command.handle AddProductItem');
        spans.haveSpansNamed('emmett.command.decide ConfirmCart').hasCount(0);
      }));

  void it('labels the handling duration with the command type for a single command', () =>
    given((observability) =>
      DeciderCommandHandler<
        ShoppingCart,
        ShoppingCartCommand,
        ShoppingCartEvent
      >({
        evolve: evolveShoppingCart,
        initialState: initialShoppingCartState,
        decide: decideShoppingCart,
        observability,
      }),
    )
      .when((handler) =>
        handler(getInMemoryEventStore(), randomUUID(), {
          type: 'AddProductItem',
          data: { productId: 'p-1' },
        }),
      )
      .then(({ spans, metrics }) => {
        spans
          .hasSingleSpanNamed('emmett.command.handle AddProductItem')
          .hasAttribute(EmmettAttributes.command.type, 'AddProductItem');
        metrics
          .haveHistogramNamed(EmmettMetrics.command.handle.duration.name)
          .recordedTimes(1)
          .hasAttribute(EmmettAttributes.command.type, 'AddProductItem');
      }));

  void it('leaves the command type off the handling duration for several commands', () =>
    given((observability) =>
      DeciderCommandHandler<
        ShoppingCart,
        ShoppingCartCommand,
        ShoppingCartEvent
      >({
        evolve: evolveShoppingCart,
        initialState: initialShoppingCartState,
        decide: decideShoppingCart,
        observability,
      }),
    )
      .when((handler) =>
        handler(getInMemoryEventStore(), randomUUID(), [
          { type: 'AddProductItem', data: { productId: 'p-1' } },
          { type: 'ConfirmCart', data: { reject: false } },
        ]),
      )
      .then(({ metrics }) => {
        metrics
          .haveHistogramNamed(EmmettMetrics.command.handle.duration.name)
          .recordedTimes(1)
          .hasAttribute(EmmettAttributes.command.type, undefined);
      }));

  void it('records the decide duration per command type and result', () =>
    given((observability) =>
      DeciderCommandHandler<
        ShoppingCart,
        ShoppingCartCommand,
        ShoppingCartEvent
      >({
        evolve: evolveShoppingCart,
        initialState: initialShoppingCartState,
        decide: decideShoppingCart,
        middleware: {
          decision: [
            rejectOn(
              (event) =>
                event.type === 'ShoppingCartConfirmed' && event.data.reject,
            ),
          ],
        },
        observability,
      }),
    )
      .when((handler) =>
        handler(getInMemoryEventStore(), randomUUID(), [
          { type: 'AddProductItem', data: { productId: 'p-1' } },
          { type: 'ConfirmCart', data: { reject: true } },
        ]),
      )
      .then(({ spans, metrics }) => {
        spans
          .hasSingleSpanNamed('emmett.command.decide ConfirmCart')
          .hasStatus('unset')
          .hasAttribute(EmmettAttributes.command.result, 'reject');
        metrics
          .haveHistogramNamed(EmmettMetrics.command.decide.duration.name)
          .recordedTimes(2)
          .hasUnit('s');
        metrics
          .haveHistogramNamed(EmmettMetrics.command.decide.duration.name, {
            attributes: {
              [EmmettAttributes.command.type]: 'AddProductItem',
              [EmmettAttributes.command.result]: 'append',
            },
          })
          .recordedTimes(1)
          .hasValueAtLeast(0);
        metrics
          .haveHistogramNamed(EmmettMetrics.command.decide.duration.name, {
            attributes: {
              [EmmettAttributes.command.type]: 'ConfirmCart',
              [EmmettAttributes.command.result]: 'reject',
            },
          })
          .recordedTimes(1)
          .hasValueAtLeast(0);
      }));

  void it('puts the command fields on its decide span when payloads are on', () =>
    given((observability) =>
      DeciderCommandHandler<
        ShoppingCart,
        ShoppingCartCommand,
        ShoppingCartEvent
      >({
        evolve: evolveShoppingCart,
        initialState: initialShoppingCartState,
        decide: decideShoppingCart,
        observability: { ...observability, includeMessagePayloads: true },
      }),
    )
      .when((handler) =>
        handler(getInMemoryEventStore(), randomUUID(), {
          type: 'AddProductItem',
          data: { productId: 'p-1', quantity: 2 },
        }),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.command.decide AddProductItem')
          .hasAttributes({
            'emmett.message.data.productId': 'p-1',
            'emmett.message.data.quantity': 2,
            'messaging.message.body.size': undefined,
          });
        spans
          .hasSingleSpanNamed('emmett.command.handle AddProductItem')
          .hasNoAttributeStartingWith('emmett.message.data.');
      }));

  void it('keeps each command payload on its own decide span and off the command span', () =>
    given((observability) =>
      DeciderCommandHandler<
        ShoppingCart,
        ShoppingCartCommand,
        ShoppingCartEvent
      >({
        evolve: evolveShoppingCart,
        initialState: initialShoppingCartState,
        decide: decideShoppingCart,
        observability: { ...observability, includeMessagePayloads: true },
      }),
    )
      .when((handler) =>
        handler(getInMemoryEventStore(), randomUUID(), [
          { type: 'AddProductItem', data: { productId: 'p-1', quantity: 2 } },
          { type: 'ConfirmCart', data: { reject: false } },
        ]),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.command.decide AddProductItem')
          .hasAttributes({
            'emmett.message.data.productId': 'p-1',
            'emmett.message.data.reject': undefined,
          });
        spans
          .hasSingleSpanNamed('emmett.command.decide ConfirmCart')
          .hasAttributes({
            'emmett.message.data.reject': false,
            'emmett.message.data.productId': undefined,
          });
        spans
          .hasSingleSpanNamed('emmett.command.handle')
          .hasNoAttributeStartingWith('emmett.message.data.');
      }));

  void it('records the command fields on the decide span and none on the create span when only the handler setup turns payloads on', () =>
    given((observability) => ({
      handler: DeciderCommandHandler<
        ShoppingCart,
        ShoppingCartCommand,
        ShoppingCartEvent
      >({
        evolve: evolveShoppingCart,
        initialState: initialShoppingCartState,
        decide: decideShoppingCart,
        observability: { ...observability, includeMessagePayloads: true },
      }),
      eventStore: getInMemoryEventStore({
        observability: { ...observability, includeMessagePayloads: false },
      }),
    }))
      .when(({ handler, eventStore }) =>
        handler(eventStore, randomUUID(), {
          type: 'AddProductItem',
          data: { productId: 'p-1', quantity: 2 },
        }),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.command.decide AddProductItem')
          .hasAttributes({
            'emmett.message.data.productId': 'p-1',
            'emmett.message.data.quantity': 2,
          });
        spans
          .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
          .hasNoAttributeStartingWith('emmett.message.data.');
      }));

  void it('puts the messageAttributes output for the command on its decide span', () =>
    given((observability) =>
      DeciderCommandHandler<
        ShoppingCart,
        ShoppingCartCommand,
        ShoppingCartEvent
      >({
        evolve: evolveShoppingCart,
        initialState: initialShoppingCartState,
        decide: decideShoppingCart,
        observability: {
          ...observability,
          messageAttributes: (message) => ({
            'shop.message.kind': message.type,
          }),
        },
      }),
    )
      .when((handler) =>
        handler(getInMemoryEventStore(), randomUUID(), {
          type: 'AddProductItem',
          data: { productId: 'p-1', quantity: 2 },
        }),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.command.decide AddProductItem')
          .hasAttribute('shop.message.kind', 'AddProductItem');
        spans
          .hasSingleSpanNamed('emmett.command.handle AddProductItem')
          .hasNoAttributeStartingWith('shop.');
      }));

  void it('appends the decided events, keeps the command payload fields and logs a warning when messageAttributes throws', () => {
    const failure = new Error('attributes failed');
    return given((observability) =>
      DeciderCommandHandler<
        ShoppingCart,
        ShoppingCartCommand,
        ShoppingCartEvent
      >({
        evolve: evolveShoppingCart,
        initialState: initialShoppingCartState,
        decide: decideShoppingCart,
        observability: {
          ...observability,
          includeMessagePayloads: true,
          messageAttributes: () => {
            throw failure;
          },
        },
      }),
    )
      .when((handler) =>
        handler(getInMemoryEventStore(), randomUUID(), {
          type: 'AddProductItem',
          data: { productId: 'p-1', quantity: 2 },
        }),
      )
      .then(({ spans, result }) => {
        assertDeepEqual(
          ['ProductItemAdded'],
          result.appendedEvents.map((event) => event.type),
        );
        spans
          .hasSingleSpanNamed('emmett.command.decide AddProductItem')
          .hasNoAttributeStartingWith('shop.')
          .hasAttributes({
            'emmett.message.data.productId': 'p-1',
            'emmett.message.data.quantity': 2,
          })
          .hasNoError()
          .logged('warn', 'emmett.command.decide.attributes.exception', {
            attributes: {
              [EmmettAttributes.message.type]: 'AddProductItem',
            },
            error: failure,
          });
      });
  });

  void it('forwards command.type as an array for multiple commands', () => {
    const streamId = randomUUID();

    return given((observability) =>
      DeciderCommandHandler<Cart, CartCommand, CartEvent>({
        evolve,
        initialState,
        decide,
        observability,
      }),
    )
      .when(async (handler) =>
        handler(getInMemoryEventStore(), streamId, [
          { type: 'AddItem', data: { productId: 'p1' } },
          { type: 'Confirm', data: { confirmedAt: Clock.nowDate() } },
        ]),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.command.handle')
          .hasAttribute(EmmettAttributes.command.type, ['AddItem', 'Confirm']);
      });
  });

  void it('takes the command types only from the commands, never from a per-call commandType', () =>
    given((observability) =>
      DeciderCommandHandler<Cart, CartCommand, CartEvent>({
        evolve,
        initialState,
        decide,
        observability,
      }),
    )
      .when((handler) =>
        handler(
          getInMemoryEventStore(),
          randomUUID(),
          [
            { type: 'AddItem', data: { productId: 'p1' } },
            { type: 'Confirm', data: { confirmedAt: Clock.nowDate() } },
          ],
          // @ts-expect-error a decider takes the command types from the commands
          { commandType: 'Cart' },
        ),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.command.handle')
          .hasAttribute(EmmettAttributes.command.type, ['AddItem', 'Confirm']);
        spans
          .hasSingleSpanNamed('emmett.command.decide AddItem')
          .hasAttribute(EmmettAttributes.command.type, 'AddItem');
        spans
          .hasSingleSpanNamed('emmett.command.decide Confirm')
          .hasAttribute(EmmettAttributes.command.type, 'Confirm');
      }));

  void it('takes no commandType in its setup', () =>
    given((observability) =>
      DeciderCommandHandler<Cart, CartCommand, CartEvent>({
        evolve,
        initialState,
        decide,
        // @ts-expect-error a decider takes the command types from the commands
        commandType: 'Cart',
        observability,
      }),
    )
      .when((handler) =>
        handler(getInMemoryEventStore(), randomUUID(), {
          type: 'AddItem',
          data: { productId: 'p1' },
        }),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.command.handle AddItem')
          .hasAttribute(EmmettAttributes.command.type, 'AddItem');
        spans
          .hasSingleSpanNamed('emmett.command.decide AddItem')
          .hasAttribute(EmmettAttributes.command.type, 'AddItem');
      }));

  void it('adds the attributes decide sets through its context to its decide span', () =>
    given((observability) =>
      DeciderCommandHandler<Cart, CartCommand, CartEvent>({
        evolve,
        initialState,
        decide: (command, _state, context) => {
          context.setAttributes({ 'shop.message.kind': command.type });
          return decide(command);
        },
        observability,
      }),
    )
      .when((handler) =>
        handler(getInMemoryEventStore(), randomUUID(), [
          { type: 'AddItem', data: { productId: 'p1' } },
          { type: 'Confirm', data: { confirmedAt: Clock.nowDate() } },
        ]),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.command.decide AddItem')
          .hasAttribute('shop.message.kind', 'AddItem');
        spans
          .hasSingleSpanNamed('emmett.command.decide Confirm')
          .hasAttribute('shop.message.kind', 'Confirm');
        spans
          .hasSingleSpanNamed('emmett.command.handle')
          .hasAttribute('shop.message.kind', undefined);
      }));
});
