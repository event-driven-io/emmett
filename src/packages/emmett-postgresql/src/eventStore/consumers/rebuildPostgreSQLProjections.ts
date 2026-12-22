import {
  getProjectorId,
  unknownTag,
  type AnyEvent,
  type ProjectorOptions,
  type ReadEventMetadataWithGlobalPosition,
} from '@event-driven-io/emmett';
import type { AnyPostgreSQLEventStoreDriver } from '../eventStoreDriver';
import type { PostgreSQLProjectionDefinition } from '../projections';
import type { LockAcquisitionPolicy } from '../projections/locks';
import {
  postgreSQLEventStoreConsumer,
  type PostgreSQLEventStoreConsumer,
  type PostgreSQLEventStoreConsumerConfig,
  type PostgreSQLEventStoreConsumerConnectionOptions,
} from './postgreSQLEventStoreConsumer';
import type { PostgreSQLProcessorHandlerContext } from './postgreSQLProcessor';

const defaultRebuildLockPolicy: LockAcquisitionPolicy = {
  type: 'retry',
  retry: { retries: 99, minTimeout: 100, maxTimeout: 5_000 },
};

export type RebuildPostgreSQLProjectionsOptions<
  EventType extends AnyEvent = AnyEvent,
  Driver extends AnyPostgreSQLEventStoreDriver = AnyPostgreSQLEventStoreDriver,
> = Omit<
  PostgreSQLEventStoreConsumerConfig<EventType>,
  'stopWhen' | 'processors'
> &
  PostgreSQLEventStoreConsumerConnectionOptions<EventType, Driver> & {
    lock?: {
      acquisitionPolicy?: LockAcquisitionPolicy;
      timeoutSeconds?: number;
    };
  } & (
    | {
        projections: (
          | ProjectorOptions<
              EventType,
              ReadEventMetadataWithGlobalPosition,
              PostgreSQLProcessorHandlerContext<Driver>
            >
          | PostgreSQLProjectionDefinition<EventType, EventType, Driver>
        )[];
      }
    | ProjectorOptions<
        EventType,
        ReadEventMetadataWithGlobalPosition,
        PostgreSQLProcessorHandlerContext<Driver>
      >
  );

/**
 * Creates a consumer configured to rebuild one or more PostgreSQL projections
 * until no messages are left. Uses a 100-attempt lock acquisition retry policy
 * by default so rebuilds can wait for active projectors to stop.
 *
 * @param options Connection, projection definitions and consumer options.
 * @returns A {@link PostgreSQLEventStoreConsumer} ready to start the rebuild.
 */
export const rebuildPostgreSQLProjections = <
  EventType extends AnyEvent = AnyEvent,
  Driver extends AnyPostgreSQLEventStoreDriver = AnyPostgreSQLEventStoreDriver,
>(
  options: RebuildPostgreSQLProjectionsOptions<EventType, Driver>,
): PostgreSQLEventStoreConsumer<EventType, Driver> => {
  const consumer = postgreSQLEventStoreConsumer<EventType, Driver>({
    ...options,
    stopWhen: { noMessagesLeft: true },
  });

  const lock = { acquisitionPolicy: defaultRebuildLockPolicy, ...options.lock };

  const projections: (Omit<
    ProjectorOptions<
      EventType,
      ReadEventMetadataWithGlobalPosition,
      PostgreSQLProcessorHandlerContext<Driver>
    >,
    'processorId'
  > & { processorId?: string })[] =
    'projections' in options
      ? options.projections.map((p) =>
          'projection' in p
            ? {
                truncateOnStart: true,
                processorId: getProjectorId({
                  projectionName: p.projection.name ?? unknownTag,
                }),
                ...p,
              }
            : {
                projection: p,
                processorId: getProjectorId({
                  projectionName: p.name ?? unknownTag,
                }),
                truncateOnStart: true,
              },
        )
      : [options];

  for (const projectionDefinition of projections) {
    consumer.projector({
      ...projectionDefinition,
      truncateOnStart: projectionDefinition.truncateOnStart ?? true,
      lock,
    });
  }

  return consumer;
};
