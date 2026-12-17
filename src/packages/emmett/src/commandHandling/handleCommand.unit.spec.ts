import { randomUUID } from 'node:crypto';
import { describe, it } from 'vitest';
import {
  ConcurrencyError,
  IllegalStateError,
  isTransientError,
  TransientError,
  ValidationError,
} from '../errors';
import {
  ExpectedVersionConflictError,
  getInMemoryEventStore,
  isExpectedVersionConflictError,
  STREAM_DOES_NOT_EXIST,
} from '../eventStore';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertOk,
  assertThatArray,
  assertThrowsAsync,
  assertTrue,
  EventStoreBehaviours,
  WrapEventStore,
} from '../testing';
import {
  DefaultMessageHandlerRetryOptions,
  type Command,
  type Event,
} from '../typing';
import { Clock, Scheduler } from '../utils';
import { NoRetries } from '../resiliency';
import { CommandHandler } from './handleCommand';

// Events & Entity

type PricedProductItem = { productId: string; quantity: number; price: number };

type ShoppingCart = {
  productItems: PricedProductItem[];
  totalAmount: number;
  status: 'Opened' | 'Confirmed' | 'Cancelled';
};

type ProductItemAdded = Event<
  'ProductItemAdded',
  { productItem: PricedProductItem }
>;
type DiscountApplied = Event<'DiscountApplied', { percent: number }>;
type ShoppingCartConfirmed = Event<
  'ShoppingCartConfirmed',
  { confirmedAt: Date }
>;
type ShoppingCartCancelled = Event<
  'ShoppingCartCancelled',
  { canceledAt: Date }
>;
type ProductItemOutOfStock = Event<
  'ProductItemOutOfStock',
  {
    productId: string;
    requestedQuantity: number;
    availableQuantity: number;
  }
>;
type ShoppingCartItemLimitReached = Event<
  'ShoppingCartItemLimitReached',
  { maximumItems: number; requestedProductId: string }
>;
type ProductItemAlreadyInCart = Event<
  'ProductItemAlreadyInCart',
  { productId: string }
>;
type ShoppingCartConfirmationFailed = Event<
  'ShoppingCartConfirmationFailed',
  { reason: 'PaymentAuthorizationFailed' }
>;

// #region event-union
type ShoppingCartEvent =
  | ProductItemAdded
  | DiscountApplied
  | ShoppingCartConfirmed
  | ShoppingCartCancelled
  | ProductItemOutOfStock
  | ShoppingCartItemLimitReached
  | ProductItemAlreadyInCart
  | ShoppingCartConfirmationFailed;
// #endregion event-union

const evolve = (
  state: ShoppingCart,
  { type, data }: ShoppingCartEvent,
): ShoppingCart => {
  switch (type) {
    case 'ProductItemAdded': {
      const productItem = data.productItem;
      return {
        ...state,
        productItems: [...state.productItems, productItem],
        totalAmount:
          state.totalAmount + productItem.price * productItem.quantity,
      };
    }
    case 'DiscountApplied':
      return {
        ...state,
        totalAmount: state.totalAmount * (1 - data.percent),
      };
    case 'ShoppingCartConfirmed':
      return { ...state, status: 'Confirmed' };
    case 'ShoppingCartCancelled':
      return { ...state, status: 'Cancelled' };
    case 'ProductItemOutOfStock':
    case 'ShoppingCartItemLimitReached':
    case 'ProductItemAlreadyInCart':
    case 'ShoppingCartConfirmationFailed':
      return state;
  }
};

const initialState = (): ShoppingCart => {
  return { productItems: [], totalAmount: 0, status: 'Opened' };
};

// Decision making

type AddProductItem = Event<
  'AddProductItem',
  { productItem: PricedProductItem }
>;

// #region single-event-decision
const addProductItem = (
  command: AddProductItem,
  _state: ShoppingCart,
): ShoppingCartEvent => {
  return {
    type: 'ProductItemAdded',
    data: { productItem: command.data.productItem },
  };
};

// #endregion single-event-decision

type ApplyDiscount = Event<'ApplyDiscount', { percent: number }>;

// #region validation-error-decision
const applyDiscount = (
  command: ApplyDiscount,
  _state: ShoppingCart,
): ShoppingCartEvent => {
  // Reject invalid input before producing any event
  if (command.data.percent <= 0 || command.data.percent > 1)
    throw new ValidationError('Discount percent has to be between 0 and 1');

  return { type: 'DiscountApplied', data: { percent: command.data.percent } };
};
// #endregion validation-error-decision

const defaultDiscount = 0.1;

// #region multiple-events-decision
const addProductItemWithDiscount = (
  command: AddProductItem,
  _state: ShoppingCart,
): ShoppingCartEvent[] => {
  return [
    {
      type: 'ProductItemAdded',
      data: { productItem: command.data.productItem },
    },
    { type: 'DiscountApplied', data: { percent: defaultDiscount } },
  ];
};
// #endregion multiple-events-decision

type ConfirmShoppingCart = Event<'ConfirmShoppingCart', { now: Date }>;

// #region confirm-decision
const confirm = (
  command: ConfirmShoppingCart,
  state: ShoppingCart,
): ShoppingCartEvent[] => {
  // Already confirmed: nothing left to do, so append nothing
  if (state.status === 'Confirmed') return [];

  if (state.productItems.length === 0)
    throw new IllegalStateError('Cannot confirm an empty shopping cart');

  return [
    { type: 'ShoppingCartConfirmed', data: { confirmedAt: command.data.now } },
  ];
};
// #endregion confirm-decision

type CancelShoppingCart = Event<'CancelShoppingCart', { now: Date }>;

// #region empty-array-no-op
const cancel = (
  command: CancelShoppingCart,
  state: ShoppingCart,
): ShoppingCartEvent[] => {
  // Already cancelled: nothing left to do, so append nothing
  if (state.status === 'Cancelled') return [];

  return [
    { type: 'ShoppingCartCancelled', data: { canceledAt: command.data.now } },
  ];
};
// #endregion empty-array-no-op

const scheduler = Scheduler.fixed();

const handleCommand = CommandHandler<ShoppingCart, ShoppingCartEvent>({
  evolve,
  initialState,
  scheduler,
});

void describe('Command Handler', () => {
  const eventStore = getInMemoryEventStore();

  void it('When called successfully returns new state for a single returned event', async () => {
    // Given
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    const shoppingCartId = randomUUID();
    const command: AddProductItem = {
      type: 'AddProductItem',
      data: { productItem },
    };

    // When
    // #region single-event
    const { nextExpectedStreamVersion, newState, newEvents, createdNewStream } =
      await handleCommand(eventStore, shoppingCartId, (state) =>
        addProductItem(command, state),
      );
    // #endregion single-event

    // Then
    assertTrue(createdNewStream);
    assertThatArray(newEvents).hasSize(1);
    assertDeepEqual(
      {
        productItems: [productItem],
        totalAmount: productItem.price * productItem.quantity,
        status: 'Opened',
      },
      newState,
    );
    assertEqual(1n, nextExpectedStreamVersion);
  });

  void it('When called with STREAM_DOES_NOT_EXIST returns new state for a single returned event', async () => {
    // Given
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    const shoppingCartId = randomUUID();
    const command: AddProductItem = {
      type: 'AddProductItem',
      data: { productItem },
    };

    // When
    // #region require-new-stream
    const { nextExpectedStreamVersion, newState, newEvents, createdNewStream } =
      await handleCommand(
        eventStore,
        shoppingCartId,
        (state) => addProductItem(command, state),
        { expectedStreamVersion: 'STREAM_DOES_NOT_EXIST' },
      );
    // #endregion require-new-stream

    // Then
    assertTrue(createdNewStream);
    assertThatArray(newEvents).hasSize(1);
    assertDeepEqual(
      {
        productItems: [productItem],
        totalAmount: productItem.price * productItem.quantity,
        status: 'Opened',
      },
      newState,
    );
    assertEqual(1n, nextExpectedStreamVersion);
  });

  void it('Returns initial state when no events are returned from the handler', async () => {
    // Given
    const entityId = randomUUID();

    // When
    const { newEvents, newState, nextExpectedStreamVersion, createdNewStream } =
      await handleCommand(eventStore, entityId, () => {
        return [];
      });

    // Then
    assertThatArray(newEvents).isEmpty();
    assertDeepEqual(initialState(), newState);
    assertEqual(0n, nextExpectedStreamVersion);
    assertFalse(createdNewStream);
  });

  void it('appends nothing when a decision is a no-op on the current state', async () => {
    // Given
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    const shoppingCartId = randomUUID();
    const addProduct: AddProductItem = {
      type: 'AddProductItem',
      data: { productItem },
    };
    const confirmCart: ConfirmShoppingCart = {
      type: 'ConfirmShoppingCart',
      data: { now: Clock.nowDate() },
    };

    // open, add an item, and confirm the cart
    const { nextExpectedStreamVersion: confirmedVersion } = await handleCommand(
      eventStore,
      shoppingCartId,
      [
        (state) => addProductItem(addProduct, state),
        (state) => confirm(confirmCart, state),
      ],
    );

    // When
    // #region no-op
    // Confirming an already-confirmed cart is a no-op, so nothing is appended
    const { newEvents, nextExpectedStreamVersion, createdNewStream } =
      await handleCommand(eventStore, shoppingCartId, (state) =>
        confirm(confirmCart, state),
      );
    // #endregion no-op

    // Then
    assertThatArray(newEvents).isEmpty();
    assertFalse(createdNewStream);
    assertEqual(nextExpectedStreamVersion, confirmedVersion);
  });

  void it('appends nothing when a decision returns an empty array', async () => {
    // Given
    const shoppingCartId = randomUUID();
    const cancelCart: CancelShoppingCart = {
      type: 'CancelShoppingCart',
      data: { now: Clock.nowDate() },
    };

    // When
    // #region idempotent-resend
    // cancel once
    const { nextExpectedStreamVersion: cancelledVersion } = await handleCommand(
      eventStore,
      shoppingCartId,
      (state) => cancel(cancelCart, state),
    );

    // resending the same command is a no-op: the cart is already cancelled,
    // so the decision returns [] and nothing is appended
    const { newEvents, nextExpectedStreamVersion, createdNewStream } =
      await handleCommand(eventStore, shoppingCartId, (state) =>
        cancel(cancelCart, state),
      );
    // #endregion idempotent-resend

    // Then
    assertThatArray(newEvents).isEmpty();
    assertFalse(createdNewStream);
    assertEqual(nextExpectedStreamVersion, cancelledVersion);
  });

  void it('Creates new stream on first command and follows up with next expected version', async () => {
    // Given
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    const shoppingCartId = randomUUID();
    const command: AddProductItem = {
      type: 'AddProductItem',
      data: { productItem },
    };

    // When
    // #region automatic-version
    const { newState: state1, nextExpectedStreamVersion } = await handleCommand(
      eventStore,
      shoppingCartId,
      (state) => addProductItem(command, state),
    );
    // #endregion automatic-version

    // Then
    assertDeepEqual(
      {
        productItems: [productItem],
        totalAmount: productItem.price * productItem.quantity,
        status: 'Opened',
      },
      state1,
    );
    assertEqual(1n, nextExpectedStreamVersion);

    // When
    // #region explicit-version
    const { nextExpectedStreamVersion: version2 } = await handleCommand(
      eventStore,
      shoppingCartId,
      (state) => addProductItem(command, state),
      { expectedStreamVersion: nextExpectedStreamVersion },
    );
    // #endregion explicit-version

    // Then
    assertEqual(2n, version2);
  });

  void it('runs several decisions in order and appends their events together', async () => {
    // Given
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    const shoppingCartId = randomUUID();
    const addProduct: AddProductItem = {
      type: 'AddProductItem',
      data: { productItem },
    };
    const confirmCart: ConfirmShoppingCart = {
      type: 'ConfirmShoppingCart',
      data: { now: Clock.nowDate() },
    };

    // When
    // #region sequential-handlers
    const { newState, newEvents, nextExpectedStreamVersion } =
      await handleCommand(eventStore, shoppingCartId, [
        (state) => addProductItem(addProduct, state),
        (state) => confirm(confirmCart, state),
      ]);
    // #endregion sequential-handlers

    // Then
    assertThatArray(newEvents).hasSize(2);
    assertDeepEqual(
      {
        productItems: [productItem],
        totalAmount: productItem.price * productItem.quantity,
        status: 'Confirmed',
      },
      newState,
    );
    assertEqual(2n, nextExpectedStreamVersion);
  });

  void it('runs the decision once per command, in order, and appends their events together', async () => {
    // Given
    type AddItem = Command<'AddItem', { productItem: PricedProductItem }>;
    type Confirm = Command<'Confirm', { now: Date }>;
    const handle = CommandHandler<
      ShoppingCart,
      ShoppingCartEvent,
      ShoppingCartEvent,
      AddItem | Confirm
    >({ evolve, initialState });
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };
    const now = Clock.nowDate();

    // When
    const { newState, newEvents, nextExpectedStreamVersion } = await handle(
      eventStore,
      randomUUID(),
      [
        { type: 'AddItem', data: { productItem } },
        { type: 'Confirm', data: { now } },
      ],
      (command): ShoppingCartEvent =>
        command.type === 'AddItem'
          ? { type: 'ProductItemAdded', data: command.data }
          : {
              type: 'ShoppingCartConfirmed',
              data: { confirmedAt: command.data.now },
            },
    );

    // Then
    assertDeepEqual(
      [
        { type: 'ProductItemAdded', data: { productItem } },
        { type: 'ShoppingCartConfirmed', data: { confirmedAt: now } },
      ],
      newEvents,
    );
    assertDeepEqual(
      {
        productItems: [productItem],
        totalAmount: productItem.price * productItem.quantity,
        status: 'Confirmed',
      },
      newState,
    );
    assertEqual(2n, nextExpectedStreamVersion);
  });

  void it('decides on the state left by the previous command', async () => {
    // Given
    type AddItem = Command<'AddItem', { productItem: PricedProductItem }>;
    const handle = CommandHandler<
      ShoppingCart,
      ShoppingCartEvent,
      ShoppingCartEvent,
      AddItem
    >({ evolve, initialState });
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 1,
      price: 3,
    };
    const seenItemCounts: number[] = [];

    // When
    await handle(
      eventStore,
      randomUUID(),
      [
        { type: 'AddItem', data: { productItem } },
        { type: 'AddItem', data: { productItem } },
      ],
      (command, state): ShoppingCartEvent => {
        seenItemCounts.push(state.productItems.length);
        return { type: 'ProductItemAdded', data: command.data };
      },
    );

    // Then
    assertDeepEqual([0, 1], seenItemCounts);
  });

  void it('Does not create a new stream if no events are produced on first command', async () => {
    // Given
    const entityId = randomUUID();

    // When
    const { createdNewStream, newEvents, nextExpectedStreamVersion } =
      await handleCommand(eventStore, entityId, () => []);

    // Then
    assertFalse(createdNewStream);
    assertThatArray(newEvents).isEmpty();
    assertEqual(0n, nextExpectedStreamVersion);
  });

  void it('maps the business id to a custom stream name', async () => {
    // Given
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    const shoppingCartId = randomUUID();
    const command: AddProductItem = {
      type: 'AddProductItem',
      data: { productItem },
    };

    // #region stream-id-mapping
    const handle = CommandHandler<ShoppingCart, ShoppingCartEvent>({
      evolve,
      initialState,
      mapToStreamId: (id) => `shopping_cart-${id}`,
    });
    // #endregion stream-id-mapping

    // When
    await handle(eventStore, shoppingCartId, (state) =>
      addProductItem(command, state),
    );

    // Then
    const { events } = await eventStore.readStream<ShoppingCartEvent>(
      `shopping_cart-${shoppingCartId}`,
    );
    assertThatArray(events).hasSize(1);
  });

  void it('awaits an async handler before appending', async () => {
    // Given
    const shoppingCartId = randomUUID();
    const command: AddProductItem = {
      type: 'AddProductItem',
      data: { productItem: { productId: '123', quantity: 10, price: 0 } },
    };

    const getPrice = (_productId: string): Promise<number> =>
      Promise.resolve(3);

    // When
    // #region async-handler
    const { newState, newEvents } = await handleCommand(
      eventStore,
      shoppingCartId,
      async (state) => {
        // ❌ Avoid: on a version-conflict retry the whole handler re-runs, so this call fires again
        const price = await getPrice(command.data.productItem.productId);
        return addProductItem(
          {
            ...command,
            data: { productItem: { ...command.data.productItem, price } },
          },
          state,
        );
      },
    );
    // #endregion async-handler

    // Then
    assertThatArray(newEvents).hasSize(1);
    assertEqual(30, newState.totalAmount);
  });

  void it('absorbs more conflicts than the default when the handler raises the retries', async () => {
    // Given
    const command: AddProductItem = {
      type: 'AddProductItem',
      data: { productItem: { productId: '123', quantity: 10, price: 3 } },
    };
    const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
    const store = WrapEventStore(eventStore, { behaviours: [conflicts] });
    conflicts.times(4);

    // #region retry-on-conflict
    const handle = CommandHandler<ShoppingCart, ShoppingCartEvent>({
      evolve,
      initialState,
      retry: { ...DefaultMessageHandlerRetryOptions, retries: 5 },
      // #endregion retry-on-conflict
      scheduler,
      // #region retry-on-conflict
    });
    // #endregion retry-on-conflict

    // When
    const { newEvents } = await scheduler.advanceUntil(
      handle(store, randomUUID(), (state) => addProductItem(command, state)),
    );

    // Then
    assertDeepEqual(
      [{ type: 'ProductItemAdded', data: command.data }],
      newEvents,
    );
  });

  void it('does not retry a store outage when shouldRetryError narrows the default to conflicts', async () => {
    // Given
    const command: AddProductItem = {
      type: 'AddProductItem',
      data: { productItem: { productId: '123', quantity: 10, price: 3 } },
    };
    const shoppingCartId = randomUUID();

    // #region custom-retry
    const handle = CommandHandler<ShoppingCart, ShoppingCartEvent>({
      evolve,
      initialState,
      retry: {
        ...DefaultMessageHandlerRetryOptions,
        shouldRetryError: (error) =>
          isExpectedVersionConflictError(error) && isTransientError(error),
      },
    });
    // #endregion custom-retry

    const failures = EventStoreBehaviours.failsOnTheNextCalls();
    const store = WrapEventStore(eventStore, { behaviours: [failures] });
    failures.times(1);

    // When / Then
    await assertThrowsAsync(
      () =>
        handle(store, shoppingCartId, (state) =>
          addProductItem(command, state),
        ),
      (error) => error instanceof TransientError,
    );
  });

  void it('exposes expected and current versions on a version conflict', async () => {
    // Given
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    const shoppingCartId = randomUUID();
    const command: AddProductItem = {
      type: 'AddProductItem',
      data: { productItem },
    };

    // seed the stream so a STREAM_DOES_NOT_EXIST expectation will conflict
    await handleCommand(eventStore, shoppingCartId, (state) =>
      addProductItem(command, state),
    );

    // When
    let caught: ConcurrencyError | undefined;

    // #region concurrency-error
    try {
      await handleCommand(
        eventStore,
        shoppingCartId,
        (state) => addProductItem(command, state),
        { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
      );
    } catch (error) {
      if (error instanceof ConcurrencyError) {
        // error.expected: the version the command required
        // error.current:  the version the stream is actually at
        caught = error;
      }
    }
    // #endregion concurrency-error

    // Then
    assertOk(caught);
    assertOk(caught.expected);
  });

  void it('propagates a business error thrown by the handler', async () => {
    // Given
    const shoppingCartId = randomUUID();

    // When
    const run = () =>
      // #region business-error
      handleCommand(eventStore, shoppingCartId, () => {
        throw new IllegalStateError('Shopping Cart already closed');
      });
    // #endregion business-error

    // Then
    await assertThrowsAsync(run, (error) => error instanceof IllegalStateError);
  });

  void it('propagates a validation error thrown by the handler', async () => {
    // Given
    const shoppingCartId = randomUUID();
    const applyInvalidDiscount: ApplyDiscount = {
      type: 'ApplyDiscount',
      data: { percent: 1.5 },
    };

    // When
    const run = () =>
      handleCommand(eventStore, shoppingCartId, (state) =>
        applyDiscount(applyInvalidDiscount, state),
      );

    // Then
    await assertThrowsAsync(run, (error) => error instanceof ValidationError);
  });

  void describe('version conflicts', () => {
    const command: AddProductItem = {
      type: 'AddProductItem',
      data: { productItem: { productId: '123', quantity: 10, price: 3 } },
    };

    void it('reports a conflict on the version it read as transient, as handling it again on fresh state can pass', async () => {
      // Given
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      const store = WrapEventStore(eventStore, { behaviours: [conflicts] });
      conflicts.times(1);

      // When
      const run = () =>
        handleCommand(
          store,
          randomUUID(),
          (state) => addProductItem(command, state),
          { retry: NoRetries },
        );

      // Then
      await assertThrowsAsync(
        run,
        (error) =>
          isExpectedVersionConflictError(error) &&
          isTransientError(error) &&
          error.current === 0n &&
          error.expected === STREAM_DOES_NOT_EXIST,
      );
    });

    void it('reports a conflict on an explicit expectedStreamVersion as not transient, as it fails the same way on every attempt', async () => {
      // Given
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      const store = WrapEventStore(eventStore, { behaviours: [conflicts] });
      conflicts.times(1);

      // When
      const run = () =>
        handleCommand(
          store,
          randomUUID(),
          (state) => addProductItem(command, state),
          { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
        );

      // Then
      await assertThrowsAsync(
        run,
        (error) =>
          isExpectedVersionConflictError(error) && !isTransientError(error),
      );
    });
  });

  void describe('retries', () => {
    void it('retries handling for wrong version and succeeds if conditions are correct', async () => {
      // Given
      const productItem: PricedProductItem = {
        productId: '123',
        quantity: 10,
        price: 3,
      };

      const shoppingCartId = randomUUID();
      const command: AddProductItem = {
        type: 'AddProductItem',
        data: { productItem },
      };

      // Create the stream
      await handleCommand(
        eventStore,
        shoppingCartId,
        (state) => addProductItem(command, state),
        { expectedStreamVersion: 'STREAM_DOES_NOT_EXIST' },
      );

      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      const store = WrapEventStore(eventStore, { behaviours: [conflicts] });
      let tried = 0;
      conflicts.times(1);

      // When
      const {
        nextExpectedStreamVersion,
        newState,
        newEvents,
        createdNewStream,
      } = await scheduler.advanceUntil(
        handleCommand(store, shoppingCartId, (state) => {
          tried++;
          return addProductItem(command, state);
        }),
      );

      // Then
      assertEqual(2, tried);
      assertFalse(createdNewStream);
      assertThatArray(newEvents).hasSize(1);
      assertDeepEqual(
        {
          productItems: [productItem, productItem],
          totalAmount: productItem.price * productItem.quantity * 2,
          status: 'Opened',
        },
        newState,
      );
      assertEqual(2n, nextExpectedStreamVersion);
    });

    void it('waits between conflict retries on the handler scheduler', async () => {
      // Given
      const clock = Clock.fixed(0);
      const scheduler = Scheduler.fixed(clock);
      const handle = CommandHandler<ShoppingCart, ShoppingCartEvent>({
        evolve,
        initialState,
        retry: { retries: 2, minTimeout: 100, factor: 2, randomize: false },
        clock,
        scheduler,
      });
      const command: AddProductItem = {
        type: 'AddProductItem',
        data: { productItem: { productId: '123', quantity: 10, price: 3 } },
      };
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      const store = WrapEventStore(eventStore, { behaviours: [conflicts] });
      conflicts.times(2);
      const triedAt: number[] = [];

      // When
      const { newEvents } = await scheduler.advanceUntil(
        handle(store, randomUUID(), (state) => {
          triedAt.push(clock.now());
          return addProductItem(command, state);
        }),
      );

      // Then
      assertDeepEqual([0, 100, 300], triedAt);
      assertThatArray(newEvents).hasSize(1);
    });

    void it('does NOT retry handling for wrong explicit version', async () => {
      // Given
      const productItem: PricedProductItem = {
        productId: '123',
        quantity: 10,
        price: 3,
      };

      const shoppingCartId = randomUUID();
      const command: AddProductItem = {
        type: 'AddProductItem',
        data: { productItem },
      };

      // Create the stream
      await handleCommand(
        eventStore,
        shoppingCartId,
        (state) => addProductItem(command, state),
        { expectedStreamVersion: 'STREAM_DOES_NOT_EXIST' },
      );

      let tried = 0;

      // When / Then
      await assertThrowsAsync(
        async () => {
          await handleCommand(
            eventStore,
            shoppingCartId,
            (state) => {
              tried++;
              return addProductItem(command, state);
            },
            { expectedStreamVersion: 'STREAM_DOES_NOT_EXIST' },
          );
        },
        (error) => error instanceof ExpectedVersionConflictError,
      );

      // 0 as it should fail already on aggregating stream
      assertEqual(0, tried);
    });

    void describe('with the default policy', () => {
      const command: AddProductItem = {
        type: 'AddProductItem',
        data: { productItem: { productId: '123', quantity: 10, price: 3 } },
      };
      const productItemAdded: ProductItemAdded = {
        type: 'ProductItemAdded',
        data: command.data,
      };

      void it('retries a transient failure of the store', async () => {
        // Given
        const failures = EventStoreBehaviours.failsOnTheNextCalls();
        const store = WrapEventStore(eventStore, { behaviours: [failures] });
        failures.times(1);

        // When
        const { newEvents } = await scheduler.advanceUntil(
          handleCommand(store, randomUUID(), (state) =>
            addProductItem(command, state),
          ),
        );

        // Then
        assertDeepEqual([productItemAdded], newEvents);
      });

      void it('retries a TransientError that the decision throws', async () => {
        // Given
        let tried = 0;

        // When
        const { newEvents } = await scheduler.advanceUntil(
          handleCommand(eventStore, randomUUID(), (state) => {
            tried++;
            if (tried === 1) throw new TransientError('Pricing is unavailable');
            return addProductItem(command, state);
          }),
        );

        // Then
        assertEqual(2, tried);
        assertDeepEqual([productItemAdded], newEvents);
      });

      void it('does not retry a conflict on an explicit expectedStreamVersion', async () => {
        // Given
        const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
        const store = WrapEventStore(eventStore, { behaviours: [conflicts] });
        conflicts.times(1);
        let tried = 0;

        // When / Then
        await assertThrowsAsync(
          () =>
            handleCommand(
              store,
              randomUUID(),
              (state) => {
                tried++;
                return addProductItem(command, state);
              },
              { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
            ),
          (error) =>
            isExpectedVersionConflictError(error) && !isTransientError(error),
        );

        assertEqual(1, tried);
      });
    });

    void it('When called successfuly returns new state for multiple returned events', async () => {
      // Given
      const productItem: PricedProductItem = {
        productId: '123',
        quantity: 10,
        price: 3,
      };

      const shoppingCartId = randomUUID();
      const command: AddProductItem = {
        type: 'AddProductItem',
        data: { productItem },
      };

      // When
      // #region multiple-events
      const {
        nextExpectedStreamVersion,
        newState,
        newEvents,
        createdNewStream,
      } = await handleCommand(eventStore, shoppingCartId, (state) =>
        addProductItemWithDiscount(command, state),
      );
      // #endregion multiple-events

      // Then
      assertTrue(createdNewStream);
      assertThatArray(newEvents).hasSize(2);
      assertDeepEqual(
        {
          productItems: [productItem],
          totalAmount:
            productItem.price * productItem.quantity * (1 - defaultDiscount),
          status: 'Opened',
        },
        newState,
      );
      assertEqual(2n, nextExpectedStreamVersion);
    });

    void it('When returning an empty array of events returns the same state', async () => {
      // Given
      const productItem: PricedProductItem = {
        productId: '123',
        quantity: 10,
        price: 3,
      };

      const shoppingCartId = randomUUID();
      const command: AddProductItem = {
        type: 'AddProductItem',
        data: { productItem },
      };

      // When
      const {
        nextExpectedStreamVersion,
        newState,
        newEvents,
        createdNewStream,
      } = await handleCommand(eventStore, shoppingCartId, (state) =>
        command.data.productItem.price > 100
          ? addProductItemWithDiscount(command, state)
          : [],
      );

      // Then
      assertFalse(createdNewStream);
      assertEqual(0n, nextExpectedStreamVersion);
      assertDeepEqual([], newEvents);
      assertDeepEqual(initialState(), newState);
    });

    void it('Fails after retrying multiple times due to version conflicts', async () => {
      // Given
      const productItem: PricedProductItem = {
        productId: '123',
        quantity: 10,
        price: 3,
      };

      const shoppingCartId = randomUUID();
      const command: AddProductItem = {
        type: 'AddProductItem',
        data: { productItem },
      };

      // Create the stream
      await handleCommand(
        eventStore,
        shoppingCartId,
        (state) => addProductItem(command, state),
        { expectedStreamVersion: 'STREAM_DOES_NOT_EXIST' },
      );

      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      const store = WrapEventStore(eventStore, { behaviours: [conflicts] });
      let tried = 0;
      conflicts.times(3);

      // When / Then
      await assertThrowsAsync(
        () =>
          scheduler.advanceUntil(
            handleCommand(
              store,
              shoppingCartId,
              (state) => {
                tried++;
                return addProductItem(command, state);
              },
              { retry: { ...DefaultMessageHandlerRetryOptions, retries: 2 } },
            ),
          ),
        (error) => error instanceof ExpectedVersionConflictError,
      );

      assertEqual(3, tried);
    });

    void it('Succeeds after retrying with custom retry options', async () => {
      // Given
      const productItem: PricedProductItem = {
        productId: '123',
        quantity: 10,
        price: 3,
      };

      const shoppingCartId = randomUUID();
      const command: AddProductItem = {
        type: 'AddProductItem',
        data: { productItem },
      };

      // Create the stream
      await handleCommand(
        eventStore,
        shoppingCartId,
        (state) => addProductItem(command, state),
        { expectedStreamVersion: 'STREAM_DOES_NOT_EXIST' },
      );

      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      const store = WrapEventStore(eventStore, { behaviours: [conflicts] });
      let tried = 0;
      conflicts.times(3);

      // When
      const { newState, newEvents } = await scheduler.advanceUntil(
        handleCommand(
          store,
          shoppingCartId,
          (state) => {
            tried++;
            return addProductItem(command, state);
          },
          {
            retry: { retries: 3, factor: 1, minTimeout: 10 },
          },
        ),
      );

      // Then
      assertEqual(4, tried);
      assertThatArray(newEvents).hasSize(1);
      assertDeepEqual(
        {
          productItems: [productItem, productItem],
          totalAmount: productItem.price * productItem.quantity * 2,
          status: 'Opened',
        },
        newState,
      );
    });

    void it('Does not retry if version conflict error is not thrown', async () => {
      // Given
      const productItem: PricedProductItem = {
        productId: '123',
        quantity: 10,
        price: 3,
      };

      const shoppingCartId = randomUUID();
      const command: AddProductItem = {
        type: 'AddProductItem',
        data: { productItem },
      };

      let tried = 0;

      // When
      const { newState, newEvents } = await handleCommand(
        eventStore,
        shoppingCartId,
        (state) => {
          tried++;
          return addProductItem(command, state);
        },
      );

      // Then
      assertEqual(1, tried);
      assertThatArray(newEvents).hasSize(1);
      assertDeepEqual(
        {
          productItems: [productItem],
          totalAmount: productItem.price * productItem.quantity,
          status: 'Opened',
        },
        newState,
      );
    });

    void it('Correctly handles no retries on version conflict when retry is disabled', async () => {
      // Given
      const productItem: PricedProductItem = {
        productId: '123',
        quantity: 10,
        price: 3,
      };

      const shoppingCartId = randomUUID();
      const command: AddProductItem = {
        type: 'AddProductItem',
        data: { productItem },
      };

      // Create the stream
      await handleCommand(
        eventStore,
        shoppingCartId,
        (state) => addProductItem(command, state),
        { expectedStreamVersion: 'STREAM_DOES_NOT_EXIST' },
      );

      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      const store = WrapEventStore(eventStore, { behaviours: [conflicts] });
      let tried = 0;
      conflicts.times(1);

      // When / Then
      await assertThrowsAsync(
        async () => {
          await handleCommand(
            store,
            shoppingCartId,
            (state) => {
              tried++;
              return addProductItem(command, state);
            },
            { retry: NoRetries },
          );
        },
        (error) => error instanceof ExpectedVersionConflictError,
      );

      assertEqual(1, tried);
    });
  });

  void describe('upcasting', () => {
    type ProductItemFromDB = {
      productId: string;
      quantity: string;
      price: string;
    };

    type ProductItemAddedFromDB = Event<
      'ProductItemAdded',
      { productItem: ProductItemFromDB }
    >;
    type DiscountAppliedFromDB = Event<'DiscountApplied', { percent: string }>;

    type ShoppingCartEventFromDB =
      ProductItemAddedFromDB | DiscountAppliedFromDB;

    const upcast = (event: Event): ShoppingCartEvent => {
      switch (event.type) {
        case 'ProductItemAdded': {
          const e = event as ProductItemAddedFromDB;
          return {
            type: 'ProductItemAdded',
            data: {
              productItem: {
                productId: e.data.productItem.productId,
                quantity: Number(e.data.productItem.quantity),
                price: Number(e.data.productItem.price),
              },
            },
          };
        }
        case 'DiscountApplied': {
          const e = event as DiscountAppliedFromDB;
          return {
            type: 'DiscountApplied',
            data: { percent: Number(e.data.percent) },
          };
        }
        default:
          return event as ShoppingCartEvent;
      }
    };

    const handleCommandWithUpcast = CommandHandler<
      ShoppingCart,
      ShoppingCartEvent
    >({
      evolve,
      initialState,
      schema: { versioning: { upcast } },
    });

    void it('upcasts string to number when aggregating', async () => {
      // Given
      const shoppingCartId = randomUUID();

      await eventStore.appendToStream<ShoppingCartEventFromDB>(shoppingCartId, [
        {
          type: 'ProductItemAdded',
          data: {
            productItem: { productId: '123', quantity: '10', price: '3' },
          },
        },
      ]);

      // When
      const { newState, nextExpectedStreamVersion } =
        await handleCommandWithUpcast(eventStore, shoppingCartId, () => []);

      // Then
      assertEqual(1n, nextExpectedStreamVersion);
      assertDeepEqual(
        {
          productItems: [{ productId: '123', quantity: 10, price: 3 }],
          totalAmount: 30,
          status: 'Opened',
        },
        newState,
      );
    });
  });

  void describe('upcasting dates and bigints from JSON', () => {
    type ShoppingCartWithDatesAndBigInt = {
      productItems: PricedProductItem[];
      totalAmount: number;
      openedAt: Date;
      loyaltyPoints: bigint;
    };

    type ShoppingCartOpened = Event<
      'ShoppingCartOpened',
      { clientId: string; openedAt: Date; loyaltyPoints: bigint }
    >;

    type ShoppingCartEventWithDatesAndBigInt =
      ShoppingCartOpened | ProductItemAdded | DiscountApplied;

    type ShoppingCartOpenedFromDB = Event<
      'ShoppingCartOpened',
      { clientId: string; openedAt: string; loyaltyPoints: string }
    >;

    type ShoppingCartEventFromDB =
      ShoppingCartOpenedFromDB | ProductItemAdded | DiscountApplied;

    const upcastDatesAndBigInt = (
      event: Event,
    ): ShoppingCartEventWithDatesAndBigInt => {
      switch (event.type) {
        case 'ShoppingCartOpened': {
          const e = event as ShoppingCartOpenedFromDB;
          return {
            type: 'ShoppingCartOpened',
            data: {
              clientId: e.data.clientId,
              openedAt: new Date(e.data.openedAt),
              loyaltyPoints: BigInt(e.data.loyaltyPoints),
            },
          };
        }
        default:
          return event as ShoppingCartEventWithDatesAndBigInt;
      }
    };

    const evolveDatesAndBigInt = (
      state: ShoppingCartWithDatesAndBigInt,
      { type, data }: ShoppingCartEventWithDatesAndBigInt,
    ): ShoppingCartWithDatesAndBigInt => {
      switch (type) {
        case 'ShoppingCartOpened':
          return {
            ...state,
            openedAt: data.openedAt,
            loyaltyPoints: data.loyaltyPoints,
          };
        case 'ProductItemAdded': {
          const productItem = data.productItem;
          return {
            ...state,
            productItems: [...state.productItems, productItem],
            totalAmount:
              state.totalAmount + productItem.price * productItem.quantity,
          };
        }
        case 'DiscountApplied':
          return {
            ...state,
            totalAmount: state.totalAmount * (1 - data.percent),
          };
      }
    };

    const handleCommandWithUpcast = CommandHandler<
      ShoppingCartWithDatesAndBigInt,
      ShoppingCartEventWithDatesAndBigInt
    >({
      evolve: evolveDatesAndBigInt,
      initialState: () => ({
        productItems: [],
        totalAmount: 0,
        openedAt: new Date(0),
        loyaltyPoints: 0n,
      }),
      schema: { versioning: { upcast: upcastDatesAndBigInt } },
    });

    void it('upcasts ISO string to Date and string to BigInt when aggregating', async () => {
      // Given
      const shoppingCartId = randomUUID();
      const openedAtString = '2024-01-15T10:30:00.000Z';
      const loyaltyPointsString = '9007199254740993';

      await eventStore.appendToStream<ShoppingCartEventFromDB>(shoppingCartId, [
        {
          type: 'ShoppingCartOpened',
          data: {
            clientId: 'client-1',
            openedAt: openedAtString,
            loyaltyPoints: loyaltyPointsString,
          },
        },
        {
          type: 'ProductItemAdded',
          data: { productItem: { productId: '123', quantity: 2, price: 10 } },
        },
      ]);

      // When
      const { newState, nextExpectedStreamVersion } =
        await handleCommandWithUpcast(eventStore, shoppingCartId, () => []);

      // Then
      assertEqual(2n, nextExpectedStreamVersion);
      assertDeepEqual(new Date(openedAtString), newState.openedAt);
      assertEqual(BigInt(loyaltyPointsString), newState.loyaltyPoints);
      assertEqual(20, newState.totalAmount);
    });
  });

  void describe('readStream upcasting', () => {
    type ProductItemFromDB = {
      productId: string;
      quantity: string;
      price: string;
    };

    type ProductItemAddedFromDB = Event<
      'ProductItemAdded',
      { productItem: ProductItemFromDB }
    >;

    type ShoppingCartEventFromDB = ProductItemAddedFromDB | DiscountApplied;

    const upcast = (event: Event): ShoppingCartEvent => {
      switch (event.type) {
        case 'ProductItemAdded': {
          const e = event as ProductItemAddedFromDB;
          return {
            type: 'ProductItemAdded',
            data: {
              productItem: {
                productId: e.data.productItem.productId,
                quantity: Number(e.data.productItem.quantity),
                price: Number(e.data.productItem.price),
              },
            },
          };
        }
        default:
          return event as ShoppingCartEvent;
      }
    };

    void it('upcasts events when reading stream directly', async () => {
      // Given
      const shoppingCartId = randomUUID();

      await eventStore.appendToStream<ShoppingCartEventFromDB>(shoppingCartId, [
        {
          type: 'ProductItemAdded',
          data: {
            productItem: { productId: '123', quantity: '10', price: '3' },
          },
        },
        {
          type: 'ProductItemAdded',
          data: {
            productItem: { productId: '456', quantity: '5', price: '2' },
          },
        },
      ]);

      // When
      const { events, currentStreamVersion } =
        await eventStore.readStream<ShoppingCartEvent>(shoppingCartId, {
          schema: { versioning: { upcast } },
        });

      // Then
      assertEqual(2n, currentStreamVersion);
      assertThatArray(events).hasSize(2);

      const firstEvent = events[0]!;
      assertEqual('ProductItemAdded', firstEvent.type);
      if (firstEvent.type === 'ProductItemAdded') {
        assertEqual(10, firstEvent.data.productItem.quantity);
        assertEqual(3, firstEvent.data.productItem.price);
      }

      const secondEvent = events[1]!;
      assertEqual('ProductItemAdded', secondEvent.type);
      if (secondEvent.type === 'ProductItemAdded') {
        assertEqual(5, secondEvent.data.productItem.quantity);
        assertEqual(2, secondEvent.data.productItem.price);
      }
    });

    void it('upcasts ISO string to Date and string to BigInt when reading stream directly', async () => {
      // Given
      type ShoppingCartOpened = Event<
        'ShoppingCartOpened',
        { clientId: string; openedAt: Date; loyaltyPoints: bigint }
      >;

      type ShoppingCartOpenedFromDB = Event<
        'ShoppingCartOpened',
        { clientId: string; openedAt: string; loyaltyPoints: string }
      >;

      const upcastDatesAndBigInt = (event: Event): ShoppingCartOpened => {
        if (event.type === 'ShoppingCartOpened') {
          const e = event as ShoppingCartOpenedFromDB;
          return {
            type: 'ShoppingCartOpened',
            data: {
              clientId: e.data.clientId,
              openedAt: new Date(e.data.openedAt),
              loyaltyPoints: BigInt(e.data.loyaltyPoints),
            },
          };
        }
        return event as ShoppingCartOpened;
      };

      const shoppingCartId = randomUUID();
      const openedAtString = '2024-01-15T10:30:00.000Z';
      const loyaltyPointsString = '9007199254740993';

      await eventStore.appendToStream<ShoppingCartOpenedFromDB>(
        shoppingCartId,
        [
          {
            type: 'ShoppingCartOpened',
            data: {
              clientId: 'client-1',
              openedAt: openedAtString,
              loyaltyPoints: loyaltyPointsString,
            },
          },
        ],
      );

      // When
      const { events, currentStreamVersion } =
        await eventStore.readStream<ShoppingCartOpened>(shoppingCartId, {
          schema: { versioning: { upcast: upcastDatesAndBigInt } },
        });

      // Then
      assertEqual(1n, currentStreamVersion);
      assertThatArray(events).hasSize(1);

      const event = events[0]!;
      assertEqual('ShoppingCartOpened', event.type);
      assertDeepEqual(new Date(openedAtString), event.data.openedAt);
      assertEqual(BigInt(loyaltyPointsString), event.data.loyaltyPoints);
    });
  });
});
