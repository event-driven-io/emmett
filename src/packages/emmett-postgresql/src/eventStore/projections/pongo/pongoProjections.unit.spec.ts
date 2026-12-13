import { SQL } from '@event-driven-io/dumbo';
import type { PostgreSQLQueryPlan } from '@event-driven-io/dumbo/pg';
import type { Event } from '@event-driven-io/emmett';
import type { AnyPostgreSQLPongoClient } from '@event-driven-io/pongo/pg';
import type { sqlite3Driver } from '@event-driven-io/pongo/sqlite3';
import { describe, expectTypeOf, it } from 'vitest';
import type { AnyPostgreSQLEventStoreDriver } from '../..';
import type { pgEventStoreDriver } from '../../../pg';
import type { PostgreSQLProjectionWithSchema } from '../postgreSQLProjection';
import {
  pongoMultiStreamProjection,
  pongoSingleStreamProjection,
  type PongoProjectionHandlerContext,
} from './pongoProjections';

type Counted = Event<'Counted', { by: number }>;
type CountDocument = { count: number };

type ExportableProjection = PostgreSQLProjectionWithSchema<
  Counted,
  Counted,
  AnyPostgreSQLEventStoreDriver
>;

const evolve = (
  document: CountDocument | null,
  event: Counted,
): CountDocument => ({ count: (document?.count ?? 0) + event.data.by });

void describe('Pongo projection', () => {
  void describe('created without a driver', () => {
    void it('has a single stream type that libraries can export without annotation', () => {
      const projection = pongoSingleStreamProjection<CountDocument, Counted>({
        collectionName: 'counts',
        canHandle: ['Counted'],
        evolve,
      });

      expectTypeOf(projection).toEqualTypeOf<ExportableProjection>();
    });

    void it('has a multi stream type that libraries can export without annotation', () => {
      const projection = pongoMultiStreamProjection<CountDocument, Counted>({
        collectionName: 'counts',
        canHandle: ['Counted'],
        getDocumentId: (event) => event.metadata.streamName,
        evolve,
      });

      expectTypeOf(projection).toEqualTypeOf<ExportableProjection>();
    });
  });
});

void describe('Pongo projection handler context', () => {
  void it('gives handlers a PostgreSQL Pongo client', () => {
    expectTypeOf<
      PongoProjectionHandlerContext['pongo']
    >().toEqualTypeOf<AnyPostgreSQLPongoClient>();
  });

  void it('returns PostgreSQL query plans from the Pongo client', () => {
    const explain = (context: PongoProjectionHandlerContext) =>
      context.pongo.db().sql.explain(SQL`SELECT 1`);

    expectTypeOf(explain).returns.resolves.toEqualTypeOf<PostgreSQLQueryPlan>();
  });

  void it('rejects a SQLite Pongo driver on a PostgreSQL event store driver', () => {
    expectTypeOf<
      Omit<typeof pgEventStoreDriver, 'pongoDriver'> & {
        pongoDriver: typeof sqlite3Driver;
      }
    >().not.toExtend<AnyPostgreSQLEventStoreDriver>();
  });
});
