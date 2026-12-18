import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertOk,
  assertThrowsAsync,
  assertTrue,
  command,
  CommandHandler,
  event,
  EventStoreBehaviours,
  ExpectedVersionConflictError,
  isExpectedVersionConflictError,
  NO_CONCURRENCY_CHECK,
  STREAM_DOES_NOT_EXIST,
  reactor,
  Scheduler,
  STREAM_EXISTS,
  ValidationError,
  WrapEventStore,
  type Event,
  type EventStore,
  type EventStoreObservabilityConfig,
  type ExpectedStreamVersion,
  type RecordedMessage,
  NoRetries,
} from '@event-driven-io/emmett';
import { randomUUID } from 'crypto';
import { v4 as uuid, v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { defaultObservabilityContextGenerator } from '@event-driven-io/almanac';
import {
  addProductItem,
  evolve,
  evolveWithMetadata,
  initialState,
  type AddProductItem,
  type AddProductItemV2,
  type PricedProductItem,
  type ProductItemAdded,
  type ProductItemAddedV2,
  type ProductItemAddedV2WithTenant,
  type ProductItemAddedV3,
  type ShoppingCart,
  type ShoppingCartEvent,
} from './shoppingCart.domain';

type TestOptions = {
  getInitialIndex: () => bigint;
  teardownHook?: () => Promise<void>;
};

export type EventStoreFactory = (
  observability?: EventStoreObservabilityConfig,
) => Promise<EventStore>;

export function testMessageIdGeneration(
  eventStoreFactory: EventStoreFactory,
  options: {
    teardownHook?: () => Promise<void>;
    supportsPrefixedMessageIds?: boolean;
  } = {},
) {
  describe('message id generation', () => {
    afterEach(async () => {
      await options.teardownHook?.();
    });

    it('uses the stream and each event in an ordinary batch to generate persisted ids', async () => {
      // Given
      const streamName = `product-${uuid()}`;
      const addedId = uuidv7();
      const removedId = uuidv7();
      const prefix =
        options.supportsPrefixedMessageIds === false ? '' : `${streamName}-`;
      const store = await eventStoreFactory({
        contextGenerator: {
          ...defaultObservabilityContextGenerator,
          generateMessageId: (context) => {
            expect(context?.streamName).toBe(streamName);
            const id =
              context?.message.type === 'ProductAdded' ? addedId : removedId;
            return options.supportsPrefixedMessageIds === false
              ? id
              : `${context?.streamName}-${id}`;
          },
        },
      });

      // When
      await store.appendToStream(streamName, [
        { type: 'ProductAdded', data: { productId: 'product-1' } },
        { type: 'ProductRemoved', data: { productId: 'product-1' } },
      ]);

      // Then
      const { events } = await store.readStream(streamName);
      expect(events.map((event) => event.metadata.messageId)).toEqual([
        `${prefix}${addedId}`,
        `${prefix}${removedId}`,
      ]);
    });

    it('passes the destination stream when the same event is appended to different streams', async () => {
      // Given
      const firstStream = `product-${uuid()}`;
      const secondStream = `product-${uuid()}`;
      const firstId = uuidv7();
      const secondId = uuidv7();
      const store = await eventStoreFactory({
        contextGenerator: {
          ...defaultObservabilityContextGenerator,
          generateMessageId: (context) => {
            expect(context?.message).toEqual({
              type: 'ProductAdded',
              data: { productId: 'product-1' },
            });
            return context?.streamName === firstStream ? firstId : secondId;
          },
        },
      });
      const event = { type: 'ProductAdded', data: { productId: 'product-1' } };

      // When
      await store.appendToStream(firstStream, [event]);
      await store.appendToStream(secondStream, [event]);

      // Then
      const first = await store.readStream(firstStream);
      const second = await store.readStream(secondStream);
      expect(first.events[0]?.metadata.messageId).toBe(firstId);
      expect(second.events[0]?.metadata.messageId).toBe(secondId);
    });

    it.each(['a returned copy', 'an in-place change'])(
      'generates the id from the original message before downcasting with %s',
      async (conversion) => {
        // Given
        const streamName = `product-${uuid()}`;
        const messageId = uuidv7();
        const store = await eventStoreFactory({
          contextGenerator: {
            ...defaultObservabilityContextGenerator,
            generateMessageId: (context) => {
              expect(context).toEqual({
                streamName,
                message: {
                  type: 'ProductAdded',
                  data: { productId: 'original-product' },
                  metadata: { tenant: 'original-tenant' },
                  schemaVersion: 2,
                },
              });
              return messageId;
            },
          },
        });

        // When
        await store.appendToStream(
          streamName,
          [
            {
              type: 'ProductAdded',
              data: { productId: 'original-product' },
              metadata: { tenant: 'original-tenant' },
              schemaVersion: 2,
            },
          ],
          {
            schema: {
              versioning: {
                downcast: (message) => {
                  const stored =
                    conversion === 'an in-place change'
                      ? message
                      : structuredClone(message);
                  stored.data.productId = 'stored-product';
                  stored.metadata.tenant = 'stored-tenant';
                  return { ...stored, schemaVersion: 1 };
                },
              },
            },
          },
        );

        // Then
        const { events } = await store.readStream(streamName);
        expect(events[0]?.metadata.messageId).toBe(messageId);
        expect(events[0]?.data).toEqual({ productId: 'stored-product' });
        expect(events[0]?.metadata).toMatchObject({ tenant: 'stored-tenant' });
        expect(events[0]?.schemaVersion).toBe(1);
      },
    );

    it('supports an existing generator that takes no arguments', async () => {
      // Given
      const messageId = uuidv7();
      const streamName = `product-${uuid()}`;
      const store = await eventStoreFactory({
        contextGenerator: {
          ...defaultObservabilityContextGenerator,
          generateMessageId: () => messageId,
        },
      });

      // When
      await store.appendToStream(streamName, [
        { type: 'ProductAdded', data: {} },
      ]);

      // Then
      const { events } = await store.readStream(streamName);
      expect(events[0]?.metadata.messageId).toBe(messageId);
    });
  });
}

export function testAggregateStream(
  eventStoreFactory: EventStoreFactory,
  options: TestOptions = {
    getInitialIndex: () => 1n,
  },
) {
  describe('aggregateStream', () => {
    let eventStore: EventStore;
    const evolveTestCases = [
      {
        evolve,
        info: 'evolve with raw event',
      },
      { evolve: evolveWithMetadata, info: 'evolve with event and metadata' },
    ];

    beforeAll(async () => {
      eventStore = await eventStoreFactory();
    });

    afterAll(async () => {
      const teardownHook = options.teardownHook;
      if (teardownHook) await teardownHook();
    });

    for (const testCase of evolveTestCases) {
      it(`When called with 'to' allows time traveling using ${testCase.info}`, async () => {
        // Given
        const productItem: PricedProductItem = {
          productId: 'p123',
          quantity: 10,
          price: 3,
        };
        const discount = 10;
        const shoppingCartId = uuid();

        await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
          { type: 'ProductItemAdded', data: { productItem } },
        ]);
        await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
          { type: 'ProductItemAdded', data: { productItem } },
        ]);
        await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
          {
            type: 'DiscountApplied',
            data: { percent: discount, couponId: uuid() },
          },
        ]);

        // When
        const resultAt1 = await eventStore.aggregateStream(shoppingCartId, {
          evolve: testCase.evolve,
          initialState,
          read: { to: 1n },
        });
        const resultAt2 = await eventStore.aggregateStream(shoppingCartId, {
          evolve: testCase.evolve,
          initialState,
          read: { to: 2n },
        });
        const resultAt3 = await eventStore.aggregateStream(shoppingCartId, {
          evolve: testCase.evolve,
          initialState,
          read: { to: 3n },
        });

        // Then
        assertOk(resultAt1);
        assertOk(resultAt2);
        assertOk(resultAt3);

        assertEqual(options.getInitialIndex(), resultAt1.currentStreamVersion);
        assertDeepEqual(
          {
            productItems: [productItem],
            totalAmount: 30,
          },
          resultAt1.state,
        );

        assertEqual(
          options.getInitialIndex() + 1n,
          resultAt2.currentStreamVersion,
        );
        assertDeepEqual(
          {
            productItems: [productItem, productItem],
            totalAmount: 60,
          },
          resultAt2.state,
        );

        assertEqual(
          options.getInitialIndex() + 2n,
          resultAt3.currentStreamVersion,
        );
        assertDeepEqual(
          {
            productItems: [productItem, productItem],
            totalAmount: 54,
          },
          resultAt3.state,
        );
      });
    }

    it(`When called with 'from' and 'to' reads only the events in between`, async () => {
      // Given
      const productItem: PricedProductItem = {
        productId: 'p123',
        quantity: 10,
        price: 3,
      };
      const shoppingCartId = uuid();

      await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
        { type: 'ProductItemAdded', data: { productItem } },
        { type: 'ProductItemAdded', data: { productItem } },
        { type: 'ProductItemAdded', data: { productItem } },
      ]);

      // When
      const result = await eventStore.aggregateStream(shoppingCartId, {
        evolve,
        initialState,
        read: {
          from: options.getInitialIndex() + 1n,
          to: options.getInitialIndex() + 1n,
        },
      });

      // Then
      assertEqual(options.getInitialIndex() + 1n, result.currentStreamVersion);
      assertDeepEqual(
        {
          productItems: [productItem],
          totalAmount: 30,
        },
        result.state,
      );
    });
  });
}

export function testReadStream(
  eventStoreFactory: EventStoreFactory,
  options: TestOptions = {
    getInitialIndex: () => 1n,
  },
) {
  describe('readStream', () => {
    let eventStore: EventStore;
    const productItem: PricedProductItem = {
      productId: 'p123',
      quantity: 10,
      price: 3,
    };

    beforeAll(async () => {
      eventStore = await eventStoreFactory();
    });

    afterAll(async () => {
      const teardownHook = options.teardownHook;
      if (teardownHook) await teardownHook();
    });

    const streamWithThreeEvents = async () => {
      const streamName = uuid();
      await eventStore.appendToStream<ShoppingCartEvent>(streamName, [
        { type: 'ProductItemAdded', data: { productItem } },
        { type: 'ProductItemAdded', data: { productItem } },
        { type: 'ProductItemAdded', data: { productItem } },
      ]);
      return streamName;
    };

    it(`Returns the version of the whole stream when reading only part of it`, async () => {
      // Given
      const streamName = await streamWithThreeEvents();
      const first = options.getInitialIndex();

      // When
      const result = await eventStore.readStream(streamName, {
        from: first + 1n,
        to: first + 1n,
      });

      // Then
      assertEqual(1, result.events.length);
      assertEqual(first + 1n, result.events[0]!.metadata.streamPosition);
      assertEqual(first + 2n, result.currentStreamVersion);
      assertTrue(result.streamExists);
    });

    it(`Returns the version of the whole stream when reading a limited number of events`, async () => {
      // Given
      const streamName = await streamWithThreeEvents();
      const first = options.getInitialIndex();

      // When
      const result = await eventStore.readStream(streamName, {
        from: first,
        maxCount: 1n,
      });

      // Then
      assertEqual(first, result.events[0]!.metadata.streamPosition);
      assertEqual(first + 2n, result.currentStreamVersion);
    });

    it(`Says the stream exists when the part read holds no events`, async () => {
      // Given
      const streamName = await streamWithThreeEvents();
      const first = options.getInitialIndex();

      // When
      const result = await eventStore.readStream(streamName, {
        from: first + 10n,
      });

      // Then
      assertEqual(0, result.events.length);
      assertEqual(first + 2n, result.currentStreamVersion);
      assertTrue(result.streamExists);
    });

    it(`Says a stream without events does not exist`, async () => {
      // When
      const result = await eventStore.readStream(uuid());

      // Then
      assertEqual(0, result.events.length);
      assertFalse(result.streamExists);
    });
  });
}

export function testCommandHandling(
  eventStoreFactory: EventStoreFactory,
  options: TestOptions = {
    getInitialIndex: () => 1n,
  },
) {
  describe('Command handling', () => {
    let eventStore: EventStore;

    const handleCommand = CommandHandler<ShoppingCart, ShoppingCartEvent>({
      evolve,
      initialState,
    });

    beforeAll(async () => {
      eventStore = await eventStoreFactory();
    });

    afterAll(async () => {
      const teardownHook = options.teardownHook;
      if (teardownHook) await teardownHook();
    });

    it('Rejects a command when another writer creates the stream after its state was read', async () => {
      // Given
      const streamName = randomUUID();
      const event: ShoppingCartEvent = {
        type: 'ProductItemAdded',
        data: {
          productItem: { productId: '123', quantity: 1, price: 3 },
        },
      };

      // When / Then
      await assertThrowsAsync(
        () =>
          handleCommand(
            eventStore,
            streamName,
            async () => {
              await eventStore.appendToStream(streamName, [event]);
              return [event];
            },
            { retry: NoRetries },
          ),
        isExpectedVersionConflictError,
      );

      const result = await eventStore.readStream(streamName);
      assertEqual(1, result.events.length);
    });

    it('Correctly handles no retries on version conflict when retry is disabled', async () => {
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
      const conflictingStore = WrapEventStore(eventStore, {
        behaviours: [conflicts],
      });
      let tried = 0;

      conflicts.times(1);

      // When / Then
      const error = await assertThrowsAsync(
        async () => {
          await handleCommand(
            conflictingStore,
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

      assertTrue(isExpectedVersionConflictError(error));

      assertEqual(1, tried);
    });
  });
}

export function testAppendToStream(
  eventStoreFactory: EventStoreFactory,
  options?: { teardownHook?: () => Promise<void> },
) {
  describe('appendToStream', () => {
    let eventStore: EventStore;
    beforeAll(async () => {
      eventStore = await eventStoreFactory();
    });

    afterAll(async () => {
      const teardownHook = options?.teardownHook;
      if (teardownHook) await teardownHook();
    });

    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    const expectations: {
      whenMissing: string;
      whenExisting: string;
      version: (current: bigint) => ExpectedStreamVersion | undefined;
      acceptsMissing: boolean;
      acceptsExisting: boolean;
    }[] = [
      {
        whenMissing: 'Creates a stream when STREAM_DOES_NOT_EXIST is specified',
        whenExisting:
          'Rejects appending to an existing stream when STREAM_DOES_NOT_EXIST is specified',
        version: () => STREAM_DOES_NOT_EXIST,
        acceptsMissing: true,
        acceptsExisting: false,
      },
      {
        whenMissing:
          'Rejects creating a stream when STREAM_EXISTS is specified',
        whenExisting:
          'Appends to an existing stream when STREAM_EXISTS is specified',
        version: () => STREAM_EXISTS,
        acceptsMissing: false,
        acceptsExisting: true,
      },
      {
        whenMissing: 'Creates a stream when concurrency checks are disabled',
        whenExisting:
          'Appends to an existing stream when concurrency checks are disabled',
        version: () => NO_CONCURRENCY_CHECK,
        acceptsMissing: true,
        acceptsExisting: true,
      },
      {
        whenMissing: 'Creates a stream when no expected version is provided',
        whenExisting:
          'Appends to an existing stream when no expected version is provided',
        version: () => undefined,
        acceptsMissing: true,
        acceptsExisting: true,
      },
      {
        whenMissing:
          'Creates a stream when the expected version matches an empty stream',
        whenExisting:
          'Appends events when the expected version matches the current stream version',
        version: (current) => current,
        acceptsMissing: true,
        acceptsExisting: true,
      },
      {
        whenMissing:
          'Rejects creating a stream when the expected version does not match an empty stream',
        whenExisting:
          'Rejects appending events when the expected version differs from the current stream version',
        version: (current) => current + 1n,
        acceptsMissing: false,
        acceptsExisting: false,
      },
    ];

    describe.each([
      { streamState: 'missing', exists: false },
      { streamState: 'existing', exists: true },
    ])('$streamState stream', ({ exists }) => {
      for (const expectation of expectations) {
        it(
          exists ? expectation.whenExisting : expectation.whenMissing,
          async () => {
            // Given
            const streamName = randomUUID();
            const event: ShoppingCartEvent = {
              type: 'ProductItemAdded',
              data: { productItem },
            };

            if (exists) await eventStore.appendToStream(streamName, [event]);

            const before = await eventStore.readStream(streamName);
            const append = () =>
              eventStore.appendToStream(streamName, [event, event], {
                expectedStreamVersion: expectation.version(
                  before.currentStreamVersion,
                ),
              });
            const accepts = exists
              ? expectation.acceptsExisting
              : expectation.acceptsMissing;

            // When / Then
            if (!accepts) {
              await assertThrowsAsync(append, isExpectedVersionConflictError);

              const after = await eventStore.readStream(streamName);
              assertEqual(before.streamExists, after.streamExists);
              assertEqual(
                before.currentStreamVersion,
                after.currentStreamVersion,
              );
              assertDeepEqual(before.events, after.events);
              return;
            }

            const result = await append();
            const after = await eventStore.readStream(streamName);

            assertEqual(!exists, result.createdNewStream);
            assertEqual(
              before.currentStreamVersion + 2n,
              result.nextExpectedStreamVersion,
            );
            assertEqual(
              result.nextExpectedStreamVersion,
              after.currentStreamVersion,
            );
            assertEqual(before.events.length + 2, after.events.length);
            assertDeepEqual(
              [
                before.currentStreamVersion + 1n,
                before.currentStreamVersion + 2n,
              ],
              after.events
                .slice(-2)
                .map((message) => message.metadata.streamPosition),
            );
          },
        );
      }
    });

    it('Returns createdNewStream true when the append creates the stream', async () => {
      // Given
      const shoppingCartId = randomUUID();

      // When
      const result = await eventStore.appendToStream<ShoppingCartEvent>(
        shoppingCartId,
        [{ type: 'ProductItemAdded', data: { productItem } }],
      );

      // Then
      assertTrue(result.createdNewStream);
    });

    it('Returns createdNewStream false when appending to an existing stream', async () => {
      // Given
      const shoppingCartId = randomUUID();

      await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
        { type: 'ProductItemAdded', data: { productItem } },
      ]);

      // When
      const result = await eventStore.appendToStream<ShoppingCartEvent>(
        shoppingCartId,
        [{ type: 'ProductItemAdded', data: { productItem } }],
      );

      // Then
      assertFalse(result.createdNewStream);
    });
  });
}

export function testStreamExists(
  eventStoreFactory: EventStoreFactory,
  options?: { teardownHook?: () => Promise<void> },
) {
  describe('streamExists', () => {
    let eventStore: EventStore;
    beforeAll(async () => {
      eventStore = await eventStoreFactory();
    });

    afterAll(async () => {
      const teardownHook = options?.teardownHook;
      if (teardownHook) await teardownHook();
    });

    it('Returns true when stream exists and is the only stream', async () => {
      // Given
      const productItem: PricedProductItem = {
        productId: '123',
        quantity: 10,
        price: 3,
      };

      const shoppingCartId = randomUUID();

      await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
        { type: 'ProductItemAdded', data: { productItem } },
      ]);

      // When / Then
      assertTrue(await eventStore.streamExists(shoppingCartId));
    });

    it('Returns true when stream exists through a wrapped store', async () => {
      // Given
      const productItem: PricedProductItem = {
        productId: '123',
        quantity: 10,
        price: 3,
      };

      const shoppingCartId = randomUUID();
      const wrapped = WrapEventStore(eventStore);

      await wrapped.setup<ShoppingCartEvent>(shoppingCartId, [
        { type: 'ProductItemAdded', data: { productItem } },
      ]);

      // When / Then
      assertTrue(await wrapped.streamExists(shoppingCartId));
    });

    it('Returns false when does not stream exist and there are no other streams', async () => {
      // Given
      const shoppingCartId = randomUUID();

      // When / Then
      assertFalse(await eventStore.streamExists(shoppingCartId));
    });

    it('Returns true when stream exists and there are other streams', async () => {
      // Given
      const productItemA: PricedProductItem = {
        productId: '123',
        quantity: 10,
        price: 3,
      };
      const productItemB: PricedProductItem = {
        productId: '321',
        quantity: 20,
        price: 6,
      };

      const shoppingCartIdA = randomUUID();
      const shoppingCartIdB = randomUUID();

      await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartIdA, [
        { type: 'ProductItemAdded', data: { productItem: productItemA } },
      ]);
      await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartIdB, [
        { type: 'ProductItemAdded', data: { productItem: productItemB } },
      ]);

      // When / Then
      assertTrue(await eventStore.streamExists(shoppingCartIdA));
      assertTrue(await eventStore.streamExists(shoppingCartIdB));
    });

    it('Returns false when stream does not exist but there are other streams', async () => {
      // Given
      const existingProductItem: PricedProductItem = {
        productId: '123',
        quantity: 10,
        price: 3,
      };

      const existingShoppingCartId = randomUUID();

      await eventStore.appendToStream<ShoppingCartEvent>(
        existingShoppingCartId,
        [
          {
            type: 'ProductItemAdded',
            data: { productItem: existingProductItem },
          },
        ],
      );

      const nonExistingShoppingCartId = randomUUID();

      // When / Then
      assertFalse(await eventStore.streamExists(nonExistingShoppingCartId));
      assertTrue(await eventStore.streamExists(existingShoppingCartId));
    });
  });
}

type SchemaVersionTestOptions = TestOptions & {
  storeMetadata: Record<string, unknown>;
};

const schemaVersionTestDefaults: SchemaVersionTestOptions = {
  getInitialIndex: () => 1n,
  storeMetadata: {},
};

const recordedMetadataMatcher =
  (options: SchemaVersionTestOptions) =>
  (
    streamName: string,
    offset: bigint,
    userMetadata: Record<string, unknown> = {},
  ) => ({
    ...userMetadata,
    streamName,
    streamPosition: options.getInitialIndex() + offset,
    messageId: expect.any(String) as unknown,
    ...options.storeMetadata,
  });

export function testSchemaVersion(
  eventStoreFactory: EventStoreFactory,
  options: SchemaVersionTestOptions = schemaVersionTestDefaults,
) {
  describe('Schema version', () => {
    let eventStore: EventStore;
    const recordedMetadata = recordedMetadataMatcher(options);

    beforeAll(async () => {
      eventStore = await eventStoreFactory();
    });

    afterAll(async () => {
      const teardownHook = options.teardownHook;
      if (teardownHook) await teardownHook();
    });

    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    const productItemAddedV1 = event<ProductItemAdded>('ProductItemAdded', {
      productItem,
    });

    const productItemAddedV2 = event<ProductItemAddedV2>(
      'ProductItemAdded',
      { productItem, currency: 'USD' },
      2,
    );

    it('Records the schema version of an appended event', async () => {
      // Given
      const streamName = randomUUID();

      // When
      await eventStore.appendToStream(streamName, [productItemAddedV2]);

      // Then
      const { events } = await eventStore.readStream(streamName);
      expect(events).toEqual([
        {
          type: 'ProductItemAdded',
          data: { productItem, currency: 'USD' },
          kind: 'Event',
          schemaVersion: 2,
          metadata: recordedMetadata(streamName, 0n),
        },
      ]);
    });

    it('Records the own schema version of each event appended in one call', async () => {
      // Given
      const streamName = randomUUID();
      const productItemAddedV3 = event<ProductItemAddedV3>(
        'ProductItemAdded',
        { productItem, currency: 'USD', addedBy: 'john' },
        3,
      );

      // When
      await eventStore.appendToStream<
        ProductItemAdded | ProductItemAddedV2 | ProductItemAddedV3
      >(streamName, [
        productItemAddedV1,
        productItemAddedV2,
        productItemAddedV3,
      ]);

      // Then
      const { events } = await eventStore.readStream(streamName);
      expect(events).toEqual([
        {
          type: 'ProductItemAdded',
          data: { productItem },
          kind: 'Event',
          schemaVersion: 1,
          metadata: recordedMetadata(streamName, 0n),
        },
        {
          type: 'ProductItemAdded',
          data: { productItem, currency: 'USD' },
          kind: 'Event',
          schemaVersion: 2,
          metadata: recordedMetadata(streamName, 1n),
        },
        {
          type: 'ProductItemAdded',
          data: { productItem, currency: 'USD', addedBy: 'john' },
          kind: 'Event',
          schemaVersion: 3,
          metadata: recordedMetadata(streamName, 2n),
        },
      ]);
    });

    it('Records version 1 for an event appended without a schema version', async () => {
      // Given
      const streamName = randomUUID();

      // When
      await eventStore.appendToStream(streamName, [productItemAddedV1]);

      // Then
      const { events } = await eventStore.readStream(streamName);
      expect(events).toEqual([
        {
          type: 'ProductItemAdded',
          data: { productItem },
          kind: 'Event',
          schemaVersion: 1,
          metadata: recordedMetadata(streamName, 0n),
        },
      ]);
    });

    const withMetadataSchemaVersion = (
      metadataSchemaVersion: string,
      schemaVersion?: number,
    ): Event<
      'ProductItemAdded',
      { productItem: PricedProductItem },
      { schemaVersion: string },
      number
    > => ({
      type: 'ProductItemAdded',
      data: { productItem },
      metadata: { schemaVersion: metadataSchemaVersion },
      ...(schemaVersion === undefined ? {} : { schemaVersion }),
    });

    for (const {
      criterion,
      metadataSchemaVersion,
      schemaVersion,
      recorded,
    } of [
      {
        criterion:
          'Takes the metadata version when the top-level one is missing',
        metadataSchemaVersion: '2',
        schemaVersion: undefined,
        recorded: 2,
      },
      {
        criterion: 'Falls back to version 1 for a non-numeric metadata version',
        metadataSchemaVersion: 'v2',
        schemaVersion: undefined,
        recorded: 1,
      },
      {
        criterion: 'Keeps the top-level version over the metadata one',
        metadataSchemaVersion: '2',
        schemaVersion: 3,
        recorded: 3,
      },
    ]) {
      it(criterion, async () => {
        // Given
        const streamName = randomUUID();

        // When
        await eventStore.appendToStream(streamName, [
          withMetadataSchemaVersion(metadataSchemaVersion, schemaVersion),
        ]);

        // Then
        const { events } = await eventStore.readStream(streamName);
        expect(events).toEqual([
          {
            type: 'ProductItemAdded',
            data: { productItem },
            kind: 'Event',
            schemaVersion: recorded,
            metadata: recordedMetadata(streamName, 0n),
          },
        ]);
        expect(events[0]!.metadata).not.toHaveProperty('schemaVersion');
      });
    }

    it('Passes the recorded schema version to evolve when aggregating', async () => {
      // Given
      const streamName = randomUUID();
      await eventStore.appendToStream(streamName, [productItemAddedV2]);

      // When
      const { state } = await eventStore.aggregateStream(streamName, {
        evolve: (
          evolved: RecordedMessage<ProductItemAddedV2>[],
          recorded: RecordedMessage<ProductItemAddedV2>,
        ) => [...evolved, recorded],
        initialState: (): RecordedMessage<ProductItemAddedV2>[] => [],
      });

      // Then
      expect(state).toEqual([
        {
          type: 'ProductItemAdded',
          data: { productItem, currency: 'USD' },
          kind: 'Event',
          schemaVersion: 2,
          metadata: recordedMetadata(streamName, 0n),
        },
      ]);
    });

    it('Records the schema version of an appended command', async () => {
      // Given
      const streamName = randomUUID();
      const addProductItem = command<AddProductItemV2>(
        'AddProductItem',
        { productItem, currency: 'USD' },
        2,
      );

      // When
      await eventStore.appendToStream(streamName, [
        addProductItem,
      ] as unknown as Event[]);

      // Then
      const { events } = await eventStore.readStream(streamName);
      expect(events).toEqual([
        {
          type: 'AddProductItem',
          data: { productItem, currency: 'USD' },
          kind: 'Command',
          schemaVersion: 2,
          metadata: recordedMetadata(streamName, 0n),
        },
      ]);
    });

    it('Keeps user metadata and leaves schema version out of recorded metadata', async () => {
      // Given
      const streamName = randomUUID();
      const withTenant = event<ProductItemAddedV2WithTenant>(
        'ProductItemAdded',
        { productItem, currency: 'USD' },
        { tenantId: 'acme' },
        2,
      );

      // When
      await eventStore.appendToStream(streamName, [withTenant]);

      // Then
      const { events } = await eventStore.readStream(streamName);
      expect(events).toEqual([
        {
          type: 'ProductItemAdded',
          data: { productItem, currency: 'USD' },
          kind: 'Event',
          schemaVersion: 2,
          metadata: recordedMetadata(streamName, 0n, { tenantId: 'acme' }),
        },
      ]);
      expect(events[0]!.metadata).not.toHaveProperty('schemaVersion');
    });

    for (const { criterion, metadataSchemaVersion, schemaVersion } of [
      {
        criterion: 'Rejects an append with schema version 0',
        metadataSchemaVersion: '2',
        schemaVersion: 0,
      },
      {
        criterion: 'Rejects an append with schema version -1',
        metadataSchemaVersion: '2',
        schemaVersion: -1,
      },
      {
        criterion: 'Rejects an append with schema version 1.5',
        metadataSchemaVersion: '2',
        schemaVersion: 1.5,
      },
      {
        criterion:
          'Rejects an append with metadata version 0 when the top-level one is missing',
        metadataSchemaVersion: '0',
        schemaVersion: undefined,
      },
    ]) {
      it(criterion, async () => {
        // Given
        const streamName = randomUUID();

        // When / Then
        await assertThrowsAsync(
          () =>
            eventStore.appendToStream(streamName, [
              withMetadataSchemaVersion(metadataSchemaVersion, schemaVersion),
            ]),
          (error) => error instanceof ValidationError,
        );

        const { events } = await eventStore.readStream(streamName);
        expect(events).toEqual([]);
      });
    }

    it('Reads the schema version returned by the upcaster', async () => {
      // Given
      const streamName = randomUUID();
      await eventStore.appendToStream(streamName, [productItemAddedV1]);

      // When
      const { events } = await eventStore.readStream<
        ProductItemAddedV2,
        ProductItemAdded
      >(streamName, {
        schema: {
          versioning: {
            upcast: (stored: ProductItemAdded) =>
              event<ProductItemAddedV2>(
                'ProductItemAdded',
                { productItem: stored.data.productItem, currency: 'USD' },
                2,
              ),
          },
        },
      });

      // Then
      expect(events).toEqual([
        {
          type: 'ProductItemAdded',
          data: { productItem, currency: 'USD' },
          kind: 'Event',
          schemaVersion: 2,
          metadata: recordedMetadata(streamName, 0n),
        },
      ]);
    });

    it('Reads version 1 when the upcaster returns only type and data', async () => {
      // Given
      const streamName = randomUUID();
      await eventStore.appendToStream(streamName, [productItemAddedV1]);

      // When
      const { events } = await eventStore.readStream<ProductItemAdded>(
        streamName,
        {
          schema: {
            versioning: {
              upcast: (stored: ProductItemAdded): ProductItemAdded => ({
                type: 'ProductItemAdded',
                data: {
                  productItem: {
                    ...stored.data.productItem,
                    price: stored.data.productItem.price * 100,
                  },
                },
              }),
            },
          },
        },
      );

      // Then
      expect(events).toEqual([
        {
          type: 'ProductItemAdded',
          data: { productItem: { ...productItem, price: 300 } },
          kind: 'Event',
          schemaVersion: 1,
          metadata: recordedMetadata(streamName, 0n),
        },
      ]);
    });

    it('Keeps the recorded schema version when the upcaster returns the event unchanged', async () => {
      // Given
      const streamName = randomUUID();
      await eventStore.appendToStream(streamName, [productItemAddedV2]);

      // When
      const { events } = await eventStore.readStream<ProductItemAddedV2>(
        streamName,
        {
          schema: {
            versioning: {
              upcast: (stored: ProductItemAddedV2) => stored,
            },
          },
        },
      );

      // Then
      expect(events).toEqual([
        {
          type: 'ProductItemAdded',
          data: { productItem, currency: 'USD' },
          kind: 'Event',
          schemaVersion: 2,
          metadata: recordedMetadata(streamName, 0n),
        },
      ]);
    });

    it('Records the schema version returned by the downcaster', async () => {
      // Given
      const streamName = randomUUID();

      // When
      await eventStore.appendToStream<ProductItemAddedV2, ProductItemAdded>(
        streamName,
        [productItemAddedV2],
        {
          schema: {
            versioning: {
              downcast: (current: ProductItemAddedV2): ProductItemAdded => ({
                type: 'ProductItemAdded',
                data: { productItem: current.data.productItem },
                schemaVersion: 1,
              }),
            },
          },
        },
      );

      // Then
      const { events } = await eventStore.readStream(streamName);
      expect(events).toEqual([
        {
          type: 'ProductItemAdded',
          data: { productItem },
          kind: 'Event',
          schemaVersion: 1,
          metadata: recordedMetadata(streamName, 0n),
        },
      ]);
    });

    it('Records version 1 when the downcaster returns only type and data', async () => {
      // Given
      const streamName = randomUUID();

      // When
      await eventStore.appendToStream<ProductItemAddedV2, ProductItemAdded>(
        streamName,
        [productItemAddedV2],
        {
          schema: {
            versioning: {
              downcast: (current: ProductItemAddedV2): ProductItemAdded => ({
                type: 'ProductItemAdded',
                data: { productItem: current.data.productItem },
              }),
            },
          },
        },
      );

      // Then
      const { events } = await eventStore.readStream(streamName);
      expect(events).toEqual([
        {
          type: 'ProductItemAdded',
          data: { productItem },
          kind: 'Event',
          schemaVersion: 1,
          metadata: recordedMetadata(streamName, 0n),
        },
      ]);
    });

    it('Records the schema version of each result of a downcaster that returns either version', async () => {
      // Given
      const streamName = randomUUID();
      const productItemAddedV2InEuro = event<ProductItemAddedV2>(
        'ProductItemAdded',
        { productItem, currency: 'EUR' },
        2,
      );

      // When
      await eventStore.appendToStream<
        ProductItemAddedV2,
        ProductItemAdded | ProductItemAddedV2
      >(streamName, [productItemAddedV2, productItemAddedV2InEuro], {
        schema: {
          versioning: {
            downcast: (
              current: ProductItemAddedV2,
            ): ProductItemAdded | ProductItemAddedV2 =>
              current.data.currency === 'USD'
                ? {
                    type: 'ProductItemAdded',
                    data: { productItem: current.data.productItem },
                  }
                : current,
          },
        },
      });

      // Then
      const { events } = await eventStore.readStream(streamName);
      expect(events).toEqual([
        {
          type: 'ProductItemAdded',
          data: { productItem },
          kind: 'Event',
          schemaVersion: 1,
          metadata: recordedMetadata(streamName, 0n),
        },
        {
          type: 'ProductItemAdded',
          data: { productItem, currency: 'EUR' },
          kind: 'Event',
          schemaVersion: 2,
          metadata: recordedMetadata(streamName, 1n),
        },
      ]);
    });

    it('Records the schema version of an event returned by a command handler', async () => {
      // Given
      const streamName = randomUUID();
      const handle = CommandHandler<ProductItemAddedV2[], ProductItemAddedV2>({
        evolve: (evolved, recorded) => [...evolved, recorded],
        initialState: () => [],
      });

      // When
      await handle(eventStore, streamName, () => productItemAddedV2);

      // Then
      const { events } = await eventStore.readStream(streamName);
      expect(events).toEqual([
        {
          type: 'ProductItemAdded',
          data: { productItem, currency: 'USD' },
          kind: 'Event',
          schemaVersion: 2,
          metadata: recordedMetadata(streamName, 0n),
        },
      ]);
    });

    it('Evolves upcasted events with the schema version from the command handler upcaster', async () => {
      // Given
      const streamName = randomUUID();
      await eventStore.appendToStream(streamName, [productItemAddedV1]);

      const handle = CommandHandler<
        ProductItemAddedV2[],
        ProductItemAddedV2,
        ProductItemAdded
      >({
        evolve: (evolved, recorded) => [...evolved, recorded],
        initialState: () => [],
        schema: {
          versioning: {
            upcast: (stored: ProductItemAdded) =>
              event<ProductItemAddedV2>(
                'ProductItemAdded',
                { productItem: stored.data.productItem, currency: 'USD' },
                2,
              ),
          },
        },
      });

      // When
      const { newState } = await handle(eventStore, streamName, () => []);

      // Then
      expect(newState).toEqual([
        {
          type: 'ProductItemAdded',
          data: { productItem, currency: 'USD' },
          kind: 'Event',
          schemaVersion: 2,
          metadata: recordedMetadata(streamName, 0n),
        },
      ]);
    });
  });
}

export function testConsumerSchemaVersion(
  eventStoreFactory: EventStoreFactory,
  options: SchemaVersionTestOptions = schemaVersionTestDefaults,
) {
  describe('Consumer schema version', () => {
    let eventStore: EventStore;
    const recordedMetadata = recordedMetadataMatcher(options);

    beforeAll(async () => {
      eventStore = await eventStoreFactory();
    });

    afterAll(async () => {
      const teardownHook = options.teardownHook;
      if (teardownHook) await teardownHook();
    });

    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    const consumeStream = async <MessageType extends Event>(
      streamName: string,
      messages: Event[],
      upcast?: (stored: Event) => MessageType,
    ): Promise<RecordedMessage<MessageType>[]> => {
      const consumer = eventStore.consumer<MessageType>({
        scheduler: Scheduler.fixed(),
      });
      const received: RecordedMessage<MessageType>[] = [];

      consumer.reactor(
        reactor<MessageType>({
          processorId: randomUUID(),
          checkpoints: 'DISABLED',
          eachMessage: (message) => {
            if (message.metadata.streamName === streamName)
              received.push(message);
          },
          ...(upcast
            ? { messageOptions: { schema: { versioning: { upcast } } } }
            : {}),
        }),
      );

      const consumerPromise = consumer.start();
      try {
        await consumer.whenStarted();
        await eventStore.appendToStream(streamName, messages);
        await consumer.whenCaughtUp();
      } finally {
        await consumer.close();
        await consumerPromise;
      }

      return received;
    };

    it('Delivers the recorded schema version to a consumer', async () => {
      // Given
      const streamName = randomUUID();

      // When
      const received = await consumeStream<ProductItemAddedV2>(streamName, [
        event<ProductItemAddedV2>(
          'ProductItemAdded',
          { productItem, currency: 'USD' },
          2,
        ),
      ]);

      // Then
      expect(received).toEqual([
        {
          type: 'ProductItemAdded',
          data: { productItem, currency: 'USD' },
          kind: 'Event',
          schemaVersion: 2,
          metadata: recordedMetadata(streamName, 0n),
        },
      ]);
    });

    it('Delivers the schema version returned by the consumer upcaster', async () => {
      // Given
      const streamName = randomUUID();

      // When
      const received = await consumeStream<ProductItemAddedV2>(
        streamName,
        [event<ProductItemAdded>('ProductItemAdded', { productItem })],
        (stored) =>
          stored.type === 'ProductItemAdded' && stored.schemaVersion !== 2
            ? event<ProductItemAddedV2>(
                'ProductItemAdded',
                {
                  productItem: (stored as ProductItemAdded).data.productItem,
                  currency: 'USD',
                },
                2,
              )
            : (stored as ProductItemAddedV2),
      );

      // Then
      expect(received).toEqual([
        {
          type: 'ProductItemAdded',
          data: { productItem, currency: 'USD' },
          kind: 'Event',
          schemaVersion: 2,
          metadata: recordedMetadata(streamName, 0n),
        },
      ]);
    });
  });
}

export function testConsumerBehaviours(
  eventStoreFactory: EventStoreFactory,
  options?: { teardownHook?: () => Promise<void> },
) {
  describe('Consumer behaviours', () => {
    let eventStore: EventStore;

    beforeAll(async () => {
      eventStore = await eventStoreFactory();
    });

    afterAll(async () => {
      const teardownHook = options?.teardownHook;
      if (teardownHook) await teardownHook();
    });

    const productAdded = (productId: string) =>
      event<ProductItemAdded>('ProductItemAdded', {
        productItem: { productId, quantity: 1, price: 3 },
      });

    const consumeNewMessages = async (
      wrapped: EventStore,
      streamName: string,
      steps: () => Promise<void>,
      whileCatchingUp?: () => Promise<void>,
      scheduler: Scheduler = Scheduler.fixed(),
    ): Promise<string[]> => {
      const consumer = wrapped.consumer<ProductItemAdded>({ scheduler });
      const handled: string[] = [];

      consumer.reactor(
        reactor<ProductItemAdded>({
          processorId: randomUUID(),
          checkpoints: 'DISABLED',
          startFrom: 'END',
          eachMessage: (message) => {
            if (message.metadata.streamName === streamName)
              handled.push(message.data.productItem.productId);
          },
        }),
      );

      const consumerPromise = consumer.start();
      try {
        await consumer.whenStarted();
        await steps();
        const caughtUp = consumer.whenCaughtUp();
        await whileCatchingUp?.();
        await caughtUp;
      } finally {
        await consumer.close();
        await consumerPromise;
      }

      return handled;
    };

    it('Skips a message the consumer delivers twice', async () => {
      // Given
      const redelivery = EventStoreBehaviours.deliversTwice();
      const streamName = randomUUID();
      const deliveries = EventStoreBehaviours.recordsDeliveries();
      const wrapped = WrapEventStore(eventStore, {
        behaviours: [redelivery, deliveries],
      });

      // When
      const handled = await consumeNewMessages(
        wrapped,
        streamName,
        async () => {
          redelivery.times(1);
          await wrapped.appendToStream(streamName, [
            productAdded('first'),
            productAdded('second'),
          ]);
        },
      );

      // Then
      assertEqual(
        3,
        deliveries.messages.filter(
          ({ metadata }) => metadata.streamName === streamName,
        ).length,
      );
      assertDeepEqual(['first', 'second'], handled);
    });

    it('Waits for a message delivered late before the consumer caught up', async () => {
      // Given
      const scheduler = Scheduler.fixed();
      const lateDelivery = EventStoreBehaviours.deliversLate({
        delayInMs: 200,
        scheduler,
      });
      const wrapped = WrapEventStore(eventStore, {
        behaviours: [lateDelivery],
      });
      const streamName = randomUUID();

      // When
      const handled = await consumeNewMessages(
        wrapped,
        streamName,
        async () => {
          lateDelivery.times(1);
          await wrapped.appendToStream(streamName, [productAdded('first')]);
          await scheduler.advanceUntil(lateDelivery.held);
        },
        () => scheduler.advanceBy(200),
        scheduler,
      );

      // Then
      assertDeepEqual(['first'], handled);
    });

    it('Reads again after a read failed with a transient error', async () => {
      // Given
      const readFailures = EventStoreBehaviours.failsOnTheNextReads();
      const wrapped = WrapEventStore(eventStore, {
        behaviours: [readFailures],
      });
      const streamName = randomUUID();

      readFailures.times(1);

      // When
      const handled = await consumeNewMessages(
        wrapped,
        streamName,
        async () => {
          await wrapped.appendToStream(streamName, [productAdded('first')]);
        },
      );

      // Then
      assertDeepEqual(['first'], handled);
    });

    it('Stops the consumer on a read that failed with an error that cannot clear', async () => {
      // Given
      const readFailures = EventStoreBehaviours.failsOnTheNextReads();
      const wrapped = WrapEventStore(eventStore, {
        behaviours: [readFailures],
      });
      const invalidQuery = new ValidationError('The query is invalid');
      const consumer = wrapped.consumer({ scheduler: Scheduler.fixed() });
      consumer.reactor(
        reactor({
          processorId: randomUUID(),
          checkpoints: 'DISABLED',
          startFrom: 'END',
          eachMessage: () => {},
        }),
      );

      readFailures.times(1, invalidQuery);

      // When / Then
      try {
        await assertThrowsAsync(
          () => consumer.start(),
          (error) => error === invalidQuery,
        );
      } finally {
        await consumer.close();
      }
    });
  });
}
