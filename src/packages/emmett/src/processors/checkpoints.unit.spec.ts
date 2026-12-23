import { v4 as uuid } from 'uuid';
import { describe, expectTypeOf, it } from 'vitest';
import { getInMemoryDatabase } from '../database';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertRejects,
  assertTrue,
} from '../testing';
import type { Event, ReadEventMetadata, RecordedMessage } from '../typing';
import { asyncAwaiter } from '../utils';
import {
  bigIntProcessorCheckpoint,
  cachedCheckpointer,
  isCheckpointConflict,
  ProcessorCheckpoint,
  type Checkpointer,
} from './checkpoints';
import { inMemoryCheckpointer } from './inMemoryProcessors';
import {
  defaultProcessingMessageProcessingScope,
  MessageProcessor,
  reactor,
} from './processors';

type TestEvent = Event<'test', { counter: number }>;
type TestMetadata = ReadEventMetadata & {
  checkpoint: ProcessorCheckpoint;
  globalPosition: ProcessorCheckpoint;
  streamPosition: bigint;
};

const recordedEvent = (
  counter: number,
): RecordedMessage<TestEvent, TestMetadata> => ({
  type: 'test',
  kind: 'Event',
  schemaVersion: 1,
  data: { counter },
  metadata: {
    streamName: 'test-stream',
    messageId: uuid(),
    checkpoint: bigIntProcessorCheckpoint(BigInt(counter)),
    globalPosition: bigIntProcessorCheckpoint(BigInt(counter)),
    streamPosition: BigInt(counter),
  },
});

void describe('ProcessorCheckpoint.compare', () => {
  const a = ProcessorCheckpoint('1');
  const b = ProcessorCheckpoint('2');

  void it('returns a negative number when the first is lower', () => {
    assertEqual(true, ProcessorCheckpoint.compare(a, b) < 0);
  });

  void it('returns a positive number when the first is higher', () => {
    assertEqual(true, ProcessorCheckpoint.compare(b, a) > 0);
  });

  void it('returns 0 when the checkpoints are equal', () => {
    assertEqual(0, ProcessorCheckpoint.compare(a, ProcessorCheckpoint('1')));
  });
});

void describe('isCheckpointConflict', () => {
  void it.each(['TAKEN_OVER', 'MISMATCH'] as const)(
    'returns true for %s',
    (reason) => {
      assertTrue(isCheckpointConflict({ success: false, reason }));
    },
  );

  void it.each(['IGNORED', 'CURRENT_AHEAD'] as const)(
    'returns false for %s',
    (reason) => {
      assertFalse(isCheckpointConflict({ success: false, reason }));
    },
  );

  void it('returns false for successful results', () => {
    assertFalse(
      isCheckpointConflict({
        success: true,
        newCheckpoint: ProcessorCheckpoint('1'),
      }),
    );
  });
});

void describe('Checkpointer.reset', () => {
  void it('requires reset on a Checkpointer', () => {
    expectTypeOf<
      Omit<Checkpointer<TestEvent, TestMetadata>, 'reset'>
    >().not.toExtend<Checkpointer<TestEvent, TestMetadata>>();
  });

  void it('resets a stored checkpoint to an explicit earlier position', async () => {
    const checkpointer = inMemoryCheckpointer<TestEvent, TestMetadata>({
      database: getInMemoryDatabase(),
    });
    const processorId = uuid();
    const m1 = recordedEvent(1);
    const m3 = recordedEvent(3);

    await checkpointer.store(
      { processorId, version: 1, message: m3, lastCheckpoint: null },
      {},
    );

    const reset = await checkpointer.reset(
      { processorId, toPosition: m1.metadata.checkpoint },
      {},
    );
    const stored = await checkpointer.read({ processorId }, {});

    assertDeepEqual(
      {
        success: true,
        newCheckpoint: m1.metadata.checkpoint,
      },
      reset,
    );
    assertDeepEqual(
      {
        lastCheckpoint: m1.metadata.checkpoint,
      },
      stored,
    );
  });

  void it.each([
    { label: 'omitted', toPosition: undefined },
    { label: 'BEGINNING', toPosition: 'BEGINNING' as const },
  ])(
    'resets a stored checkpoint to BEGINNING when toPosition is $label',
    async ({ toPosition }) => {
      const checkpointer = inMemoryCheckpointer<TestEvent, TestMetadata>({
        database: getInMemoryDatabase(),
      });
      const processorId = uuid();
      const m1 = recordedEvent(1);

      await checkpointer.store(
        { processorId, version: 1, message: m1, lastCheckpoint: null },
        {},
      );

      const reset = await checkpointer.reset({ processorId, toPosition }, {});
      const stored = await checkpointer.read({ processorId }, {});

      assertDeepEqual({ success: true, newCheckpoint: null }, reset);
      assertDeepEqual({ lastCheckpoint: null }, stored);
    },
  );

  void it('resets to BEGINNING idempotently when no checkpoint exists yet', async () => {
    const checkpointer = inMemoryCheckpointer<TestEvent, TestMetadata>({
      database: getInMemoryDatabase(),
    });
    const processorId = uuid();

    const reset = await checkpointer.reset({ processorId }, {});
    const stored = await checkpointer.read({ processorId }, {});

    assertDeepEqual({ success: true, newCheckpoint: null }, reset);
    assertDeepEqual({ lastCheckpoint: null }, stored);
  });

  void it('stores the target position when resetting a missing processor to an explicit position', async () => {
    const checkpointer = inMemoryCheckpointer<TestEvent, TestMetadata>({
      database: getInMemoryDatabase(),
    });
    const processorId = uuid();
    const pos1 = bigIntProcessorCheckpoint(1n);

    const reset = await checkpointer.reset(
      { processorId, toPosition: pos1 },
      {},
    );
    const stored = await checkpointer.read({ processorId }, {});

    assertDeepEqual({ success: true, newCheckpoint: pos1 }, reset);
    assertDeepEqual({ lastCheckpoint: pos1 }, stored);
  });

  void it('keeps the checkpoints of other versions and partitions when resetting one partition', async () => {
    const checkpointer = inMemoryCheckpointer<TestEvent, TestMetadata>({
      database: getInMemoryDatabase(),
    });
    const processorId = uuid();
    const m1 = recordedEvent(1);
    const m2 = recordedEvent(2);
    const m3 = recordedEvent(3);

    await checkpointer.store(
      { processorId, version: 1, message: m1, lastCheckpoint: null },
      {},
    );
    await checkpointer.store(
      { processorId, version: 2, message: m2, lastCheckpoint: null },
      {},
    );
    await checkpointer.store(
      {
        processorId,
        partition: 'emt:queue:audit-stream',
        version: 1,
        message: m3,
        lastCheckpoint: null,
      },
      {},
    );

    await checkpointer.reset(
      {
        processorId,
        partition: 'emt:queue:audit-stream',
        version: 1,
        toPosition: 'BEGINNING',
      },
      {},
    );

    const storedV1 = await checkpointer.read({ processorId, version: 1 }, {});
    const storedV2 = await checkpointer.read({ processorId, version: 2 }, {});
    const storedPartition = await checkpointer.read(
      { processorId, partition: 'emt:queue:audit-stream', version: 1 },
      {},
    );

    assertDeepEqual({ lastCheckpoint: m1.metadata.checkpoint }, storedV1);
    assertDeepEqual({ lastCheckpoint: m2.metadata.checkpoint }, storedV2);
    assertDeepEqual({ lastCheckpoint: null }, storedPartition);
  });

  void it.each([
    {
      label: 'an earlier checkpoint',
      expectedCheckpoint: bigIntProcessorCheckpoint(1n),
    },
    { label: 'null', expectedCheckpoint: null },
  ])(
    'returns MISMATCH when expectedCheckpoint is $label instead of the stored checkpoint',
    async ({ expectedCheckpoint }) => {
      const checkpointer = inMemoryCheckpointer<TestEvent, TestMetadata>({
        database: getInMemoryDatabase(),
      });
      const processorId = uuid();
      const m3 = recordedEvent(3);

      await checkpointer.store(
        { processorId, version: 1, message: m3, lastCheckpoint: null },
        {},
      );

      const reset = await checkpointer.reset(
        { processorId, toPosition: 'BEGINNING', expectedCheckpoint },
        {},
      );
      const stored = await checkpointer.read({ processorId }, {});

      assertDeepEqual({ success: false, reason: 'MISMATCH' }, reset);
      assertDeepEqual({ lastCheckpoint: m3.metadata.checkpoint }, stored);
    },
  );

  void it('resets when expectedCheckpoint matches the stored checkpoint', async () => {
    const checkpointer = inMemoryCheckpointer<TestEvent, TestMetadata>({
      database: getInMemoryDatabase(),
    });
    const processorId = uuid();
    const m1 = recordedEvent(1);
    const m3 = recordedEvent(3);

    await checkpointer.store(
      { processorId, version: 1, message: m3, lastCheckpoint: null },
      {},
    );

    const reset = await checkpointer.reset(
      {
        processorId,
        toPosition: m1.metadata.checkpoint,
        expectedCheckpoint: m3.metadata.checkpoint,
      },
      {},
    );
    const stored = await checkpointer.read({ processorId }, {});

    assertDeepEqual(
      {
        success: true,
        newCheckpoint: m1.metadata.checkpoint,
      },
      reset,
    );
    assertDeepEqual(
      {
        lastCheckpoint: m1.metadata.checkpoint,
      },
      stored,
    );
  });

  void it('returns MISMATCH when storing with a stale checkpoint after reset to BEGINNING', async () => {
    const checkpointer = inMemoryCheckpointer<TestEvent, TestMetadata>({
      database: getInMemoryDatabase(),
    });
    const processorId = uuid();
    const m3 = recordedEvent(3);
    const m4 = recordedEvent(4);

    await checkpointer.store(
      { processorId, version: 1, message: m3, lastCheckpoint: null },
      {},
    );
    await checkpointer.reset({ processorId, toPosition: 'BEGINNING' }, {});

    const staleStore = await checkpointer.store(
      {
        processorId,
        version: 1,
        message: m4,
        lastCheckpoint: m3.metadata.checkpoint,
      },
      {},
    );
    const stored = await checkpointer.read({ processorId }, {});

    assertDeepEqual({ success: false, reason: 'MISMATCH' }, staleStore);
    assertDeepEqual({ lastCheckpoint: null }, stored);
  });

  void it('rolls back the in-flight batch and stops without retrying when its checkpoint is reset during handling', async () => {
    const checkpointer = inMemoryCheckpointer<TestEvent, TestMetadata>({
      database: getInMemoryDatabase(),
    });
    const processorId = uuid();
    const m1 = recordedEvent(1);
    const m3 = recordedEvent(3);
    const m4 = recordedEvent(4);
    const m5 = recordedEvent(5);
    let rolledBack = false;
    const handlingM5 = asyncAwaiter<void>();
    const finishM5 = asyncAwaiter<void>();
    let m4Attempts = 0;

    const processor = reactor<TestEvent, TestMetadata>({
      processorId,
      checkpoints: checkpointer,
      processingScope: async (handler, partialContext) => {
        const result = await defaultProcessingMessageProcessingScope(
          handler,
          partialContext,
        );
        rolledBack = !MessageProcessor.result.isSuccess(result);
        return result;
      },
      retry: { retries: 3, minTimeout: 0 },
      eachMessage: async (message) => {
        if (message.data.counter === 4) m4Attempts++;
        if (message.data.counter === 5) {
          handlingM5.resolve();
          await finishM5.wait;
        }
      },
    });

    await processor.start({});
    await processor.handle([m1, m3], {});

    const inFlightBatch = processor.handle([m4, m5], {});
    await handlingM5.wait;
    await checkpointer.reset(
      { processorId, toPosition: m1.metadata.checkpoint },
      {},
    );
    finishM5.resolve();

    assertDeepEqual({ type: 'STOP', reason: 'MISMATCH' }, await inFlightBatch);
    assertTrue(rolledBack);
    assertEqual(1, m4Attempts);
    assertFalse(processor.isActive);
    assertDeepEqual(
      {
        lastCheckpoint: m1.metadata.checkpoint,
      },
      await checkpointer.read({ processorId }, {}),
    );

    await processor.close({});
  });

  void it('replays from the reset position when a processor restarts', async () => {
    const checkpointer = inMemoryCheckpointer<TestEvent, TestMetadata>({
      database: getInMemoryDatabase(),
    });
    const processorId = uuid();
    const messages = [1, 2, 3, 4, 5].map(recordedEvent);
    const handled: number[] = [];

    const createProcessor = () =>
      reactor<TestEvent, TestMetadata>({
        processorId,
        checkpoints: checkpointer,
        eachMessage: (message) => {
          handled.push(message.data.counter);
          return Promise.resolve();
        },
      });

    const firstProcessor = createProcessor();
    await firstProcessor.start({});
    await firstProcessor.handle(messages.slice(0, 3), {});
    await firstProcessor.close({});

    await checkpointer.reset(
      { processorId, toPosition: messages[0]!.metadata.checkpoint },
      {},
    );

    const restartedProcessor = createProcessor();
    const restartedPosition = await restartedProcessor.start({});
    handled.length = 0;
    await restartedProcessor.handle(messages, {});
    const stored = await checkpointer.read({ processorId }, {});

    assertDeepEqual(
      {
        lastCheckpoint: messages[0]!.metadata.checkpoint,
      },
      restartedPosition,
    );
    assertDeepEqual([2, 3, 4, 5], handled);
    assertDeepEqual(
      {
        lastCheckpoint: messages[4]!.metadata.checkpoint,
      },
      stored,
    );

    await restartedProcessor.close({});
  });
});

void describe('cachedCheckpointer', () => {
  void it('serves subsequent reads from cache and updates the cache on successful store', async () => {
    const inner = inMemoryCheckpointer<TestEvent, TestMetadata>({
      database: getInMemoryDatabase(),
    });
    let reads = 0;
    const wrapped = cachedCheckpointer<TestEvent, TestMetadata>({
      ...inner,
      read: (options, context) => {
        reads++;
        return inner.read(options, context);
      },
    });
    const processorId = uuid();
    const m1 = recordedEvent(1);

    assertEqual(null, wrapped.current);
    assertDeepEqual(
      { lastCheckpoint: null },
      await wrapped.read({ processorId }, {}),
    );
    assertEqual(null, wrapped.current);
    assertDeepEqual(
      { lastCheckpoint: null },
      await wrapped.read({ processorId }, {}),
    );
    assertEqual(1, reads);

    await wrapped.store(
      { processorId, version: 1, message: m1, lastCheckpoint: null },
      {},
    );

    assertEqual(m1.metadata.checkpoint, wrapped.current);
    assertDeepEqual(
      { lastCheckpoint: m1.metadata.checkpoint },
      await wrapped.read({ processorId }, {}),
    );
    assertEqual(1, reads);

    wrapped.invalidate();
    assertEqual(null, wrapped.current);
  });

  void it('reads from the underlying checkpointer again after invalidate or reset', async () => {
    const inner = inMemoryCheckpointer<TestEvent, TestMetadata>({
      database: getInMemoryDatabase(),
    });
    let reads = 0;
    const wrapped = cachedCheckpointer<TestEvent, TestMetadata>({
      ...inner,
      read: (options, context) => {
        reads++;
        return inner.read(options, context);
      },
    });
    const processorId = uuid();

    await wrapped.read({ processorId }, {});
    wrapped.invalidate();
    await wrapped.read({ processorId }, {});
    assertEqual(2, reads);

    await wrapped.reset({ processorId }, {});
    await wrapped.read({ processorId }, {});
    assertEqual(3, reads);
  });

  void it.each(['TAKEN_OVER', 'MISMATCH'] as const)(
    'invalidates the cache when store fails with %s',
    async (reason) => {
      let reads = 0;
      const wrapped = cachedCheckpointer<TestEvent, TestMetadata>({
        read: () => {
          reads++;
          return Promise.resolve({ lastCheckpoint: null });
        },
        store: () => Promise.resolve({ success: false, reason }),
        reset: () => Promise.resolve({ success: true, newCheckpoint: null }),
      });
      const processorId = uuid();

      await wrapped.read({ processorId }, {});
      await wrapped.store(
        {
          processorId,
          version: 1,
          message: recordedEvent(1),
          lastCheckpoint: null,
        },
        {},
      );
      await wrapped.read({ processorId }, {});

      assertEqual(2, reads);
    },
  );

  void it('invalidates the cache when store throws', async () => {
    let reads = 0;
    const wrapped = cachedCheckpointer<TestEvent, TestMetadata>({
      read: () => {
        reads++;
        return Promise.resolve({ lastCheckpoint: null });
      },
      store: () => Promise.reject(new Error('db failed')),
      reset: () => Promise.resolve({ success: true, newCheckpoint: null }),
    });
    const processorId = uuid();

    await wrapped.read({ processorId }, {});
    await assertRejects(
      wrapped.store(
        {
          processorId,
          version: 1,
          message: recordedEvent(1),
          lastCheckpoint: null,
        },
        {},
      ),
      (error: unknown) =>
        error instanceof Error && error.message === 'db failed',
    );
    await wrapped.read({ processorId }, {});

    assertEqual(2, reads);
  });
});
