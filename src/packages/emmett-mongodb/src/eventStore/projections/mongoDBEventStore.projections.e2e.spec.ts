import {
  assertDeepEqual,
  assertEqual,
  assertIsNotNull,
  assertNotEqual,
  Clock,
  type Closeable,
  type Event,
  projections,
  STREAM_DOES_NOT_EXIST,
} from '@event-driven-io/emmett';
import { MongoClient, ObjectId, type Collection } from 'mongodb';
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import { v4 as uuid } from 'uuid';
import {
  getMongoDBEventStore,
  mongoDBInlineProjection,
  toStreamCollectionName,
  toStreamName,
  type EventStream,
  type MongoDBEventStore,
} from '../';
import type {
  DeletedShoppingCart,
  DiscountApplied,
  PricedProductItem,
  ProductItemAdded,
  ShoppingCartEvent,
} from '../../testing';
import {
  sharedMongoDBDatabase,
  type SharedMongoDBDatabase,
} from '../../testing/sharedMongoDBDatabase';

void describe('MongoDBEventStore', () => {
  let database: SharedMongoDBDatabase;
  let eventStore: MongoDBEventStore & Closeable;
  let client: MongoClient;
  let collection: Collection<EventStream>;

  const streamType = 'shopping_cart';
  const discount = 10;
  const productItem: PricedProductItem = {
    productId: '123',
    quantity: 10,
    price: 3,
  };

  beforeAll(async () => {
    database = sharedMongoDBDatabase();
    client = new MongoClient(database.connectionString, {
      directConnection: true,
    });

    await client.connect();
    const db = client.db();
    collection = db.collection<EventStream>(
      toStreamCollectionName('shopping_cart'),
    );

    eventStore = getMongoDBEventStore({
      client,
      projections: projections.inline([
        mongoDBInlineProjection({
          canHandle: ['ProductItemAdded', 'DiscountApplied'],
          evolve,
        }),
      ]),
    });
    return eventStore;
  });

  afterAll(async () => {
    await eventStore.close();
    await client.close();
    await database.close();
  });

  beforeEach(async () => {
    await collection.deleteMany({});
  });

  void it.each(['sequential', 'concurrent'] as const)(
    'should reuse one filter across projection queries with %s execution',
    async (execution) => {
      const streamName = toStreamName(streamType, uuid());

      await eventStore.appendToStream<ShoppingCartEvent>(streamName, [
        { type: 'ProductItemAdded', data: { productItem } },
      ]);

      const filter = {
        $and: [
          { productItemsCount: { $in: [10] } },
          { totalAmount: { $gte: 30 } },
        ],
      };
      const findOne = () =>
        eventStore.projections.inline.findOne<ShoppingCartShortInfo>(
          { streamName },
          filter,
        );
      const find = () =>
        eventStore.projections.inline.find<ShoppingCartShortInfo>(
          { streamNames: [streamName] },
          filter,
        );
      const count = () =>
        eventStore.projections.inline.count<ShoppingCartShortInfo>(
          { streamNames: [streamName] },
          filter,
        );

      const [projection, found, total] =
        execution === 'concurrent'
          ? await Promise.all([findOne(), find(), count()])
          : ([await findOne(), await find(), await count()] as const);

      assertIsNotNull(projection);
      assertEqual(10, projection.productItemsCount);
      assertEqual(30, projection.totalAmount);
      assertDeepEqual([projection], found);
      assertEqual(1, total);
      assertDeepEqual(
        {
          $and: [
            { productItemsCount: { $in: [10] } },
            { totalAmount: { $gte: 30 } },
          ],
        },
        filter,
      );
    },
  );

  void it('should reuse sort options across projection queries', async () => {
    const firstStreamName = toStreamName(streamType, uuid());
    const secondStreamName = toStreamName(streamType, uuid());

    await eventStore.appendToStream<ShoppingCartEvent>(firstStreamName, [
      { type: 'ProductItemAdded', data: { productItem } },
    ]);
    await eventStore.appendToStream<ShoppingCartEvent>(secondStreamName, [
      { type: 'ProductItemAdded', data: { productItem } },
      { type: 'ProductItemAdded', data: { productItem } },
    ]);

    const sort = { totalAmount: -1 } as const;
    const queryOptions = { sort };

    for (let i = 0; i < 2; i++) {
      const found =
        await eventStore.projections.inline.find<ShoppingCartShortInfo>(
          { streamNames: [firstStreamName, secondStreamName] },
          undefined,
          queryOptions,
        );

      assertDeepEqual(
        [60, 30],
        found.map((projection) => projection.totalAmount),
      );
      assertDeepEqual({ sort: { totalAmount: -1 } }, queryOptions);
    }
  });

  void it.each(['findOne', 'find', 'count'] as const)(
    'should query ObjectId projection fields using projections.inline.%s',
    async (operation) => {
      type ReferenceAssigned = Event<
        'ReferenceAssigned',
        { referenceId: ObjectId }
      >;
      await using store = getMongoDBEventStore({
        client,
        projections: projections.inline([
          mongoDBInlineProjection({
            canHandle: ['ReferenceAssigned'],
            evolve: (
              _document: { referenceId: ObjectId } | null,
              event: ReferenceAssigned,
            ) => event.data,
          }),
        ]),
      });
      const referenceId = new ObjectId();
      const streamName = toStreamName(streamType, uuid());

      await store.appendToStream<ReferenceAssigned>(streamName, [
        { type: 'ReferenceAssigned', data: { referenceId } },
      ]);

      const filter = {
        $or: [
          { referenceId: { $eq: referenceId } },
          { referenceId: { $in: [referenceId] } },
        ],
      };

      if (operation === 'findOne') {
        const result = await store.projections.inline.findOne<{
          referenceId: ObjectId;
        }>({ streamName }, filter);

        assertIsNotNull(result);
        assertEqual(
          referenceId.toHexString(),
          result.referenceId.toHexString(),
        );
      } else if (operation === 'find') {
        const results = await store.projections.inline.find<{
          referenceId: ObjectId;
        }>({ streamNames: [streamName] }, filter);

        assertEqual(1, results.length);
        assertEqual(
          referenceId.toHexString(),
          results[0]!.referenceId.toHexString(),
        );
      } else {
        const count = await store.projections.inline.count<{
          referenceId: ObjectId;
        }>({ streamNames: [streamName] }, filter);

        assertEqual(1, count);
      }
    },
  );

  void it('should append events and add projection using appendEvent function', async () => {
    const shoppingCartId = uuid();
    const streamName = toStreamName(streamType, shoppingCartId);

    await eventStore.appendToStream<ShoppingCartEvent>(
      streamName,
      [
        { type: 'ProductItemAdded', data: { productItem } },
        { type: 'ProductItemAdded', data: { productItem } },
        {
          type: 'DiscountApplied',
          data: { percent: discount, couponId: uuid() },
        },
      ],
      { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
    );

    const stream = await collection.findOne(
      { streamName },
      { useBigInt64: true },
    );
    assertIsNotNull(stream);
    assertDeepEqual(
      {
        productItemsCount: 20,
        totalAmount: 54,
        _metadata: {
          streamId: shoppingCartId,
          name: '_default',
          streamPosition: 3n,
          schemaVersion: 1,
        },
      },
      stream.projections._default,
    );
  });

  void it('should find the projection using projections.inline.findOne with just streamType', async () => {
    const shoppingCartId = uuid();
    const streamName = toStreamName(streamType, shoppingCartId);

    await eventStore.appendToStream<ShoppingCartEvent>(
      streamName,
      [
        { type: 'ProductItemAdded', data: { productItem } },
        { type: 'ProductItemAdded', data: { productItem } },
        {
          type: 'DiscountApplied',
          data: { percent: discount, couponId: uuid() },
        },
      ],
      { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
    );

    const projection =
      await eventStore.projections.inline.findOne<ShoppingCartShortInfo>(
        { streamType },
        {
          productItemsCount: { $eq: 20 },
          totalAmount: { $gte: 20 },
          '_metadata.schemaVersion': { $eq: 1 },
          '_metadata.streamId': { $eq: shoppingCartId },
        },
      );

    assertIsNotNull(projection);
    assertDeepEqual(
      {
        productItemsCount: 20,
        totalAmount: 54,
        _metadata: {
          streamId: shoppingCartId,
          name: '_default',
          streamPosition: 3n,
          schemaVersion: 1,
        },
      },
      projection,
    );
  });

  void it('should find the projection using projections.inline.findOne with streamType and streamId', async () => {
    const shoppingCartId = uuid();
    const streamName = toStreamName(streamType, shoppingCartId);

    await eventStore.appendToStream<ShoppingCartEvent>(
      streamName,
      [
        { type: 'ProductItemAdded', data: { productItem } },
        { type: 'ProductItemAdded', data: { productItem } },
        {
          type: 'DiscountApplied',
          data: { percent: discount, couponId: uuid() },
        },
      ],
      { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
    );

    const projection =
      await eventStore.projections.inline.findOne<ShoppingCartShortInfo>(
        { streamType, streamId: shoppingCartId },
        {
          productItemsCount: { $eq: 20 },
          totalAmount: { $gte: 20 },
          '_metadata.schemaVersion': { $eq: 1 },
        },
      );

    assertIsNotNull(projection);
    assertDeepEqual(
      {
        productItemsCount: 20,
        totalAmount: 54,
        _metadata: {
          streamId: shoppingCartId,
          name: '_default',
          streamPosition: 3n,
          schemaVersion: 1,
        },
      },
      projection,
    );
  });

  void it('should find the projection using projections.inline.findOne with streamName', async () => {
    const shoppingCartId = uuid();
    const streamName = toStreamName(streamType, shoppingCartId);

    await eventStore.appendToStream<ShoppingCartEvent>(
      streamName,
      [
        { type: 'ProductItemAdded', data: { productItem } },
        { type: 'ProductItemAdded', data: { productItem } },
        {
          type: 'DiscountApplied',
          data: { percent: discount, couponId: uuid() },
        },
      ],
      { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
    );

    const projection =
      await eventStore.projections.inline.findOne<ShoppingCartShortInfo>({
        streamName,
      });

    assertIsNotNull(projection);
    assertDeepEqual(
      {
        productItemsCount: 20,
        totalAmount: 54,
        _metadata: {
          streamId: shoppingCartId,
          name: '_default',
          streamPosition: 3n,
          schemaVersion: 1,
        },
      },
      projection,
    );
  });

  void it('should find the projection using projections.inline.findOne with streamName and projection query', async () => {
    const shoppingCartId = uuid();
    const streamName = toStreamName(streamType, shoppingCartId);

    await eventStore.appendToStream<ShoppingCartEvent>(
      streamName,
      [
        { type: 'ProductItemAdded', data: { productItem } },
        { type: 'ProductItemAdded', data: { productItem } },
        {
          type: 'DiscountApplied',
          data: { percent: discount, couponId: uuid() },
        },
      ],
      { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
    );

    const projection =
      await eventStore.projections.inline.findOne<ShoppingCartShortInfo>(
        { streamName },
        {
          productItemsCount: { $eq: 20 },
          totalAmount: { $gte: 20 },
          '_metadata.schemaVersion': { $eq: 1 },
        },
      );

    assertIsNotNull(projection);
    assertDeepEqual(
      {
        productItemsCount: 20,
        totalAmount: 54,
        _metadata: {
          streamId: shoppingCartId,
          name: '_default',
          streamPosition: 3n,
          schemaVersion: 1,
        },
      },
      projection,
    );
  });

  void it('should find the projections using projections.inline.find with just streamType', async () => {
    const shoppingCartIds = Array.from({ length: 5 }).map(() => uuid());

    for (const id of shoppingCartIds) {
      const streamName = toStreamName(streamType, id);
      await eventStore.appendToStream<ShoppingCartEvent>(
        streamName,
        [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ProductItemAdded', data: { productItem } },
          {
            type: 'DiscountApplied',
            data: { percent: discount, couponId: uuid() },
          },
        ],
        { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
      );
    }

    const projections =
      await eventStore.projections.inline.find<ShoppingCartShortInfo>(
        { streamType },
        {
          productItemsCount: { $eq: 20 },
          totalAmount: { $gte: 20 },
          '_metadata.schemaVersion': { $eq: 1 },
        },
      );

    for (const id of shoppingCartIds) {
      const projection = projections.find((p) => p._metadata.streamId === id);
      assertNotEqual(undefined, projection);
      assertDeepEqual(
        {
          productItemsCount: 20,
          totalAmount: 54,
          _metadata: {
            streamId: id,
            name: '_default',
            streamPosition: 3n,
            schemaVersion: 1,
          },
        },
        projection,
      );
    }
  });

  void it('should find the projections using projections.inline.find with streamIds and streamType', async () => {
    const shoppingCartIds = Array.from({ length: 5 }).map(() => uuid());

    for (const id of shoppingCartIds) {
      const streamName = toStreamName(streamType, id);
      await eventStore.appendToStream<ShoppingCartEvent>(
        streamName,
        [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ProductItemAdded', data: { productItem } },
          {
            type: 'DiscountApplied',
            data: { percent: discount, couponId: uuid() },
          },
        ],
        { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
      );
    }

    const projections =
      await eventStore.projections.inline.find<ShoppingCartShortInfo>(
        { streamType, streamIds: shoppingCartIds },
        {
          productItemsCount: { $eq: 20 },
          totalAmount: { $gte: 20 },
          '_metadata.schemaVersion': { $eq: 1 },
        },
      );

    assertEqual(shoppingCartIds.length, projections.length);
    for (const id of shoppingCartIds) {
      const projection = projections.find((p) => p._metadata.streamId === id);
      assertNotEqual(undefined, projection);
      assertDeepEqual(
        {
          productItemsCount: 20,
          totalAmount: 54,
          _metadata: {
            streamId: id,
            name: '_default',
            streamPosition: 3n,
            schemaVersion: 1,
          },
        },
        projection,
      );
    }
  });

  void it('should find the projections using projections.inline.find with streamNames', async () => {
    const shoppingCartIds = Array.from({ length: 5 }).map(() => uuid());
    const streamNames = shoppingCartIds.map((id) =>
      toStreamName(streamType, id),
    );

    for (const streamName of streamNames) {
      await eventStore.appendToStream<ShoppingCartEvent>(
        streamName,
        [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ProductItemAdded', data: { productItem } },
          {
            type: 'DiscountApplied',
            data: { percent: discount, couponId: uuid() },
          },
        ],
        { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
      );
    }

    const projections =
      await eventStore.projections.inline.find<ShoppingCartShortInfo>(
        { streamNames },
        {
          productItemsCount: { $eq: 20 },
          totalAmount: { $gte: 20 },
          '_metadata.schemaVersion': { $eq: 1 },
        },
      );

    assertEqual(shoppingCartIds.length, projections.length);
    for (const id of shoppingCartIds) {
      const projection = projections.find((p) => p._metadata.streamId === id);
      assertNotEqual(undefined, projection);
      assertDeepEqual(
        {
          productItemsCount: 20,
          totalAmount: 54,
          _metadata: {
            streamId: id,
            name: '_default',
            streamPosition: 3n,
            schemaVersion: 1,
          },
        },
        projection,
      );
    }
  });

  void it('should return empty from projections.inline.find if streamNames is empty', async () => {
    const shoppingCartIds = Array.from({ length: 5 }).map(() => uuid());
    const streamNames = shoppingCartIds.map((id) =>
      toStreamName(streamType, id),
    );

    for (const streamName of streamNames) {
      await eventStore.appendToStream<ShoppingCartEvent>(
        streamName,
        [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ProductItemAdded', data: { productItem } },
          {
            type: 'DiscountApplied',
            data: { percent: discount, couponId: uuid() },
          },
        ],
        { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
      );
    }

    const projections =
      await eventStore.projections.inline.find<ShoppingCartShortInfo>(
        { streamNames: [] },
        {
          productItemsCount: { $eq: 20 },
          totalAmount: { $gte: 20 },
          '_metadata.schemaVersion': { $eq: 1 },
        },
      );

    assertEqual(0, projections.length);
  });

  void it('should paginate and sort the projections using projections.inline.find', async () => {
    const shoppingCartIds = Array.from({ length: 100 })
      .map(() => uuid())
      .sort();
    const streamNames = shoppingCartIds.map((id) =>
      toStreamName(streamType, id),
    );

    for (const streamName of streamNames) {
      await eventStore.appendToStream<ShoppingCartEvent>(
        streamName,
        [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ProductItemAdded', data: { productItem } },
          {
            type: 'DiscountApplied',
            data: { percent: discount, couponId: uuid() },
          },
        ],
        { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
      );
    }

    const projections =
      await eventStore.projections.inline.find<ShoppingCartShortInfo>(
        { streamNames },
        {
          productItemsCount: { $eq: 20 },
          totalAmount: { $gte: 20 },
          '_metadata.schemaVersion': { $eq: 1 },
        },
        {
          skip: 50,
          limit: 10,
          sort: [['_metadata.streamId', 1]],
        },
      );

    assertEqual(10, projections.length);
    //TODO: Check why did it start failing on GHA after bumping MongoDB Container version
    //
    // for (const id of shoppingCartIds.slice(50, 60)) {
    //   const projection = projections.find((p) => p._metadata.streamId === id);
    //   assertNotEqual(projection, undefined);
    //   assertDeepEqual(projection, {
    //     productItemsCount: 20,
    //     totalAmount: 54,
    //     _metadata: {
    //       streamId: id,
    //       name: '_default',
    //       streamPosition: 3n,
    //       schemaVersion: 1,
    //     },
    //   });
    // }
  });

  void it('should return the total count of projections using projections.inline.count', async () => {
    const numberOfProjections = 100;
    const shoppingCartIds = Array.from({ length: numberOfProjections })
      .map(() => uuid())
      .sort();
    const streamNames = shoppingCartIds.map((id) =>
      toStreamName(streamType, id),
    );

    for (const streamName of streamNames) {
      await eventStore.appendToStream<ShoppingCartEvent>(
        streamName,
        [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ProductItemAdded', data: { productItem } },
          {
            type: 'DiscountApplied',
            data: { percent: discount, couponId: uuid() },
          },
        ],
        { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
      );
    }

    const projectionsCount =
      await eventStore.projections.inline.count<ShoppingCartShortInfo>(
        { streamNames },
        {
          productItemsCount: { $eq: 20 },
          totalAmount: { $gte: 20 },
          '_metadata.schemaVersion': { $eq: 1 },
        },
      );

    assertEqual(numberOfProjections, projectionsCount);
  });

  void it('should return the total count of projections and ignore any null, default projections using projections.inline.count', async () => {
    const numberOfNonDeletedProjections = 100;
    const nonDeletedShoppingCartIds = Array.from({
      length: numberOfNonDeletedProjections,
    })
      .map(() => uuid())
      .sort();
    const nonDeletedStreamNames = nonDeletedShoppingCartIds.map((id) =>
      toStreamName(streamType, id),
    );

    const numberOfDeletedProjections = 100;
    const deletedShoppingCartIds = Array.from({
      length: numberOfDeletedProjections,
    })
      .map(() => uuid())
      .sort();
    const deletedStreamNames = deletedShoppingCartIds.map((id) =>
      toStreamName(streamType, id),
    );

    const nonDeletedEvents: ShoppingCartEvent[] = [
      { type: 'ProductItemAdded', data: { productItem } },
      { type: 'ProductItemAdded', data: { productItem } },
      {
        type: 'DiscountApplied',
        data: { percent: discount, couponId: uuid() },
      },
    ];

    const deletedEvents: ShoppingCartEvent[] = [
      { type: 'ProductItemAdded', data: { productItem } },
      {
        type: 'DeletedShoppingCart',
        data: {
          deletedAt: Clock.nowDate(),
          reason: 'User requested deletion',
        },
      },
    ];

    for (const streamName of nonDeletedStreamNames) {
      await eventStore.appendToStream<ShoppingCartEvent>(
        streamName,
        nonDeletedEvents,
        { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
      );
    }

    for (const streamName of deletedStreamNames) {
      await eventStore.appendToStream<ShoppingCartEvent>(
        streamName,
        deletedEvents,
        { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
      );
    }

    const projectionsCount =
      await eventStore.projections.inline.count<ShoppingCartShortInfo>(
        { streamType },
        {},
      );

    assertEqual(numberOfNonDeletedProjections, projectionsCount);
  });
});

type ShoppingCartShortInfo = {
  productItemsCount: number;
  totalAmount: number;
};

const evolve = (
  document: ShoppingCartShortInfo | null,
  event: ProductItemAdded | DiscountApplied | DeletedShoppingCart,
): ShoppingCartShortInfo | null => {
  document = document ?? { productItemsCount: 0, totalAmount: 0 };

  switch (event.type) {
    case 'ProductItemAdded':
      return {
        totalAmount:
          document.totalAmount +
          event.data.productItem.price * event.data.productItem.quantity,
        productItemsCount:
          document.productItemsCount + event.data.productItem.quantity,
      };
    case 'DiscountApplied':
      return {
        ...document,
        totalAmount: (document.totalAmount * (100 - event.data.percent)) / 100,
      };
    case 'DeletedShoppingCart':
      return null;
    default:
      return document;
  }
};
