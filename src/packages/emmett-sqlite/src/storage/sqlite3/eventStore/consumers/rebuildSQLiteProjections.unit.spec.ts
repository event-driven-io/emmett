import { assertEqual, assertOk } from '@event-driven-io/emmett';
import { v7 as uuid } from 'uuid';
import { describe, it } from 'vitest';
import { sqlite3EventStoreDriver } from '../../../../sqlite3';
import { rebuildSQLiteProjections } from '../../../../eventStore/consumers/rebuildSQLiteProjections';

const connectionOptions = {
  driver: sqlite3EventStoreDriver,
  fileName: ':memory:',
};

const dummyProjection = (name: string) => ({
  name,
  canHandle: [],
  handle: () => Promise.resolve(),
});

void describe('rebuildSQLiteProjections', () => {
  void describe('single projection via projection option', () => {
    void it('should create consumer with single processor', async () => {
      // Given
      const projectionName = `projection_${uuid()}`;

      // When
      await using consumer = rebuildSQLiteProjections({
        ...connectionOptions,
        projection: dummyProjection(projectionName),
      });

      // Then
      assertEqual(1, consumer.processors.length);
    });

    void it('should generate processorId from projection name', async () => {
      // Given
      const projectionName = `projection_${uuid()}`;

      // When
      await using consumer = rebuildSQLiteProjections({
        ...connectionOptions,
        projection: dummyProjection(projectionName),
      });

      // Then
      assertEqual(
        `emt:processor:projector:${projectionName}`,
        consumer.processors[0]!.id,
      );
    });

    void it('should set processor type to projector', async () => {
      // Given
      const projectionName = `projection_${uuid()}`;

      // When
      await using consumer = rebuildSQLiteProjections({
        ...connectionOptions,
        projection: dummyProjection(projectionName),
      });

      // Then
      assertEqual('projector', consumer.processors[0]!.type);
    });
  });

  void describe('multiple projections via projections option', () => {
    void it('should create consumer with multiple processors for projection definitions', async () => {
      // Given
      const projection1Name = `projection1_${uuid()}`;
      const projection2Name = `projection2_${uuid()}`;

      // When
      await using consumer = rebuildSQLiteProjections({
        ...connectionOptions,
        projections: [
          dummyProjection(projection1Name),
          dummyProjection(projection2Name),
        ],
      });

      // Then
      assertEqual(2, consumer.processors.length);
      assertEqual(
        `emt:processor:projector:${projection1Name}`,
        consumer.processors[0]!.id,
      );
      assertEqual(
        `emt:processor:projector:${projection2Name}`,
        consumer.processors[1]!.id,
      );
    });

    void it('should create consumer with multiple processors for projector options', async () => {
      // Given
      const projection1Name = `projection1_${uuid()}`;
      const projection2Name = `projection2_${uuid()}`;

      // When
      await using consumer = rebuildSQLiteProjections({
        ...connectionOptions,
        projections: [
          { projection: dummyProjection(projection1Name) },
          { projection: dummyProjection(projection2Name) },
        ],
      });

      // Then
      assertEqual(2, consumer.processors.length);
      assertEqual(
        `emt:processor:projector:${projection1Name}`,
        consumer.processors[0]!.id,
      );
      assertEqual(
        `emt:processor:projector:${projection2Name}`,
        consumer.processors[1]!.id,
      );
    });

    void it('should handle mixed projection definitions and projector options', async () => {
      // Given
      const projection1Name = `projection1_${uuid()}`;
      const projection2Name = `projection2_${uuid()}`;

      // When
      await using consumer = rebuildSQLiteProjections({
        ...connectionOptions,
        projections: [
          dummyProjection(projection1Name),
          { projection: dummyProjection(projection2Name) },
        ],
      });

      // Then
      assertEqual(2, consumer.processors.length);
      assertEqual(
        `emt:processor:projector:${projection1Name}`,
        consumer.processors[0]!.id,
      );
      assertEqual(
        `emt:processor:projector:${projection2Name}`,
        consumer.processors[1]!.id,
      );
    });
  });

  void describe('custom processorId', () => {
    void it('should use custom processorId when provided in projector options', async () => {
      // Given
      const projectionName = `projection_${uuid()}`;
      const customProcessorId = `custom:processor:${uuid()}`;

      // When
      await using consumer = rebuildSQLiteProjections({
        ...connectionOptions,
        projections: [
          {
            processorId: customProcessorId,
            projection: dummyProjection(projectionName),
          },
        ],
      });

      // Then
      assertEqual(customProcessorId, consumer.processors[0]!.id);
    });
  });

  void describe('consumer configuration', () => {
    void it('should expose projector method on consumer', async () => {
      // Given
      const projectionName = `projection_${uuid()}`;

      // When
      await using consumer = rebuildSQLiteProjections({
        ...connectionOptions,
        projection: dummyProjection(projectionName),
      });

      // Then
      assertOk(typeof consumer.projector === 'function');
    });

    void it('should expose reactor method on consumer', async () => {
      // Given
      const projectionName = `projection_${uuid()}`;

      // When
      await using consumer = rebuildSQLiteProjections({
        ...connectionOptions,
        projection: dummyProjection(projectionName),
      });

      // Then
      assertOk(typeof consumer.reactor === 'function');
    });

    void it('should generate unique consumerId', async () => {
      // Given
      const projectionName = `projection_${uuid()}`;

      // When
      await using consumer1 = rebuildSQLiteProjections({
        ...connectionOptions,
        projection: dummyProjection(projectionName),
      });

      await using consumer2 = rebuildSQLiteProjections({
        ...connectionOptions,
        projection: dummyProjection(projectionName),
      });

      // Then
      assertOk(
        typeof consumer1.consumerId === 'string' &&
          consumer1.consumerId.length > 0,
      );
      assertOk(consumer1.consumerId !== consumer2.consumerId);
    });

    void it('should use provided consumerId', async () => {
      // Given
      const projectionName = `projection_${uuid()}`;
      const customConsumerId = `consumer_${uuid()}`;

      // When
      await using consumer = rebuildSQLiteProjections({
        ...connectionOptions,
        consumerId: customConsumerId,
        projection: dummyProjection(projectionName),
      });

      // Then
      assertEqual(customConsumerId, consumer.consumerId);
    });
  });

  void describe('processor instance uniqueness', () => {
    void it('should generate unique instanceId for each processor', async () => {
      // Given
      const projection1Name = `projection_${uuid()}`;
      const projection2Name = `projection_${uuid()}`;

      // When
      await using consumer = rebuildSQLiteProjections({
        ...connectionOptions,
        projections: [
          dummyProjection(projection1Name),
          dummyProjection(projection2Name),
        ],
      });

      // Then
      const instanceId1 = consumer.processors[0]!.instanceId;
      const instanceId2 = consumer.processors[1]!.instanceId;
      assertOk(instanceId1 !== instanceId2);
    });
  });
});
