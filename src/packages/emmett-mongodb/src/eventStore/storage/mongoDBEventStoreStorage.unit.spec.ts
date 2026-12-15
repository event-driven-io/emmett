import { assertEqual, assertNotEqual } from '@event-driven-io/emmett';
import type { MongoClient } from 'mongodb';
import { beforeEach, describe, it } from 'vitest';
import { v7 as uuid } from 'uuid';
import { getDummyClient } from '../../testing';
import { toStreamCollectionName, type StreamType } from '../mongoDBEventStore';
import {
  DefaultMongoDBEventStoreCollectionName,
  mongoDBEventStoreStorage,
  singleCollectionName,
  type MongoDBEventStoreCollectionResolution,
} from './mongoDBEventStoreStorage';

type TestStreamType = StreamType;
type OtherTestStreamType = StreamType;

void describe('mongoDBEventStoreStorage', () => {
  let testStreamTypeName: TestStreamType;
  let otherStreamTypeName: OtherTestStreamType;
  let defaultDBName: string;
  let getConnectedClient: () => Promise<MongoClient>;

  beforeEach(() => {
    testStreamTypeName = uuid();
    otherStreamTypeName = uuid();
    defaultDBName = uuid();
    getConnectedClient = () =>
      Promise.resolve(getDummyClient({ defaultDBName }));
  });

  void it('uses COLLECTION_PER_STREAM_TYPE storage option if none provided with default db', async () => {
    // Given
    const storage = mongoDBEventStoreStorage({
      getConnectedClient,
    });

    // When
    const collection = await storage.collectionFor(testStreamTypeName);
    const otherCollection = await storage.collectionFor(otherStreamTypeName);

    // Then
    assertNotEqual(collection.collectionName, otherCollection.collectionName);
    assertEqual(
      toStreamCollectionName(testStreamTypeName),
      collection.collectionName,
    );
    assertEqual(
      toStreamCollectionName(otherStreamTypeName),
      otherCollection.collectionName,
    );
    assertEqual(defaultDBName, collection.dbName);
    assertEqual(defaultDBName, collection.dbName);
  });

  void it('resolves the same instance of collection for multiple calls for the same stream type resolution', async () => {
    // Given
    const storage = mongoDBEventStoreStorage({
      getConnectedClient,
    });

    // When
    const firstResolution = await storage.collectionFor(testStreamTypeName);
    const nextResolution = await storage.collectionFor(testStreamTypeName);

    // Then
    assertEqual(firstResolution, nextResolution);
  });

  void describe('Single Collection storage', () => {
    void it('handles SINGLE_COLLECTION passed as string with default collection name and no db', async () => {
      // Given
      const storage = mongoDBEventStoreStorage({
        storage: 'SINGLE_COLLECTION',
        getConnectedClient,
      });

      // When
      const collection = await storage.collectionFor(testStreamTypeName);
      const otherCollection = await storage.collectionFor(otherStreamTypeName);

      // Then
      assertEqual(collection.collectionName, otherCollection.collectionName);
      assertEqual(
        DefaultMongoDBEventStoreCollectionName,
        collection.collectionName,
      );
      assertEqual(
        DefaultMongoDBEventStoreCollectionName,
        otherCollection.collectionName,
      );
      assertEqual(defaultDBName, collection.dbName);
      assertEqual(defaultDBName, collection.dbName);
    });

    void it('handles SINGLE_COLLECTION passed as object with default collection name and no db', async () => {
      // Given
      const storage = mongoDBEventStoreStorage({
        storage: { type: 'SINGLE_COLLECTION' },
        getConnectedClient,
      });

      // When
      const collection = await storage.collectionFor(testStreamTypeName);
      const otherCollection = await storage.collectionFor(otherStreamTypeName);

      // Then
      assertEqual(collection.collectionName, otherCollection.collectionName);
      assertEqual(
        DefaultMongoDBEventStoreCollectionName,
        collection.collectionName,
      );
      assertEqual(
        DefaultMongoDBEventStoreCollectionName,
        otherCollection.collectionName,
      );
      assertEqual(defaultDBName, collection.dbName);
      assertEqual(defaultDBName, collection.dbName);
    });

    void it('handles SINGLE_COLLECTION passed as object with custom collection name and no db', async () => {
      // Given
      const customCollectionName = uuid();
      const storage = mongoDBEventStoreStorage({
        storage: {
          type: 'SINGLE_COLLECTION',
          collectionName: customCollectionName,
        },
        getConnectedClient,
      });

      // When
      const collection = await storage.collectionFor(testStreamTypeName);
      const otherCollection = await storage.collectionFor(otherStreamTypeName);

      // Then
      assertEqual(collection.collectionName, otherCollection.collectionName);
      assertEqual(customCollectionName, collection.collectionName);
      assertEqual(customCollectionName, otherCollection.collectionName);
      assertEqual(defaultDBName, collection.dbName);
      assertEqual(defaultDBName, collection.dbName);
    });

    void it('handles SINGLE_COLLECTION passed as object with no collection name and custom db', async () => {
      // Given
      const customDatabaseName = uuid();
      const storage = mongoDBEventStoreStorage({
        storage: {
          type: 'SINGLE_COLLECTION',
          databaseName: customDatabaseName,
        },
        getConnectedClient,
      });

      // When
      const collection = await storage.collectionFor(testStreamTypeName);
      const otherCollection = await storage.collectionFor(otherStreamTypeName);

      // Then
      assertEqual(collection.collectionName, otherCollection.collectionName);
      assertEqual(
        DefaultMongoDBEventStoreCollectionName,
        collection.collectionName,
      );
      assertEqual(
        DefaultMongoDBEventStoreCollectionName,
        otherCollection.collectionName,
      );
      assertEqual(customDatabaseName, collection.dbName);
      assertEqual(customDatabaseName, collection.dbName);
    });

    void it('handles SINGLE_COLLECTION passed as object with custom collection name and custom db', async () => {
      // Given
      const customCollectionName = uuid();
      const customDatabaseName = uuid();
      const storage = mongoDBEventStoreStorage({
        storage: {
          type: 'SINGLE_COLLECTION',
          collectionName: customCollectionName,
          databaseName: customDatabaseName,
        },
        getConnectedClient,
      });

      // When
      const collection = await storage.collectionFor(testStreamTypeName);
      const otherCollection = await storage.collectionFor(otherStreamTypeName);

      // Then
      assertEqual(collection.collectionName, otherCollection.collectionName);
      assertEqual(customCollectionName, collection.collectionName);
      assertEqual(customCollectionName, otherCollection.collectionName);
      assertEqual(customDatabaseName, collection.dbName);
      assertEqual(customDatabaseName, collection.dbName);
    });
  });

  void describe('Collection per stream type storage', () => {
    void it('handles COLLECTION_PER_STREAM_TYPE passed as string', async () => {
      // Given
      const storage = mongoDBEventStoreStorage({
        storage: 'COLLECTION_PER_STREAM_TYPE',
        getConnectedClient,
      });

      // When
      const collection = await storage.collectionFor(testStreamTypeName);
      const otherCollection = await storage.collectionFor(otherStreamTypeName);

      // Then
      assertNotEqual(collection.collectionName, otherCollection.collectionName);
      assertEqual(
        toStreamCollectionName(testStreamTypeName),
        collection.collectionName,
      );
      assertEqual(
        toStreamCollectionName(otherStreamTypeName),
        otherCollection.collectionName,
      );
      assertEqual(defaultDBName, collection.dbName);
      assertEqual(defaultDBName, collection.dbName);
    });

    void it('handles COLLECTION_PER_STREAM_TYPE passed as object with no db', async () => {
      // Given
      const storage = mongoDBEventStoreStorage({
        storage: { type: 'COLLECTION_PER_STREAM_TYPE' },
        getConnectedClient,
      });

      // When
      const collection = await storage.collectionFor(testStreamTypeName);
      const otherCollection = await storage.collectionFor(otherStreamTypeName);

      // Then
      assertNotEqual(collection.collectionName, otherCollection.collectionName);
      assertEqual(
        toStreamCollectionName(testStreamTypeName),
        collection.collectionName,
      );
      assertEqual(
        toStreamCollectionName(otherStreamTypeName),
        otherCollection.collectionName,
      );
      assertEqual(defaultDBName, collection.dbName);
      assertEqual(defaultDBName, collection.dbName);
    });

    void it('handles COLLECTION_PER_STREAM_TYPE passed as object and custom db', async () => {
      // Given
      const customDatabaseName = uuid();
      const storage = mongoDBEventStoreStorage({
        storage: {
          type: 'COLLECTION_PER_STREAM_TYPE',
          databaseName: customDatabaseName,
        },
        getConnectedClient,
      });

      // When
      const collection = await storage.collectionFor(testStreamTypeName);
      const otherCollection = await storage.collectionFor(otherStreamTypeName);

      // Then
      assertNotEqual(collection.collectionName, otherCollection.collectionName);
      assertEqual(
        toStreamCollectionName(testStreamTypeName),
        collection.collectionName,
      );
      assertEqual(
        toStreamCollectionName(otherStreamTypeName),
        otherCollection.collectionName,
      );
      assertEqual(customDatabaseName, collection.dbName);
      assertEqual(customDatabaseName, collection.dbName);
    });
  });

  void describe('Custom collection resolution storage', () => {
    const customSuffix = uuid();
    const collectionFor = (streamType: string) =>
      `${streamType}:${customSuffix}`;

    void it('handles CUSTOM with collectionFor returning string and no db', async () => {
      // Given
      const storage = mongoDBEventStoreStorage({
        storage: { type: 'CUSTOM', collectionFor },
        getConnectedClient,
      });

      // When
      const collection = await storage.collectionFor(testStreamTypeName);
      const otherCollection = await storage.collectionFor(otherStreamTypeName);

      // Then
      assertNotEqual(collection.collectionName, otherCollection.collectionName);
      assertEqual(
        `${testStreamTypeName}:${customSuffix}`,
        collection.collectionName,
      );
      assertEqual(
        `${otherStreamTypeName}:${customSuffix}`,
        otherCollection.collectionName,
      );
      assertEqual(defaultDBName, collection.dbName);
      assertEqual(defaultDBName, collection.dbName);
    });

    void it('handles CUSTOM with collectionFor returning object with collection name and no db', async () => {
      // Given
      const collectionForWithDb = (
        streamType: string,
      ): MongoDBEventStoreCollectionResolution => ({
        collectionName: collectionFor(streamType),
      });

      const storage = mongoDBEventStoreStorage({
        storage: {
          type: 'CUSTOM',
          collectionFor: collectionForWithDb,
        },
        getConnectedClient,
      });

      // When
      const collection = await storage.collectionFor(testStreamTypeName);
      const otherCollection = await storage.collectionFor(otherStreamTypeName);

      // Then
      assertNotEqual(collection.collectionName, otherCollection.collectionName);
      assertEqual(
        `${testStreamTypeName}:${customSuffix}`,
        collection.collectionName,
      );
      assertEqual(
        `${otherStreamTypeName}:${customSuffix}`,
        otherCollection.collectionName,
      );
      assertEqual(defaultDBName, collection.dbName);
      assertEqual(defaultDBName, collection.dbName);
    });

    void it('handles CUSTOM with collectionFor returning string and using custom db from options', async () => {
      // Given
      const customDatabaseName = uuid();
      const storage = mongoDBEventStoreStorage({
        storage: {
          type: 'CUSTOM',
          collectionFor,
          databaseName: customDatabaseName,
        },
        getConnectedClient,
      });

      // When
      const collection = await storage.collectionFor(testStreamTypeName);
      const otherCollection = await storage.collectionFor(otherStreamTypeName);

      // Then
      assertNotEqual(collection.collectionName, otherCollection.collectionName);
      assertEqual(
        `${testStreamTypeName}:${customSuffix}`,
        collection.collectionName,
      );
      assertEqual(
        `${otherStreamTypeName}:${customSuffix}`,
        otherCollection.collectionName,
      );
      assertEqual(customDatabaseName, collection.dbName);
      assertEqual(customDatabaseName, collection.dbName);
    });

    void it('handles CUSTOM with collectionFor returning object with collection name and using custom db from options', async () => {
      // Given
      const customDefaultDatabaseName = uuid();
      const collectionForWithDb = (
        streamType: string,
      ): MongoDBEventStoreCollectionResolution => ({
        collectionName: collectionFor(streamType),
      });

      const storage = mongoDBEventStoreStorage({
        storage: {
          type: 'CUSTOM',
          collectionFor: collectionForWithDb,
          databaseName: customDefaultDatabaseName,
        },
        getConnectedClient,
      });

      // When
      const collection = await storage.collectionFor(testStreamTypeName);
      const otherCollection = await storage.collectionFor(otherStreamTypeName);

      // Then
      assertNotEqual(collection.collectionName, otherCollection.collectionName);
      assertEqual(
        `${testStreamTypeName}:${customSuffix}`,
        collection.collectionName,
      );
      assertEqual(
        `${otherStreamTypeName}:${customSuffix}`,
        otherCollection.collectionName,
      );
      assertEqual(customDefaultDatabaseName, collection.dbName);
      assertEqual(customDefaultDatabaseName, collection.dbName);
    });

    void it('handles CUSTOM with collectionFor returning string and custom db', async () => {
      // Given
      const customDatabaseName = uuid();
      const customDefaultDatabaseName = uuid();
      const collectionForWithDb = (
        streamType: string,
      ): MongoDBEventStoreCollectionResolution => ({
        collectionName: collectionFor(streamType),
        databaseName: customDatabaseName,
      });

      const storage = mongoDBEventStoreStorage({
        storage: {
          type: 'CUSTOM',
          collectionFor: collectionForWithDb,
          databaseName: customDefaultDatabaseName,
        },
        getConnectedClient,
      });

      // When
      const collection = await storage.collectionFor(testStreamTypeName);
      const otherCollection = await storage.collectionFor(otherStreamTypeName);

      // Then
      assertNotEqual(collection.collectionName, otherCollection.collectionName);
      assertEqual(
        `${testStreamTypeName}:${customSuffix}`,
        collection.collectionName,
      );
      assertEqual(
        `${otherStreamTypeName}:${customSuffix}`,
        otherCollection.collectionName,
      );
      assertEqual(customDatabaseName, collection.dbName);
      assertEqual(customDatabaseName, collection.dbName);
    });
  });

  void describe('singleCollectionName', () => {
    void it('names the default collection for SINGLE_COLLECTION passed as string', () => {
      assertEqual(
        DefaultMongoDBEventStoreCollectionName,
        singleCollectionName('SINGLE_COLLECTION'),
      );
    });

    void it('names the default collection for SINGLE_COLLECTION passed as object with no collection name', () => {
      assertEqual(
        DefaultMongoDBEventStoreCollectionName,
        singleCollectionName({ type: 'SINGLE_COLLECTION' }),
      );
    });

    void it('names the custom collection for SINGLE_COLLECTION passed as object with a collection name', () => {
      assertEqual(
        'guest_stays',
        singleCollectionName({
          type: 'SINGLE_COLLECTION',
          collectionName: 'guest_stays',
        }),
      );
    });

    void it('names no collection for COLLECTION_PER_STREAM_TYPE or no storage option', () => {
      assertEqual(
        undefined,
        singleCollectionName('COLLECTION_PER_STREAM_TYPE'),
      );
      assertEqual(
        undefined,
        singleCollectionName({ type: 'COLLECTION_PER_STREAM_TYPE' }),
      );
      assertEqual(undefined, singleCollectionName(undefined));
    });
  });
});
