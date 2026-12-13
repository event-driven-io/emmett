import { SQL } from '@event-driven-io/dumbo';
import type { Event } from '@event-driven-io/emmett';
import { describe, expectTypeOf, it } from 'vitest';
import type { AnyPostgreSQLEventStoreDriver } from '..';
import type { CreateEventStoreSchemaOptions } from '../schema';
import {
  postgreSQLProjection,
  postgreSQLRawBatchSQLProjection,
  postgreSQLRawSQLProjection,
  type PostgreSQLProjectionDefinition,
  type PostgreSQLProjectionEnsureMigratedOptions,
} from './postgreSQLProjection';

type Counted = Event<'Counted', { by: number }>;

type ExportableProjection = PostgreSQLProjectionDefinition<
  Counted,
  Counted,
  AnyPostgreSQLEventStoreDriver
>;

void describe('PostgreSQL projection', () => {
  void describe('created without a driver', () => {
    void it('has a type that libraries can export without annotation', () => {
      const projection = postgreSQLProjection<Counted>({
        name: 'counts',
        canHandle: ['Counted'],
        handle: async () => {},
      });

      expectTypeOf(projection).toEqualTypeOf<ExportableProjection>();
    });

    void it('has a raw SQL type that libraries can export without annotation', () => {
      const projection = postgreSQLRawSQLProjection<Counted>({
        name: 'audit',
        canHandle: ['Counted'],
        evolve: (event) =>
          SQL`INSERT INTO audit (by) VALUES (${event.data.by})`,
      });

      expectTypeOf(projection).toEqualTypeOf<ExportableProjection>();
    });

    void it('has a raw batch SQL type that libraries can export without annotation', () => {
      const projection = postgreSQLRawBatchSQLProjection<Counted>({
        name: 'audit',
        canHandle: ['Counted'],
        evolve: (events) =>
          events.map(
            (event) => SQL`INSERT INTO audit (by) VALUES (${event.data.by})`,
          ),
      });

      expectTypeOf(projection).toEqualTypeOf<ExportableProjection>();
    });
  });
});

void describe('PostgreSQL migration options', () => {
  void it('accept the lock timeout and PostgreSQL timeouts', () => {
    type Options = {
      migrationTimeoutMS: number;
      lockTimeoutMS: number;
      timeouts: { statementMS: number; lockMS: number };
    };

    expectTypeOf<Options>().toExtend<CreateEventStoreSchemaOptions>();
    expectTypeOf<Options>().toExtend<
      NonNullable<PostgreSQLProjectionEnsureMigratedOptions>
    >();
  });

  void it('reject SQLite timeouts', () => {
    type Options = { timeouts: { busyMS: number } };

    expectTypeOf<Options>().not.toExtend<CreateEventStoreSchemaOptions>();
    expectTypeOf<Options>().not.toExtend<
      NonNullable<PostgreSQLProjectionEnsureMigratedOptions>
    >();
  });
});
