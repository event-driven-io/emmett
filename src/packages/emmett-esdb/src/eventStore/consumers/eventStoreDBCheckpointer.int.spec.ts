import {
  ProcessorCheckpoint,
  assertDeepEqual,
  assertEqual,
  type Event,
  type ReadEventMetadataWithGlobalPosition,
  type RecordedMessage,
} from '@event-driven-io/emmett';
import type { EventStoreDBClient } from '@eventstore/db-client';
import { beforeAll, describe, it } from 'vitest';
import { v4 as uuid } from 'uuid';
import { getSharedEventStoreDB } from '../../testing/sharedEventStoreDB';
import {
  eventStoreDBCheckpointer,
  getEventStoreDBCheckpointStreamName,
  readEventStoreDBProcessorCheckpoint,
  resetEventStoreDBProcessorCheckpoint,
  storeEventStoreDBProcessorCheckpoint,
  type EventStoreDBCheckpointStored,
} from './eventStoreDBCheckpointer';

void describe('EventStoreDB processor checkpointer', () => {
  let client: EventStoreDBClient;

  beforeAll(() => {
    client = getSharedEventStoreDB().getClient();
  });

  void it('reads no checkpoint when the checkpoint stream does not exist', async () => {
    const checkpoint = await readEventStoreDBProcessorCheckpoint(client, {
      processorId: uuid(),
    });

    assertDeepEqual(checkpoint, {
      lastCheckpoint: null,
      storeRevision: null,
    });
  });

  void it('stores and reads checkpoints using the stream revision for concurrency', async () => {
    const processorId = uuid();
    const firstPosition = ProcessorCheckpoint('10');
    const secondPosition = ProcessorCheckpoint('20');
    const initial = await readEventStoreDBProcessorCheckpoint(client, {
      processorId,
    });

    const firstStore = await storeEventStoreDBProcessorCheckpoint(client, {
      processorId,
      newCheckpoint: firstPosition,
      previousCheckpoint: initial,
    });

    assertDeepEqual(firstStore, {
      success: true,
      newCheckpoint: firstPosition,
      storeRevision: 0n,
    });

    if (!firstStore.success) return;

    const secondStore = await storeEventStoreDBProcessorCheckpoint(client, {
      processorId,
      newCheckpoint: secondPosition,
      previousCheckpoint: {
        lastCheckpoint: firstStore.newCheckpoint,
        storeRevision: firstStore.storeRevision,
      },
    });

    assertDeepEqual(secondStore, {
      success: true,
      newCheckpoint: secondPosition,
      storeRevision: 1n,
    });
    assertDeepEqual(
      await readEventStoreDBProcessorCheckpoint(client, { processorId }),
      {
        lastCheckpoint: secondPosition,
        storeRevision: 1n,
      },
    );

    const streamName = getEventStoreDBCheckpointStreamName({ processorId });
    const metadata = await client.getStreamMetadata(streamName);
    const storedEvents = [];
    for await (const event of client.readStream(streamName))
      storedEvents.push(event);

    assertEqual(metadata.metadata?.maxCount, 1);
    assertEqual(storedEvents.length, 1);
  });

  void it('returns MISMATCH when another checkpointer stores first', async () => {
    const processorId = uuid();
    const initial = await readEventStoreDBProcessorCheckpoint(client, {
      processorId,
    });

    const winner = await storeEventStoreDBProcessorCheckpoint(client, {
      processorId,
      newCheckpoint: ProcessorCheckpoint('10'),
      previousCheckpoint: initial,
    });
    const staleStore = await storeEventStoreDBProcessorCheckpoint(client, {
      processorId,
      newCheckpoint: ProcessorCheckpoint('20'),
      previousCheckpoint: initial,
    });

    assertEqual(winner.success, true);
    assertDeepEqual(staleStore, { success: false, reason: 'MISMATCH' });
  });

  void it('retains the stream revision when resetting to a null checkpoint', async () => {
    const processorId = uuid();
    const initial = await readEventStoreDBProcessorCheckpoint(client, {
      processorId,
    });
    const stored = await storeEventStoreDBProcessorCheckpoint(client, {
      processorId,
      newCheckpoint: ProcessorCheckpoint('10'),
      previousCheckpoint: initial,
    });

    assertEqual(stored.success, true);

    const reset = await resetEventStoreDBProcessorCheckpoint(client, {
      processorId,
    });

    assertDeepEqual(reset, {
      lastCheckpoint: null,
      storeRevision: 1n,
    });
    assertDeepEqual(
      await readEventStoreDBProcessorCheckpoint(client, { processorId }),
      reset,
    );

    const storedAfterReset = await storeEventStoreDBProcessorCheckpoint(
      client,
      {
        processorId,
        newCheckpoint: ProcessorCheckpoint('30'),
        previousCheckpoint: reset,
      },
    );

    assertDeepEqual(storedAfterReset, {
      success: true,
      newCheckpoint: ProcessorCheckpoint('30'),
      storeRevision: 2n,
    });
  });

  void it('stores checkpoints independently for each processor partition', async () => {
    const processorId = uuid();
    const firstPartition = { processorId, partition: 'first' };
    const secondPartition = { processorId, partition: 'second' };

    const firstStore = await storeEventStoreDBProcessorCheckpoint(client, {
      ...firstPartition,
      newCheckpoint: ProcessorCheckpoint('10'),
      previousCheckpoint: await readEventStoreDBProcessorCheckpoint(
        client,
        firstPartition,
      ),
    });
    const secondStore = await storeEventStoreDBProcessorCheckpoint(client, {
      ...secondPartition,
      newCheckpoint: ProcessorCheckpoint('20'),
      previousCheckpoint: await readEventStoreDBProcessorCheckpoint(
        client,
        secondPartition,
      ),
    });

    assertEqual(firstStore.success, true);
    assertEqual(secondStore.success, true);
    assertEqual(
      (await readEventStoreDBProcessorCheckpoint(client, firstPartition))
        .lastCheckpoint,
      ProcessorCheckpoint('10'),
    );
    assertEqual(
      (await readEventStoreDBProcessorCheckpoint(client, secondPartition))
        .lastCheckpoint,
      ProcessorCheckpoint('20'),
    );
  });

  void it('resumes from a checkpoint stored by another checkpointer instance', async () => {
    type TestEvent = Event<'TestEvent', Record<string, never>>;

    const processorId = uuid();
    const checkpoint = ProcessorCheckpoint('10');
    const firstCheckpointer = eventStoreDBCheckpointer<
      TestEvent,
      ReadEventMetadataWithGlobalPosition
    >();
    const secondCheckpointer = eventStoreDBCheckpointer<
      TestEvent,
      ReadEventMetadataWithGlobalPosition
    >();
    const message: RecordedMessage<
      TestEvent,
      ReadEventMetadataWithGlobalPosition
    > = {
      kind: 'Event',
      schemaVersion: 1,
      type: 'TestEvent',
      data: {},
      metadata: {
        messageId: uuid(),
        streamName: `test-${uuid()}`,
        streamPosition: 0n,
        globalPosition: checkpoint,
        checkpoint,
      },
    };

    const initial = await firstCheckpointer.read(
      { processorId },
      { session: { client } },
    );
    const stored = await firstCheckpointer.store(
      {
        processorId,
        version: 1,
        message,
        lastCheckpoint: initial.lastCheckpoint,
      },
      { session: { client } },
    );

    assertDeepEqual(stored, { success: true, newCheckpoint: checkpoint });
    assertDeepEqual(
      await secondCheckpointer.read({ processorId }, { session: { client } }),
      { lastCheckpoint: checkpoint },
    );
  });

  void it('records checkpointedAt from the injected clock when storing and resetting checkpoints', async () => {
    type TestEvent = Event<'TestEvent', Record<string, never>>;

    const processorId = uuid();
    const storedAt = new Date('2026-12-09T10:00:00.000Z');
    const resetAt = new Date('2026-12-09T11:30:00.000Z');
    let now = storedAt.getTime();
    const checkpointer = eventStoreDBCheckpointer<
      TestEvent,
      ReadEventMetadataWithGlobalPosition
    >({ clock: { now: () => now } });
    const checkpoint = ProcessorCheckpoint('10');
    const message: RecordedMessage<
      TestEvent,
      ReadEventMetadataWithGlobalPosition
    > = {
      kind: 'Event',
      schemaVersion: 1,
      type: 'TestEvent',
      data: {},
      metadata: {
        messageId: uuid(),
        streamName: `test-${uuid()}`,
        streamPosition: 0n,
        globalPosition: checkpoint,
        checkpoint,
      },
    };
    const streamName = getEventStoreDBCheckpointStreamName({ processorId });

    const readLastCheckpointedAt = async () => {
      let checkpointedAt: string | undefined;
      for await (const resolved of client.readStream(streamName)) {
        const data = resolved.event?.data as
          EventStoreDBCheckpointStored | undefined;
        if (data) checkpointedAt = data.checkpointedAt;
      }
      return checkpointedAt;
    };

    const initial = await checkpointer.read(
      { processorId },
      { session: { client } },
    );
    await checkpointer.store(
      {
        processorId,
        version: 1,
        message,
        lastCheckpoint: initial.lastCheckpoint,
      },
      { session: { client } },
    );

    assertEqual(await readLastCheckpointedAt(), storedAt.toISOString());

    now = resetAt.getTime();
    await checkpointer.reset({ processorId }, { session: { client } });

    assertEqual(await readLastCheckpointedAt(), resetAt.toISOString());
  });

  void describe('eventStoreDBCheckpointer.reset', () => {
    type TestEvent = Event<'TestEvent', Record<string, never>>;

    const makeMessage = (
      checkpoint: ProcessorCheckpoint,
    ): RecordedMessage<TestEvent, ReadEventMetadataWithGlobalPosition> => ({
      kind: 'Event',
      schemaVersion: 1,
      type: 'TestEvent',
      data: {},
      metadata: {
        messageId: uuid(),
        streamName: `test-${uuid()}`,
        streamPosition: 0n,
        globalPosition: checkpoint,
        checkpoint,
      },
    });

    void it('resets a stored checkpoint to an explicit earlier position', async () => {
      const processorId = uuid();
      const pos1 = ProcessorCheckpoint('10');
      const pos3 = ProcessorCheckpoint('30');
      const checkpointer = eventStoreDBCheckpointer<
        TestEvent,
        ReadEventMetadataWithGlobalPosition
      >();

      const initial = await checkpointer.read(
        { processorId },
        { session: { client } },
      );
      await checkpointer.store(
        {
          processorId,
          version: 1,
          message: makeMessage(pos3),
          lastCheckpoint: initial.lastCheckpoint,
        },
        { session: { client } },
      );

      const resetResult = await checkpointer.reset(
        { processorId, toPosition: pos1 },
        { session: { client } },
      );
      const afterReset = await checkpointer.read(
        { processorId },
        { session: { client } },
      );

      assertDeepEqual(resetResult, { success: true, newCheckpoint: pos1 });
      assertDeepEqual(afterReset, { lastCheckpoint: pos1 });
    });

    void it.each([
      { label: 'omitted', toPosition: undefined },
      { label: 'BEGINNING', toPosition: 'BEGINNING' as const },
    ])(
      'resets a stored checkpoint to BEGINNING when toPosition is $label',
      async ({ toPosition }) => {
        const processorId = uuid();
        const pos3 = ProcessorCheckpoint('30');
        const checkpointer = eventStoreDBCheckpointer<
          TestEvent,
          ReadEventMetadataWithGlobalPosition
        >();

        const initial = await checkpointer.read(
          { processorId },
          { session: { client } },
        );
        await checkpointer.store(
          {
            processorId,
            version: 1,
            message: makeMessage(pos3),
            lastCheckpoint: initial.lastCheckpoint,
          },
          { session: { client } },
        );

        const resetResult = await checkpointer.reset(
          { processorId, toPosition },
          { session: { client } },
        );
        const afterReset = await checkpointer.read(
          { processorId },
          { session: { client } },
        );

        assertDeepEqual(resetResult, { success: true, newCheckpoint: null });
        assertDeepEqual(afterReset, { lastCheckpoint: null });
      },
    );

    void it('handles reset to BEGINNING idempotently without creating a stream when no checkpoint exists yet', async () => {
      const processorId = uuid();
      const checkpointer = eventStoreDBCheckpointer<
        TestEvent,
        ReadEventMetadataWithGlobalPosition
      >();

      const resetResult = await checkpointer.reset(
        { processorId },
        { session: { client } },
      );
      const storedAfter = await readEventStoreDBProcessorCheckpoint(client, {
        processorId,
      });

      assertDeepEqual(resetResult, { success: true, newCheckpoint: null });
      assertDeepEqual(storedAfter, {
        lastCheckpoint: null,
        storeRevision: null,
      });
    });

    void it('sets an explicit position when no checkpoint stream exists yet', async () => {
      const processorId = uuid();
      const pos1 = ProcessorCheckpoint('10');
      const checkpointer = eventStoreDBCheckpointer<
        TestEvent,
        ReadEventMetadataWithGlobalPosition
      >();

      const resetResult = await checkpointer.reset(
        { processorId, toPosition: pos1 },
        { session: { client } },
      );
      const afterReset = await checkpointer.read(
        { processorId },
        { session: { client } },
      );
      const explicitStreamName = getEventStoreDBCheckpointStreamName({
        processorId,
      });
      const explicitMetadata =
        await client.getStreamMetadata(explicitStreamName);

      assertDeepEqual(resetResult, { success: true, newCheckpoint: pos1 });
      assertDeepEqual(afterReset, { lastCheckpoint: pos1 });
      assertEqual(explicitMetadata.metadata?.maxCount, 1);
    });

    void it.each([
      {
        label: 'another position',
        expectedCheckpoint: ProcessorCheckpoint('10'),
      },
      { label: 'null', expectedCheckpoint: null },
    ])(
      'returns MISMATCH and leaves stored checkpoint unchanged when expectedCheckpoint is $label',
      async ({ expectedCheckpoint }) => {
        const processorId = uuid();
        const pos3 = ProcessorCheckpoint('30');
        const checkpointer = eventStoreDBCheckpointer<
          TestEvent,
          ReadEventMetadataWithGlobalPosition
        >();

        const initial = await checkpointer.read(
          { processorId },
          { session: { client } },
        );
        await checkpointer.store(
          {
            processorId,
            version: 1,
            message: makeMessage(pos3),
            lastCheckpoint: initial.lastCheckpoint,
          },
          { session: { client } },
        );

        const resetResult = await checkpointer.reset(
          { processorId, toPosition: 'BEGINNING', expectedCheckpoint },
          { session: { client } },
        );
        const afterReset = await checkpointer.read(
          { processorId },
          { session: { client } },
        );

        assertDeepEqual(resetResult, { success: false, reason: 'MISMATCH' });
        assertDeepEqual(afterReset, { lastCheckpoint: pos3 });
      },
    );

    void it('succeeds when expectedCheckpoint matches the stored checkpoint', async () => {
      const processorId = uuid();
      const pos1 = ProcessorCheckpoint('10');
      const pos3 = ProcessorCheckpoint('30');
      const checkpointer = eventStoreDBCheckpointer<
        TestEvent,
        ReadEventMetadataWithGlobalPosition
      >();

      const initial = await checkpointer.read(
        { processorId },
        { session: { client } },
      );
      await checkpointer.store(
        {
          processorId,
          version: 1,
          message: makeMessage(pos3),
          lastCheckpoint: initial.lastCheckpoint,
        },
        { session: { client } },
      );

      const resetResult = await checkpointer.reset(
        { processorId, toPosition: pos1, expectedCheckpoint: pos3 },
        { session: { client } },
      );
      const afterReset = await checkpointer.read(
        { processorId },
        { session: { client } },
      );

      assertDeepEqual(resetResult, { success: true, newCheckpoint: pos1 });
      assertDeepEqual(afterReset, { lastCheckpoint: pos1 });
    });

    void it('causes a subsequent store using the pre-reset checkpoint to return MISMATCH', async () => {
      const processorId = uuid();
      const pos1 = ProcessorCheckpoint('10');
      const pos3 = ProcessorCheckpoint('30');
      const pos4 = ProcessorCheckpoint('40');
      const checkpointer = eventStoreDBCheckpointer<
        TestEvent,
        ReadEventMetadataWithGlobalPosition
      >();

      const initial = await checkpointer.read(
        { processorId },
        { session: { client } },
      );
      await checkpointer.store(
        {
          processorId,
          version: 1,
          message: makeMessage(pos3),
          lastCheckpoint: initial.lastCheckpoint,
        },
        { session: { client } },
      );
      await checkpointer.reset(
        { processorId, toPosition: pos1 },
        { session: { client } },
      );

      const staleStore = await checkpointer.store(
        {
          processorId,
          version: 1,
          message: makeMessage(pos4),
          lastCheckpoint: pos3,
        },
        { session: { client } },
      );
      const storedAfter = await checkpointer.read(
        { processorId },
        { session: { client } },
      );

      assertDeepEqual(staleStore, { success: false, reason: 'MISMATCH' });
      assertDeepEqual(storedAfter, { lastCheckpoint: pos1 });
    });
  });
});
