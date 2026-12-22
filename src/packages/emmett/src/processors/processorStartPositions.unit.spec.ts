import { describe, it } from 'vitest';
import { assertDeepEqual, assertRejects } from '../testing';
import type {
  AnyMessage,
  MessageHandlerContext,
  RecordedMessage,
} from '../typing';
import { bigIntProcessorCheckpoint } from './checkpoints';
import {
  ConsumerStartPositions,
  ProcessorStartPositions,
} from './processorStartPositions';
import type {
  CurrentMessageProcessorPosition,
  MessageProcessor,
} from './processors';

const messageAt = (checkpoint: bigint): RecordedMessage =>
  ({
    metadata: { checkpoint: bigIntProcessorCheckpoint(checkpoint) },
  }) as unknown as RecordedMessage;

void describe('processorStartPositions', () => {
  void describe('zip', () => {
    void it('folds to the earliest checkpoint across processors', () => {
      const startPositions = ProcessorStartPositions();
      const earliest = { lastCheckpoint: bigIntProcessorCheckpoint(2n) };

      startPositions.set('a', {
        lastCheckpoint: bigIntProcessorCheckpoint(5n),
      });
      startPositions.set('b', earliest);
      startPositions.set('c', {
        lastCheckpoint: bigIntProcessorCheckpoint(9n),
      });

      assertDeepEqual(earliest, startPositions.zip());
    });

    void it('folds to END only when every processor starts from END', () => {
      const startPositions = ProcessorStartPositions();

      startPositions.set('a', 'END');
      startPositions.set('b', 'END');

      assertDeepEqual('END', startPositions.zip());
    });

    void it('folds to BEGINNING when any processor starts from BEGINNING', () => {
      const startPositions = ProcessorStartPositions();

      startPositions.set('a', 'BEGINNING');
      startPositions.set('b', {
        lastCheckpoint: bigIntProcessorCheckpoint(9n),
      });

      assertDeepEqual('BEGINNING', startPositions.zip());
    });

    void it('folds to BEGINNING when there are no processors', () => {
      const startPositions = ProcessorStartPositions();

      assertDeepEqual('BEGINNING', startPositions.zip());
    });
  });

  void describe('resolveEndPositions', () => {
    const processor = (
      id: string,
      startFrom: CurrentMessageProcessorPosition,
    ) =>
      ({
        id,
        start: () => Promise.resolve(startFrom),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as MessageProcessor<AnyMessage, any, MessageHandlerContext>;

    void it('maps END to the resolved checkpoint so zip and afterStartPosition use it', async () => {
      const lastCheckpoint = bigIntProcessorCheckpoint(5n);
      const startPositions = await ConsumerStartPositions.resolve<
        AnyMessage,
        MessageHandlerContext
      >({
        handlerContext: {},
        processors: [processor('a', 'END')],
        readLastMessageCheckpoint: () => Promise.resolve(lastCheckpoint),
      });

      assertDeepEqual(
        {
          lastCheckpoint,
        },
        startPositions.earliestPosition,
      );
      assertDeepEqual(
        [messageAt(6n)],
        startPositions.afterStartPosition('a', [
          messageAt(4n),
          messageAt(5n),
          messageAt(6n),
        ]),
      );
    });

    void it('replaces END as BEGINNING when the resolver yields null', async () => {
      const startPositions = await ConsumerStartPositions.resolve<
        AnyMessage,
        MessageHandlerContext
      >({
        handlerContext: {},
        processors: [processor('a', 'END')],
        readLastMessageCheckpoint: () => Promise.resolve(null),
      });

      assertDeepEqual('BEGINNING', startPositions.earliestPosition);

      const messages = [messageAt(1n), messageAt(2n)];
      assertDeepEqual(
        messages,
        startPositions.afterStartPosition('a', messages),
      );
    });

    void it('does not call the resolver when no position is END', async () => {
      let calls = 0;
      const startPositions = await ConsumerStartPositions.resolve<
        AnyMessage,
        MessageHandlerContext
      >({
        handlerContext: {},
        processors: [
          processor('a', 'BEGINNING'),
          processor('b', {
            lastCheckpoint: bigIntProcessorCheckpoint(3n),
          }),
        ],
        readLastMessageCheckpoint: () => {
          calls++;
          return Promise.resolve(bigIntProcessorCheckpoint(9n));
        },
      });

      assertDeepEqual(0, calls);
      assertDeepEqual('BEGINNING', startPositions.earliestPosition);
    });

    void it('calls the resolver exactly once and maps every END entry', async () => {
      const lastCheckpoint = bigIntProcessorCheckpoint(7n);
      let calls = 0;

      const startPositions = await ConsumerStartPositions.resolve<
        AnyMessage,
        MessageHandlerContext
      >({
        handlerContext: {},
        processors: [processor('a', 'END'), processor('b', 'END')],
        readLastMessageCheckpoint: () => {
          calls++;
          return Promise.resolve(lastCheckpoint);
        },
      });

      assertDeepEqual(1, calls);
      assertDeepEqual(
        {
          lastCheckpoint,
        },
        startPositions.earliestPosition,
      );
    });

    void it('starts surviving processors and zips their positions when a sibling fails to start', async () => {
      const surviving = {
        lastCheckpoint: bigIntProcessorCheckpoint(4n),
      };
      const failing = {
        id: 'failing',
        start: () => Promise.reject(new Error('lock failed')),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as MessageProcessor<AnyMessage, any, MessageHandlerContext>;

      const startPositions = await ConsumerStartPositions.resolve<
        AnyMessage,
        MessageHandlerContext
      >({
        handlerContext: {},
        processors: [processor('ok', surviving), failing],
        readLastMessageCheckpoint: () => Promise.resolve(null),
      });

      assertDeepEqual(surviving, startPositions.earliestPosition);
      assertDeepEqual(
        [messageAt(5n)],
        startPositions.afterStartPosition('ok', [messageAt(4n), messageAt(5n)]),
      );
    });

    void it('rejects with the error when the only processor fails to start', async () => {
      const failure = new Error('start failed');
      const failing = {
        id: 'failing',
        start: () => Promise.reject(failure),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as MessageProcessor<AnyMessage, any, MessageHandlerContext>;

      await assertRejects(
        ConsumerStartPositions.resolve<AnyMessage, MessageHandlerContext>({
          handlerContext: {},
          processors: [failing],
          readLastMessageCheckpoint: () => Promise.resolve(null),
        }),
        failure,
      );
    });

    void it('rejects with an AggregateError when every processor fails to start', async () => {
      const first = new Error('first failed');
      const second = new Error('second failed');
      const makeFailing = (id: string, error: Error) =>
        ({
          id,
          start: () => Promise.reject(error),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        }) as MessageProcessor<AnyMessage, any, MessageHandlerContext>;

      await assertRejects(
        ConsumerStartPositions.resolve<AnyMessage, MessageHandlerContext>({
          handlerContext: {},
          processors: [makeFailing('a', first), makeFailing('b', second)],
          readLastMessageCheckpoint: () => Promise.resolve(null),
        }),
        (error: unknown) =>
          error instanceof AggregateError &&
          error.errors.length === 2 &&
          error.errors[0] === first &&
          error.errors[1] === second,
      );
    });
  });

  void describe('afterStartPosition', () => {
    void it('drops messages at or below the processor start checkpoint', () => {
      const startPositions = ProcessorStartPositions();
      startPositions.set('a', {
        lastCheckpoint: bigIntProcessorCheckpoint(5n),
      });

      const messages = [messageAt(4n), messageAt(5n), messageAt(6n)];

      assertDeepEqual(
        [messageAt(6n)],
        startPositions.afterStartPosition('a', messages),
      );
    });

    void it('keeps every message for a BEGINNING processor', () => {
      const startPositions = ProcessorStartPositions();
      startPositions.set('a', 'BEGINNING');

      const messages = [messageAt(1n), messageAt(2n)];

      assertDeepEqual(
        messages,
        startPositions.afterStartPosition('a', messages),
      );
    });

    void it('keeps every message for an END processor with no resolved checkpoint', () => {
      const startPositions = ProcessorStartPositions();
      startPositions.set('a', 'END');

      const messages = [messageAt(1n), messageAt(2n)];

      assertDeepEqual(
        messages,
        startPositions.afterStartPosition('a', messages),
      );
    });

    void it('keeps every message for an unset processor', () => {
      const startPositions = ProcessorStartPositions();

      const messages = [messageAt(1n), messageAt(2n)];

      assertDeepEqual(
        messages,
        startPositions.afterStartPosition('a', messages),
      );
    });
  });
});
