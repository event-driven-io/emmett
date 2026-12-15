import { describe, it } from 'vitest';
import { MessageSourceCaughtUp } from '../eventStore/events';
import { TransientError, ValidationError } from '../errors';
import {
  ProcessorCheckpoint,
  type CurrentMessageProcessorPosition,
} from '../processors';
import { assertDeepEqual, assertEqual, assertRejects } from '../testing';
import type { RecordedMessage } from '../typing';
import { Clock, systemClock } from '../utils/clock';
import { Scheduler } from '../utils/scheduler';
import {
  consumerReadRetryDelay,
  DefaultConsumerReadRetryOptions,
  readWithRetry,
  withRetry,
} from './consumerReadRetry';
import type {
  MessageSource,
  MessageSourceMessage,
} from './messageSources/messageSource';

const messageAt = (checkpoint: string): RecordedMessage =>
  ({
    type: 'Tested',
    data: {},
    metadata: { checkpoint: ProcessorCheckpoint(checkpoint) },
  }) as unknown as RecordedMessage;

type Read = { messages: MessageSourceMessage[]; error?: Error };

const sourceReading = (
  reads: Read[],
  clock: Clock = systemClock,
): {
  source: MessageSource;
  froms: CurrentMessageProcessorPosition[];
  readAt: number[];
} => {
  const froms: CurrentMessageProcessorPosition[] = [];
  const readAt: number[] = [];

  return {
    froms,
    readAt,
    source: {
      read: async function* ({ from }) {
        const read = reads[froms.length] ?? reads[reads.length - 1]!;
        froms.push(from);
        readAt.push(clock.now());

        await Promise.resolve();
        yield* read.messages;

        if (read.error) throw read.error;
      },
      readLastMessageCheckpoint: () => Promise.resolve(null),
      close: () => Promise.resolve(),
    },
  };
};

const readAll = async (
  iterable: AsyncIterable<MessageSourceMessage>,
): Promise<MessageSourceMessage[]> => {
  const received: MessageSourceMessage[] = [];
  for await (const message of iterable) received.push(message);
  return received;
};

const fastRetries = { ...DefaultConsumerReadRetryOptions, minTimeout: 0 };

void describe('readWithRetry', () => {
  void it('reads again from the last message it got after a read failed with a transient error', async () => {
    const { source, froms } = sourceReading([
      { messages: [messageAt('1')], error: new TransientError('Lost') },
      { messages: [messageAt('2')] },
    ]);

    const received = await readAll(
      readWithRetry(source, {
        from: 'BEGINNING',
        signal: new AbortController().signal,
        retryOptions: fastRetries,
      }),
    );

    assertDeepEqual(
      ['BEGINNING', { lastCheckpoint: ProcessorCheckpoint('1') }],
      froms,
    );
    assertDeepEqual([messageAt('1'), messageAt('2')], received);
  });

  void it('does not move the position on a caught up message', async () => {
    const { source, froms } = sourceReading([
      {
        messages: [
          messageAt('1'),
          MessageSourceCaughtUp(ProcessorCheckpoint('5')),
        ],
        error: new TransientError('Lost'),
      },
      { messages: [] },
    ]);

    await readAll(
      readWithRetry(source, {
        from: 'BEGINNING',
        signal: new AbortController().signal,
        retryOptions: fastRetries,
      }),
    );

    assertDeepEqual({ lastCheckpoint: ProcessorCheckpoint('1') }, froms[1]);
  });

  void it('fails with the error of a read that failed with an error that cannot clear', async () => {
    const failure = new ValidationError('Invalid query');
    const { source, froms } = sourceReading([{ messages: [], error: failure }]);

    await assertRejects(
      readAll(
        readWithRetry(source, {
          from: 'BEGINNING',
          signal: new AbortController().signal,
          retryOptions: fastRetries,
        }),
      ),
      failure,
    );

    assertEqual(1, froms.length);
  });

  void it('fails with the error of the last read once the configured retries run out', async () => {
    const failure = new TransientError('Lost');
    const { source, froms } = sourceReading([{ messages: [], error: failure }]);

    await assertRejects(
      readAll(
        readWithRetry(source, {
          from: 'BEGINNING',
          signal: new AbortController().signal,
          retryOptions: { ...fastRetries, forever: false, retries: 2 },
        }),
      ),
      failure,
    );

    assertEqual(3, froms.length);
  });

  void it('counts the retries again from zero once a read delivers a message', async () => {
    const failure = new TransientError('Lost');
    const { source, froms } = sourceReading([
      { messages: [], error: failure },
      { messages: [messageAt('1')], error: failure },
      { messages: [messageAt('2')], error: failure },
      { messages: [], error: failure },
    ]);

    await assertRejects(
      readAll(
        readWithRetry(source, {
          from: 'BEGINNING',
          signal: new AbortController().signal,
          retryOptions: { ...fastRetries, forever: false, retries: 1 },
        }),
      ),
      failure,
    );

    assertEqual(4, froms.length);
  });

  void it('tells about each retry with its attempt number', async () => {
    const failure = new TransientError('Lost');
    const retries: [unknown, number][] = [];
    const { source } = sourceReading([
      { messages: [], error: failure },
      { messages: [], error: failure },
      { messages: [] },
    ]);

    await readAll(
      readWithRetry(source, {
        from: 'BEGINNING',
        signal: new AbortController().signal,
        retryOptions: fastRetries,
        onRetry: (error, attempt) => retries.push([error, attempt]),
      }),
    );

    assertDeepEqual(
      [
        [failure, 1],
        [failure, 2],
      ],
      retries,
    );
  });

  void it('tells where each read started, how it ended and what it delivered', async () => {
    const failure = new TransientError('Lost');
    const ended: unknown[] = [];
    const { source } = sourceReading([
      { messages: [messageAt('1')], error: failure },
      {
        messages: [
          messageAt('2'),
          MessageSourceCaughtUp(ProcessorCheckpoint('2')),
        ],
      },
    ]);

    await readAll(
      readWithRetry(source, {
        from: 'BEGINNING',
        signal: new AbortController().signal,
        retryOptions: fastRetries,
        onReadEnded: (read) => ended.push(read),
      }),
    );

    assertDeepEqual(
      [
        { from: 'BEGINNING', end: 'failed', messages: 1, error: failure },
        {
          from: { lastCheckpoint: ProcessorCheckpoint('1') },
          end: 'completed',
          messages: 1,
          error: undefined,
        },
      ],
      ended,
    );
  });

  void it('tells where each read starts before it delivers its first message', async () => {
    const events: unknown[] = [];
    const failure = new TransientError('Lost');
    const { source } = sourceReading([
      { messages: [messageAt('1')], error: failure },
      { messages: [MessageSourceCaughtUp(ProcessorCheckpoint('1'))] },
    ]);

    for await (const message of readWithRetry(source, {
      from: 'BEGINNING',
      signal: new AbortController().signal,
      retryOptions: fastRetries,
      onReadStarted: ({ from }) => events.push({ started: from }),
      onReadEnded: ({ end }) => events.push({ ended: end }),
    }))
      events.push({ delivered: (message as { type: string }).type });

    assertDeepEqual(
      [
        { started: 'BEGINNING' },
        { delivered: messageAt('1').type },
        { ended: 'failed' },
        { started: { lastCheckpoint: ProcessorCheckpoint('1') } },
        { delivered: MessageSourceCaughtUp(ProcessorCheckpoint('1')).type },
        { ended: 'completed' },
      ],
      events,
    );
  });

  void it('tells that a read was stopped when aborted', async () => {
    const controller = new AbortController();
    const ended: unknown[] = [];
    const { source } = sourceReading([
      { messages: [messageAt('1')], error: new TransientError('Lost') },
    ]);

    for await (const _ of readWithRetry(source, {
      from: 'BEGINNING',
      signal: controller.signal,
      retryOptions: fastRetries,
      onReadEnded: ({ end }) => ended.push(end),
    }))
      controller.abort();

    assertDeepEqual(['stopped'], ended);
  });

  void it('waits the configured time before each next read', async () => {
    const clock = Clock.fixed(0);
    const scheduler = Scheduler.fixed(clock);
    const failure = new TransientError('Lost');
    const { source, readAt } = sourceReading(
      [{ messages: [], error: failure }],
      clock,
    );

    const reading = assertRejects(
      readAll(
        readWithRetry(source, {
          from: 'BEGINNING',
          signal: new AbortController().signal,
          scheduler,
          retryOptions: {
            retries: 2,
            minTimeout: 10,
            factor: 2,
            randomize: false,
          },
        }),
      ),
      failure,
    );
    await scheduler.advanceBy(1_000);
    await reading;

    assertDeepEqual([0, 10, 30], readAt);
  });

  void it('stops waiting for the next read when aborted', async () => {
    const controller = new AbortController();
    const { source, froms } = sourceReading([
      { messages: [], error: new TransientError('Lost') },
    ]);

    const received = await readAll(
      readWithRetry(source, {
        from: 'BEGINNING',
        signal: controller.signal,
        retryOptions: {
          ...DefaultConsumerReadRetryOptions,
          minTimeout: 60_000,
        },
        onRetry: () => controller.abort(),
      }),
    );

    assertDeepEqual([], received);
    assertEqual(1, froms.length);
  });

  void it('stops retrying once maxRetryTime has passed on the injected clock', async () => {
    const failure = new TransientError('Lost');
    let now = 1_000;
    const { source, froms } = sourceReading([{ messages: [], error: failure }]);

    await assertRejects(
      readAll(
        readWithRetry(source, {
          from: 'BEGINNING',
          signal: new AbortController().signal,
          clock: { now: () => now },
          retryOptions: {
            ...fastRetries,
            maxRetryTime: 500,
          },
          onRetry: () => {
            now += 300;
          },
        }),
      ),
      failure,
    );

    assertEqual(3, froms.length);
  });
});

void describe('withRetry', () => {
  const failingFirst = (failures: Error[]) => {
    let calls = 0;
    return {
      calls: () => calls,
      operation: () => {
        const failure = failures[calls++];
        return failure ? Promise.reject(failure) : Promise.resolve('done');
      },
    };
  };

  void it('runs the operation again after it failed with a transient error', async () => {
    const { operation, calls } = failingFirst([
      new TransientError('Lost'),
      new TransientError('Lost'),
    ]);

    const result = await withRetry(operation, {
      signal: new AbortController().signal,
      retryOptions: fastRetries,
    });

    assertEqual('done', result);
    assertEqual(3, calls());
  });

  void it('fails at once with an error that cannot clear', async () => {
    const failure = new ValidationError('Invalid');
    const { operation, calls } = failingFirst([failure]);

    await assertRejects(
      withRetry(operation, {
        signal: new AbortController().signal,
        retryOptions: fastRetries,
      }),
      failure,
    );

    assertEqual(1, calls());
  });

  void it('fails with the error of the last attempt when aborted', async () => {
    const controller = new AbortController();
    const failure = new TransientError('Lost');
    const { operation, calls } = failingFirst([failure, failure, failure]);

    await assertRejects(
      withRetry(operation, {
        signal: controller.signal,
        retryOptions: {
          ...DefaultConsumerReadRetryOptions,
          minTimeout: 60_000,
        },
        onRetry: () => controller.abort(),
      }),
      failure,
    );

    assertEqual(2, calls());
  });

  void it('stops retrying once maxRetryTime has passed on the injected clock', async () => {
    const failure = new TransientError('Lost');
    let now = 1_000;
    const { operation, calls } = failingFirst([
      failure,
      failure,
      failure,
      failure,
    ]);

    await assertRejects(
      withRetry(operation, {
        signal: new AbortController().signal,
        clock: { now: () => now },
        retryOptions: {
          ...fastRetries,
          maxRetryTime: 500,
        },
        onRetry: () => {
          now += 300;
        },
      }),
      failure,
    );

    assertEqual(3, calls());
  });
});

void describe('consumer read retry defaults', () => {
  void it('retries only errors with status 503', () => {
    assertEqual(
      true,
      DefaultConsumerReadRetryOptions.shouldRetryError?.(new TransientError()),
    );
    assertEqual(
      false,
      DefaultConsumerReadRetryOptions.shouldRetryError?.(new ValidationError()),
    );
  });

  void it('waits 100 ms to 200 ms before the first retry', () => {
    assertEqual(
      100,
      consumerReadRetryDelay(DefaultConsumerReadRetryOptions, 1, () => 0),
    );
    assertEqual(
      200,
      consumerReadRetryDelay(DefaultConsumerReadRetryOptions, 1, () => 1),
    );
  });

  void it('waits half as long again after each further retry', () => {
    assertEqual(
      225,
      consumerReadRetryDelay(DefaultConsumerReadRetryOptions, 3, () => 0),
    );
  });

  void it('never waits longer than 10 s', () => {
    assertEqual(
      10_000,
      consumerReadRetryDelay(DefaultConsumerReadRetryOptions, 50, () => 1),
    );
  });

  void it('reads the options as async-retry does', () => {
    assertEqual(
      40,
      consumerReadRetryDelay(
        { minTimeout: 10, factor: 2, maxTimeout: 50, randomize: false },
        3,
      ),
    );
    assertEqual(1_000, consumerReadRetryDelay({ randomize: false }, 1));
  });
});
