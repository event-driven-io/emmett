import { describe, it } from 'vitest';
import { EmmettError } from '../errors';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertRejects,
} from '../testing';
import type {
  AnyMessage,
  MessageHandlerContext,
  RecordedMessage,
} from '../typing';
import { Clock, Scheduler } from '../utils';
import { bigIntProcessorCheckpoint } from './checkpoints';
import {
  ConsumerStartPositions,
  ProcessorStartPositions,
} from './processorStartPositions';
import {
  reactor,
  type CurrentMessageProcessorPosition,
  type MessageProcessor,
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
        stop: () => Promise.resolve(),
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

  void describe('sibling start coordination', () => {
    void it('aborts a sibling lock wait immediately when another processor fails to start', async () => {
      const clock = Clock.fixed(0);
      const scheduler = Scheduler.fixed(clock);
      let p0AcquireCalls = 0;
      let p0ReleaseCalls = 0;
      await using p0 = reactor({
        processorId: 'p0',
        clock,
        scheduler,
        eachMessage: () => Promise.resolve(),
        lock: {
          lock: {
            timeoutInMs: 30_000,
            renewIntervalInMs: 10_000,
            tryAcquire: () => {
              p0AcquireCalls++;
              return Promise.resolve(false);
            },
            release: () => {
              p0ReleaseCalls++;
              return Promise.resolve();
            },
          },
        },
      });
      await using p1 = reactor({
        processorId: 'p1',
        clock,
        scheduler,
        eachMessage: () => Promise.resolve(),
        lock: {
          lock: {
            timeoutInMs: 30_000,
            renewIntervalInMs: 10_000,
            tryAcquire: () => Promise.reject(new Error('non-transient boom')),
            release: () => Promise.resolve(),
          },
        },
      });

      await assertRejects(
        ConsumerStartPositions.resolve({
          processors: [p0, p1],
          handlerContext: {},
          readLastMessageCheckpoint: () => Promise.resolve(null),
        }),
        (error: unknown) =>
          error instanceof EmmettError &&
          error.message === 'non-transient boom',
      );

      assertEqual(0, scheduler.countPending());
      assertEqual(1, p0AcquireCalls);
      assertEqual(0, p0ReleaseCalls);
      assertFalse(p0.isActive);
      assertFalse(p1.isActive);
    });

    void it('stops already-started sibling processors and releases their locks when another processor fails to start', async () => {
      let p0LockHeld = false;
      let p0ReleaseCalls = 0;
      await using p0 = reactor({
        processorId: 'p0',
        eachMessage: () => Promise.resolve(),
        lock: {
          lock: {
            tryAcquire: () => {
              p0LockHeld = true;
              return Promise.resolve(true);
            },
            release: () => {
              p0ReleaseCalls++;
              p0LockHeld = false;
              return Promise.resolve();
            },
          },
        },
      });
      await using p1 = reactor({
        processorId: 'p1',
        eachMessage: () => Promise.resolve(),
        lock: {
          acquisitionPolicy: { type: 'fail' },
          lock: {
            tryAcquire: () => Promise.resolve(false),
            release: () => Promise.resolve(),
          },
        },
      });

      await assertRejects(
        ConsumerStartPositions.resolve({
          processors: [p0, p1],
          handlerContext: {},
          readLastMessageCheckpoint: () => Promise.resolve(null),
        }),
        (error: unknown) =>
          error instanceof EmmettError && error.message.includes('p1'),
      );

      assertFalse(p0LockHeld);
      assertEqual(1, p0ReleaseCalls);
      assertFalse(p0.isActive);
    });

    void it('stops already-started processors without forwarding an aborted signal when caller signal aborts', async () => {
      const clock = Clock.fixed(0);
      const scheduler = Scheduler.fixed(clock);
      let p0LockHeld = false;
      let observedReleaseSignal: AbortSignal | undefined;
      let readCalls = 0;
      await using p0 = reactor({
        processorId: 'p0',
        clock,
        scheduler,
        startFrom: 'END',
        eachMessage: () => Promise.resolve(),
        lock: {
          lock: {
            tryAcquire: () => {
              p0LockHeld = true;
              return Promise.resolve(true);
            },
            release: (context) => {
              observedReleaseSignal = context.signal;
              p0LockHeld = false;
              return Promise.resolve();
            },
          },
        },
      });
      await using p1 = reactor({
        processorId: 'p1',
        clock,
        scheduler,
        eachMessage: () => Promise.resolve(),
        lock: {
          lock: {
            timeoutInMs: 30_000,
            renewIntervalInMs: 10_000,
            tryAcquire: () => Promise.resolve(false),
            release: () => Promise.resolve(),
          },
        },
      });

      const controller = new AbortController();
      const resolving = ConsumerStartPositions.resolve({
        processors: [p0, p1],
        handlerContext: { signal: controller.signal },
        readLastMessageCheckpoint: () => {
          readCalls++;
          return Promise.resolve(null);
        },
      });
      await scheduler.whenPending();
      controller.abort();
      await resolving;

      assertEqual(0, scheduler.countPending());
      assertFalse(p0LockHeld);
      assertEqual(undefined, observedReleaseSignal);
      assertFalse(p0.isActive);
      assertFalse(p1.isActive);
      assertEqual(0, readCalls);
    });

    void it('combines sibling stop release errors with the processor start error', async () => {
      const releaseError = new Error('release failed during rollback');
      await using p0 = reactor({
        processorId: 'p0',
        eachMessage: () => Promise.resolve(),
        lock: {
          lock: {
            tryAcquire: () => Promise.resolve(true),
            release: () => Promise.reject(releaseError),
          },
        },
      });
      await using p1 = reactor({
        processorId: 'p1',
        eachMessage: () => Promise.resolve(),
        lock: {
          acquisitionPolicy: { type: 'fail' },
          lock: {
            tryAcquire: () => Promise.resolve(false),
            release: () => Promise.resolve(),
          },
        },
      });

      await assertRejects(
        ConsumerStartPositions.resolve({
          processors: [p0, p1],
          handlerContext: {},
          readLastMessageCheckpoint: () => Promise.resolve(null),
        }),
        (error: unknown) =>
          error instanceof AggregateError &&
          error.errors.length === 2 &&
          error.errors[0] instanceof EmmettError &&
          error.errors[0].message.includes('p1') &&
          error.errors[1] === releaseError,
      );
    });

    void it('stops started processors when readLastMessageCheckpoint throws', async () => {
      const readError = new Error('checkpoint read failed');
      let p0LockHeld = false;
      let p0ReleaseCalls = 0;
      await using p0 = reactor({
        processorId: 'p0',
        startFrom: 'END',
        eachMessage: () => Promise.resolve(),
        lock: {
          lock: {
            tryAcquire: () => {
              p0LockHeld = true;
              return Promise.resolve(true);
            },
            release: () => {
              p0ReleaseCalls++;
              p0LockHeld = false;
              return Promise.resolve();
            },
          },
        },
      });

      await assertRejects(
        ConsumerStartPositions.resolve({
          processors: [p0],
          handlerContext: {},
          readLastMessageCheckpoint: () => Promise.reject(readError),
        }),
        (error: unknown) => error === readError,
      );

      assertFalse(p0LockHeld);
      assertEqual(1, p0ReleaseCalls);
      assertFalse(p0.isActive);
    });
  });
});
