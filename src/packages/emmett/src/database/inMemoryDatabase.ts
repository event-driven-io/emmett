import { v7 as uuid } from 'uuid';
import { deepEquals } from '../utils';
import type {
  DatabaseHandleOptionErrors,
  DatabaseHandleOptions,
  DatabaseHandleResult,
  DeleteManyResult,
  DeleteResult,
  Document,
  DocumentHandler,
  InsertOneResult,
  OptionalUnlessRequiredIdAndVersion,
  ReplaceOneOptions,
  UpdateResult,
  WithIdAndVersion,
  WithoutId,
} from './types';
import { expectedVersionValue, operationResult } from './utils';

/**
 * Collection of documents kept in memory by `InMemoryDatabase`.
 */
export interface InMemoryDocumentsCollection<T extends Document> {
  handle: (
    id: string,
    handle: DocumentHandler<T>,
    options?: DatabaseHandleOptions,
  ) => Promise<DatabaseHandleResult<T>>;
  findOne: (predicate?: Predicate<T>) => Promise<T | null>;
  find: (predicate?: Predicate<T>) => Promise<T[]>;
  insertOne: (
    document: OptionalUnlessRequiredIdAndVersion<T>,
  ) => Promise<InsertOneResult>;
  deleteOne: (predicate?: Predicate<T>) => Promise<DeleteResult>;
  /**
   * Deletes every document that matches the predicate.
   *
   * @param predicate Selects the documents to delete. Without it, deletes all documents in the collection.
   * @returns Number of deleted documents. The result is successful only when at least one document was deleted.
   */
  deleteMany: (predicate?: Predicate<T>) => Promise<DeleteManyResult>;
  replaceOne: (
    predicate: Predicate<T>,
    document: WithoutId<T>,
    options?: ReplaceOneOptions,
  ) => Promise<UpdateResult>;
}

export interface InMemoryDatabase {
  collection: <T extends Document>(
    name: string,
  ) => InMemoryDocumentsCollection<T>;
}

type Predicate<T> = (item: T) => boolean;
type CollectionName = string;

export const getInMemoryDatabase = (): InMemoryDatabase => {
  const storage = new Map<CollectionName, WithIdAndVersion<Document>[]>();

  return {
    collection: <T extends Document, CollectionName extends string>(
      collectionName: CollectionName,
      collectionOptions: {
        errors?: DatabaseHandleOptionErrors;
      } = {},
    ): InMemoryDocumentsCollection<T> => {
      const ensureCollectionCreated = () => {
        if (!storage.has(collectionName)) storage.set(collectionName, []);
      };

      const errors = collectionOptions.errors;

      const collection = {
        collectionName,
        insertOne: async (
          document: OptionalUnlessRequiredIdAndVersion<T>,
        ): Promise<InsertOneResult> => {
          ensureCollectionCreated();

          const _id = (document._id as string | undefined | null) ?? uuid();
          const _version = document._version ?? 1n;

          const existing = await collection.findOne((c) => c._id === _id);

          if (existing) {
            return operationResult<InsertOneResult>(
              {
                successful: false,
                insertedId: null,
                nextExpectedVersion: _version,
              },
              { operationName: 'insertOne', collectionName, errors },
            );
          }

          const documentsInCollection = storage.get(collectionName)!;
          const newDocument = { ...document, _id, _version };
          const newCollection = [...documentsInCollection, newDocument];
          storage.set(collectionName, newCollection);

          return operationResult<InsertOneResult>(
            {
              successful: true,
              insertedId: _id,
              nextExpectedVersion: _version,
            },
            { operationName: 'insertOne', collectionName, errors },
          );
        },
        findOne: (predicate?: Predicate<T>): Promise<T | null> => {
          ensureCollectionCreated();

          const documentsInCollection = storage.get(collectionName);
          const filteredDocuments = predicate
            ? documentsInCollection?.filter((doc) => predicate(doc as T))
            : documentsInCollection;

          const firstOne = filteredDocuments?.[0] ?? null;

          return Promise.resolve(firstOne as T | null);
        },
        find: (predicate?: Predicate<T>): Promise<T[]> => {
          ensureCollectionCreated();

          const documentsInCollection = storage.get(collectionName);
          const filteredDocuments = predicate
            ? documentsInCollection?.filter((doc) => predicate(doc as T))
            : documentsInCollection;

          return Promise.resolve(filteredDocuments as T[]);
        },
        deleteOne: (predicate?: Predicate<T>): Promise<DeleteResult> => {
          ensureCollectionCreated();

          const documentsInCollection = storage.get(collectionName)!;

          if (predicate) {
            const foundIndex = documentsInCollection.findIndex((doc) =>
              predicate(doc as T),
            );

            if (foundIndex === -1) {
              return Promise.resolve(
                operationResult<DeleteResult>(
                  {
                    successful: false,
                    matchedCount: 0,
                    deletedCount: 0,
                  },
                  { operationName: 'deleteOne', collectionName, errors },
                ),
              );
            } else {
              const newCollection = documentsInCollection.toSpliced(
                foundIndex,
                1,
              );

              storage.set(collectionName, newCollection);

              return Promise.resolve(
                operationResult<DeleteResult>(
                  {
                    successful: true,
                    matchedCount: 1,
                    deletedCount: 1,
                  },
                  { operationName: 'deleteOne', collectionName, errors },
                ),
              );
            }
          }

          const newCollection = documentsInCollection.slice(1);

          storage.set(collectionName, newCollection);

          return Promise.resolve(
            operationResult<DeleteResult>(
              {
                successful: true,
                matchedCount: 1,
                deletedCount: 1,
              },
              { operationName: 'deleteOne', collectionName, errors },
            ),
          );
        },
        deleteMany: (predicate?: Predicate<T>): Promise<DeleteManyResult> => {
          ensureCollectionCreated();

          const documentsInCollection = storage.get(collectionName)!;

          const remainingDocuments = predicate
            ? documentsInCollection.filter((doc) => !predicate(doc as T))
            : [];

          storage.set(collectionName, remainingDocuments);

          const deletedCount =
            documentsInCollection.length - remainingDocuments.length;

          return Promise.resolve(
            operationResult<DeleteManyResult>(
              {
                successful: deletedCount > 0,
                deletedCount,
              },
              { operationName: 'deleteMany', collectionName, errors },
            ),
          );
        },
        replaceOne: (
          predicate: Predicate<T>,
          document: WithoutId<T>,
          options?: ReplaceOneOptions,
        ): Promise<UpdateResult> => {
          ensureCollectionCreated();

          const documentsInCollection = storage.get(collectionName)!;

          const firstIndex = documentsInCollection.findIndex((doc) =>
            predicate(doc as T),
          );

          if (firstIndex === undefined || firstIndex === -1) {
            return Promise.resolve(
              operationResult<UpdateResult>(
                {
                  successful: false,
                  matchedCount: 0,
                  modifiedCount: 0,
                  nextExpectedVersion: 0n,
                },
                { operationName: 'replaceOne', collectionName, errors },
              ),
            );
          }

          const existing = documentsInCollection[firstIndex]!;

          if (
            typeof options?.expectedVersion === 'bigint' &&
            existing._version !== options.expectedVersion
          ) {
            return Promise.resolve(
              operationResult<UpdateResult>(
                {
                  successful: false,
                  matchedCount: 1,
                  modifiedCount: 0,
                  nextExpectedVersion: existing._version,
                },
                { operationName: 'replaceOne', collectionName, errors },
              ),
            );
          }

          const newVersion = existing._version + 1n;

          const newCollection = documentsInCollection.with(firstIndex, {
            _id: existing._id,
            ...document,
            _version: newVersion,
          });

          storage.set(collectionName, newCollection);

          return Promise.resolve(
            operationResult<UpdateResult>(
              {
                successful: true,
                modifiedCount: 1,
                matchedCount: firstIndex,
                nextExpectedVersion: newVersion,
              },
              { operationName: 'replaceOne', collectionName, errors },
            ),
          );
        },
        handle: async (
          id: string,
          handle: DocumentHandler<T>,
          options?: DatabaseHandleOptions,
        ): Promise<DatabaseHandleResult<T>> => {
          const { expectedVersion: version, ...operationOptions } =
            options ?? {};
          ensureCollectionCreated();
          const existing = await collection.findOne(({ _id }) => _id === id);

          const expectedVersion = expectedVersionValue(version);

          if (
            (existing == null && version === 'DOCUMENT_EXISTS') ||
            (existing == null && expectedVersion != null) ||
            (existing != null && version === 'DOCUMENT_DOES_NOT_EXIST') ||
            (existing != null &&
              expectedVersion !== null &&
              existing._version !== expectedVersion)
          ) {
            return operationResult<DatabaseHandleResult<T>>(
              {
                successful: false,
                document: existing as WithIdAndVersion<T>,
              },
              { operationName: 'handle', collectionName, errors },
            );
          }

          const result = handle(existing !== null ? { ...existing } : null);

          if (deepEquals(existing, result))
            return operationResult<DatabaseHandleResult<T>>(
              {
                successful: true,
                document: existing as WithIdAndVersion<T>,
              },
              { operationName: 'handle', collectionName, errors },
            );

          if (!existing && result) {
            const newDoc = { ...result, _id: id };
            const insertResult = await collection.insertOne({
              ...newDoc,
              _id: id,
            } as OptionalUnlessRequiredIdAndVersion<T>);
            return {
              ...insertResult,
              document: {
                ...newDoc,
                _version: insertResult.nextExpectedVersion,
              } as unknown as WithIdAndVersion<T>,
            };
          }

          if (existing && !result) {
            const deleteResult = await collection.deleteOne(
              ({ _id }) => id === _id,
            );
            return { ...deleteResult, document: null };
          }

          if (existing && result) {
            const replaceResult = await collection.replaceOne(
              ({ _id }) => id === _id,
              result,
              {
                ...operationOptions,
                expectedVersion: expectedVersion ?? 'DOCUMENT_EXISTS',
              },
            );
            return {
              ...replaceResult,
              document: {
                ...result,
                _version: replaceResult.nextExpectedVersion,
              } as unknown as WithIdAndVersion<T>,
            };
          }

          return operationResult<DatabaseHandleResult<T>>(
            {
              successful: true,
              document: existing as WithIdAndVersion<T>,
            },
            { operationName: 'handle', collectionName, errors },
          );
        },
      };

      return collection;
    },
  };
};
