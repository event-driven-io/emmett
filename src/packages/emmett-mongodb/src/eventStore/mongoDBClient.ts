import { MongoClient } from 'mongodb';
import type { MongoDBEventStoreConnectionOptions } from './mongoDBEventStore';

export const mongoDBClient = (
  options: MongoDBEventStoreConnectionOptions,
): { client: MongoClient; close: () => Promise<void> } => {
  if (options.client)
    return { client: options.client, close: () => Promise.resolve() };

  const client = new MongoClient(
    options.connectionString,
    options.clientOptions,
  );

  return { client, close: () => client.close() };
};
