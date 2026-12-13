import {
  ObservabilityScope,
  ObservabilitySpec,
} from '@event-driven-io/almanac';
import { v4 as uuid } from 'uuid';
import { describe, it } from 'vitest';
import { getInMemoryDatabase } from '../database';
import {
  EmmettAttributes,
  EmmettSpans,
  EmmettTelemetryNaming,
  setupEmmettObservability,
} from '../observability';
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

  void it('resets stored checkpoint to an explicit position and to BEGINNING in memory', async () => {
    const database = getInMemoryDatabase();
    const checkpointer = inMemoryCheckpointer<TestEvent, TestMetadata>({
      database,
    });
    const processorId = uuid();
    const m1 = recordedEvent(1);
    const m3 = recordedEvent(3);

    const stored = await checkpointer.store(
      {
        processorId,
        version: 1,
        message: m3,
        lastCheckpoint: null,
      },
      {},
    );
    assertDeepEqual(stored, {
      success: true,
      newCheckpoint: m3.metadata.checkpoint,
    });

    const resetToPos1 = await checkpointer.reset(
      { processorId, toPosition: m1.metadata.checkpoint },
      {},
    );
    assertDeepEqual(resetToPos1, { lastCheckpoint: m1.metadata.checkpoint });
    assertDeepEqual(await checkpointer.read({ processorId }, {}), {
      lastCheckpoint: m1.metadata.checkpoint,
    });

    const resetDefault = await checkpointer.reset({ processorId }, {});
    assertDeepEqual(resetDefault, { lastCheckpoint: null });
    assertDeepEqual(await checkpointer.read({ processorId }, {}), {
      lastCheckpoint: null,
    });

    await checkpointer.reset(
      { processorId, toPosition: m1.metadata.checkpoint },
      {},
    );

    const resetBeginning = await checkpointer.reset(
      { processorId, toPosition: 'BEGINNING' },
      {},
    );
    assertDeepEqual(resetBeginning, { lastCheckpoint: null });
    assertDeepEqual(await checkpointer.read({ processorId }, {}), {
      lastCheckpoint: null,
    });
  });

  void it('returns MISMATCH when storing with a non-null previous checkpoint after reset to BEGINNING', async () => {
    const database = getInMemoryDatabase();
    const checkpointer = inMemoryCheckpointer<TestEvent, TestMetadata>({
      database,
    });
    const processorId = uuid();
    const m3 = recordedEvent(3);
    const m4 = recordedEvent(4);

    await checkpointer.store(
      {
        processorId,
        version: 1,
        message: m3,
        lastCheckpoint: null,
      },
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

    assertDeepEqual(staleStore, { success: false, reason: 'MISMATCH' });
    assertDeepEqual(await checkpointer.read({ processorId }, {}), {
      lastCheckpoint: null,
    });
  });

  void it('handles reset idempotently when no checkpoint exists yet', async () => {
    const database = getInMemoryDatabase();
    const checkpointer = inMemoryCheckpointer<TestEvent, TestMetadata>({
      database,
    });
    const unknownBeginning = uuid();
    const unknownExplicit = uuid();
    const pos1 = bigIntProcessorCheckpoint(1n);

    assertDeepEqual(
      await checkpointer.reset({ processorId: unknownBeginning }, {}),
      { lastCheckpoint: null },
    );
    assertDeepEqual(
      await checkpointer.read({ processorId: unknownBeginning }, {}),
      { lastCheckpoint: null },
    );

    assertDeepEqual(
      await checkpointer.reset(
        { processorId: unknownExplicit, toPosition: pos1 },
        {},
      ),
      { lastCheckpoint: pos1 },
    );
    assertDeepEqual(
      await checkpointer.read({ processorId: unknownExplicit }, {}),
      { lastCheckpoint: pos1 },
    );
  });

  void it('emits INTERNAL span emmett.processor.checkpoint.reset with zero messaging attributes', async () => {
    const database = getInMemoryDatabase();
    const checkpointer = inMemoryCheckpointer<TestEvent, TestMetadata>({
      database,
    });
    const processorId = uuid();
    const pos1 = bigIntProcessorCheckpoint(1n);
    const naming = {
      ...EmmettTelemetryNaming,
      externalNames: ['almanac.scope.main'],
    };

    await ObservabilitySpec.for({ naming })((config) =>
      ObservabilityScope({
        ...config,
        attributePrefix: 'emmett',
      }),
    )
      .when((observability) =>
        observability.startScope(EmmettSpans.processor.start, (scope) =>
          checkpointer.reset(
            { processorId, toPosition: pos1 },
            { observabilityScope: scope },
          ),
        ),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed(EmmettSpans.processor.checkpoint.reset.operation)
          .hasKind('internal')
          .hasAttributes({
            [EmmettAttributes.processor.id]: processorId,
            [EmmettAttributes.processor.checkpoint.last]: pos1,
          })
          .hasNoAttributeStartingWith('messaging.');
      });
  });

  void it('emits INTERNAL span emmett.processor.checkpoint.reset via global default observability when no caller scope is provided', async () => {
    const database = getInMemoryDatabase();
    const checkpointer = inMemoryCheckpointer<TestEvent, TestMetadata>({
      database,
    });
    const processorId = uuid();
    const pos1 = bigIntProcessorCheckpoint(1n);
    const naming = {
      ...EmmettTelemetryNaming,
      externalNames: ['almanac.scope.main'],
    };

    try {
      await ObservabilitySpec.for({ naming })((config) => {
        setupEmmettObservability(config);
        return checkpointer;
      })
        .when((cp) => cp.reset({ processorId, toPosition: pos1 }, {}))
        .then(({ spans }) => {
          spans
            .hasSingleSpanNamed(
              EmmettSpans.processor.checkpoint.reset.operation,
            )
            .hasKind('internal')
            .hasAttributes({
              [EmmettAttributes.processor.id]: processorId,
              [EmmettAttributes.processor.checkpoint.last]: pos1,
            })
            .hasNoAttributeStartingWith('messaging.');
        });
    } finally {
      setupEmmettObservability(undefined);
    }
  });

  void it('rolls back batch transaction, skips retries, and stops on live MISMATCH, then replays from reset position on restart', async () => {
    const database = getInMemoryDatabase();
    const baseCheckpointer = inMemoryCheckpointer<TestEvent, TestMetadata>({
      database,
    });
    const processorId = uuid();
    const m1 = recordedEvent(1);
    const m2 = recordedEvent(2);
    const m3 = recordedEvent(3);
    const m4 = recordedEvent(4);
    const m5 = recordedEvent(5);

    const storeResults: Array<
      Awaited<ReturnType<typeof baseCheckpointer.store>>
    > = [];
    const checkpointer: Checkpointer<TestEvent, TestMetadata> = {
      read: (options, context) => baseCheckpointer.read(options, context),
      store: async (options, context) => {
        const result = await baseCheckpointer.store(options, context);
        storeResults.push(result);
        return result;
      },
      reset: (options, context) => baseCheckpointer.reset(options, context),
    };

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

    const enteredMidBatch = asyncAwaiter<void>();
    const releaseMidBatch = asyncAwaiter<void>();
    let pausedOnce = false;
    let m4m5Attempts = 0;

    const processor = reactor<TestEvent, TestMetadata>({
      processorId,
      checkpoints: checkpointer,
      processingScope,
      retry: { retries: 3, minTimeout: 1 },
      eachMessage: async (message) => {
        stagedRows.push(message.data.counter);
        if (message.data.counter === 4) {
          m4m5Attempts++;
        }
        if (message.data.counter === 5 && !pausedOnce) {
          pausedOnce = true;
          enteredMidBatch.resolve();
          await releaseMidBatch.wait;
        }
      },
    });

    const initialStart = await processor.start({});
    assertEqual(initialStart, 'BEGINNING');

    await processor.handle([m1, m2, m3], {});
    assertDeepEqual(committedRows, [1, 2, 3]);
    assertDeepEqual(await checkpointer.read({ processorId }, {}), {
      lastCheckpoint: m3.metadata.checkpoint,
    });

    const inFlightBatch = processor.handle([m4, m5], {});
    await enteredMidBatch.wait;

    await checkpointer.reset(
      { processorId, toPosition: m1.metadata.checkpoint },
      {},
    );
    releaseMidBatch.resolve();

    const batchResult = await inFlightBatch;

    assertDeepEqual(batchResult, { type: 'STOP', reason: 'MISMATCH' });
    assertDeepEqual(storeResults[storeResults.length - 1], {
      success: false,
      reason: 'MISMATCH',
    });
    assertEqual(m4m5Attempts, 1);
    assertEqual(processor.isActive, false);
    assertDeepEqual(committedRows, [1, 2, 3]);
    assertDeepEqual(await checkpointer.read({ processorId }, {}), {
      lastCheckpoint: m1.metadata.checkpoint,
    });

    const restartedPosition = await processor.start({});
    assertDeepEqual(restartedPosition, {
      lastCheckpoint: m1.metadata.checkpoint,
    });

    await processor.handle([m1, m2, m3, m4, m5], {});
    assertDeepEqual(committedRows, [1, 2, 3, 2, 3, 4, 5]);
    assertDeepEqual(await checkpointer.read({ processorId }, {}), {
      lastCheckpoint: m5.metadata.checkpoint,
    });

    await processor.close({});
  });
});
