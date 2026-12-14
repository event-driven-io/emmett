import { v4 as uuid } from 'uuid';
import { describe, it } from 'vitest';
import { getInMemoryDatabase } from '../database';
import { assertDeepEqual, assertEqual } from '../testing';
import type { Event, ReadEventMetadata, RecordedMessage } from '../typing';
import { asyncAwaiter } from '../utils';
import {
  bigIntProcessorCheckpoint,
  ProcessorCheckpoint,
  type Checkpointer,
} from './checkpoints';
import { inMemoryCheckpointer } from './inMemoryProcessors';
import {
  defaultProcessingMessageProcessingScope,
  MessageProcessor,
  reactor,
  type MessageProcessingScope,
} from './processors';

type TestEvent = Event<'test', { counter: number }>;
type TestMetadata = ReadEventMetadata & {
  checkpoint: ProcessorCheckpoint;
  globalPosition: bigint;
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
    globalPosition: BigInt(counter),
    streamPosition: BigInt(counter),
  },
});

void describe('ProcessorCheckpoint.compare', () => {
  const a = ProcessorCheckpoint('1');
  const b = ProcessorCheckpoint('2');

  void it('returns a negative number when the first is lower', () => {
    assertEqual(ProcessorCheckpoint.compare(a, b) < 0, true);
  });

  void it('returns a positive number when the first is higher', () => {
    assertEqual(ProcessorCheckpoint.compare(b, a) > 0, true);
  });

  void it('returns 0 when the checkpoints are equal', () => {
    assertEqual(ProcessorCheckpoint.compare(a, ProcessorCheckpoint('1')), 0);
  });
});

void describe('Checkpointer.reset', () => {
  void it('requires reset on the Checkpointer interface at compile time', () => {
    // @ts-expect-error reset is required on Checkpointer
    const incompleteCheckpointer: Checkpointer<TestEvent, TestMetadata> = {
      read: () => Promise.resolve({ lastCheckpoint: null }),
      store: () => Promise.resolve({ success: true, newCheckpoint: null }),
    };

    assertEqual(typeof incompleteCheckpointer.read, 'function');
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

    assertDeepEqual(reset, {
      success: true,
      newCheckpoint: m1.metadata.checkpoint,
    });
    assertDeepEqual(stored, {
      lastCheckpoint: m1.metadata.checkpoint,
    });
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

      assertDeepEqual(reset, { success: true, newCheckpoint: null });
      assertDeepEqual(stored, { lastCheckpoint: null });
    },
  );

  void it('resets to BEGINNING idempotently when no checkpoint exists yet', async () => {
    const checkpointer = inMemoryCheckpointer<TestEvent, TestMetadata>({
      database: getInMemoryDatabase(),
    });
    const processorId = uuid();

    const reset = await checkpointer.reset({ processorId }, {});
    const stored = await checkpointer.read({ processorId }, {});

    assertDeepEqual(reset, { success: true, newCheckpoint: null });
    assertDeepEqual(stored, { lastCheckpoint: null });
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

    assertDeepEqual(reset, { success: true, newCheckpoint: pos1 });
    assertDeepEqual(stored, { lastCheckpoint: pos1 });
  });

  void it('isolates checkpoints by partition and version in inMemoryCheckpointer', async () => {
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

    assertDeepEqual(storedV1, { lastCheckpoint: m1.metadata.checkpoint });
    assertDeepEqual(storedV2, { lastCheckpoint: m2.metadata.checkpoint });
    assertDeepEqual(storedPartition, { lastCheckpoint: null });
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

      assertDeepEqual(reset, { success: false, reason: 'MISMATCH' });
      assertDeepEqual(stored, { lastCheckpoint: m3.metadata.checkpoint });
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

    assertDeepEqual(reset, {
      success: true,
      newCheckpoint: m1.metadata.checkpoint,
    });
    assertDeepEqual(stored, {
      lastCheckpoint: m1.metadata.checkpoint,
    });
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

    assertDeepEqual(staleStore, { success: false, reason: 'MISMATCH' });
    assertDeepEqual(stored, { lastCheckpoint: null });
  });

  void it('rolls back the batch transaction and stops without retrying on live MISMATCH', async () => {
    const checkpointer = inMemoryCheckpointer<TestEvent, TestMetadata>({
      database: getInMemoryDatabase(),
    });
    const processorId = uuid();
    const m1 = recordedEvent(1);
    const m3 = recordedEvent(3);
    const m4 = recordedEvent(4);
    const m5 = recordedEvent(5);

    let committedRows: number[] = [];
    let stagedRows: number[] = [];
    const processingScope: MessageProcessingScope = async (
      handler,
      partialContext,
    ) => {
      stagedRows = [...committedRows];
      const result = await defaultProcessingMessageProcessingScope(
        handler,
        partialContext,
      );
      if (!MessageProcessor.result.isError(result)) {
        committedRows = [...stagedRows];
      }
      return result;
    };

    const enteredSecondBatch = asyncAwaiter<void>();
    const releaseSecondBatch = asyncAwaiter<void>();
    let secondBatchAttempts = 0;

    const processor = reactor<TestEvent, TestMetadata>({
      processorId,
      checkpoints: checkpointer,
      processingScope,
      retry: { retries: 3, minTimeout: 0 },
      eachMessage: async (message) => {
        stagedRows.push(message.data.counter);
        if (message.data.counter === 4) secondBatchAttempts++;
        if (message.data.counter === 5) {
          enteredSecondBatch.resolve();
          await releaseSecondBatch.wait;
        }
      },
    });

    await processor.start({});
    await processor.handle([m1, m3], {});

    const inFlightBatch = processor.handle([m4, m5], {});
    await enteredSecondBatch.wait;

    await checkpointer.reset(
      { processorId, toPosition: m1.metadata.checkpoint },
      {},
    );
    releaseSecondBatch.resolve();

    const batchResult = await inFlightBatch;
    const stored = await checkpointer.read({ processorId }, {});

    assertDeepEqual(batchResult, { type: 'STOP', reason: 'MISMATCH' });
    assertEqual(secondBatchAttempts, 1);
    assertEqual(processor.isActive, false);
    assertDeepEqual(committedRows, [1, 3]);
    assertDeepEqual(stored, { lastCheckpoint: m1.metadata.checkpoint });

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

    assertDeepEqual(restartedPosition, {
      lastCheckpoint: messages[0]!.metadata.checkpoint,
    });
    assertDeepEqual(handled, [2, 3, 4, 5]);
    assertDeepEqual(stored, {
      lastCheckpoint: messages[4]!.metadata.checkpoint,
    });

    await restartedProcessor.close({});
  });
});
