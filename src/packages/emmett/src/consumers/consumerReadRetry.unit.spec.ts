import { describe, it, vi } from 'vitest';
import { MessageSourceCaughtUp } from '../eventStore/events';
import { TransientError, ValidationError } from '../errors';
import {
  ProcessorCheckpoint,
  type CurrentMessageProcessorPosition,
} from '../processors';
import { assertDeepEqual, assertEqual, assertRejects } from '../testing';
import type { RecordedMessage } from '../typing';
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
): { source: MessageSource; froms: CurrentMessageProcessorPosition[] } => {
  const froms: CurrentMessageProcessorPosition[] = [];

  return {
    froms,
    source: {
      read: async function* ({ from }) {
        const read = reads[froms.length] ?? reads[reads.length - 1]!;
        froms.push(from);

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

    assertDeepEqual(froms, [
      'BEGINNING',
      { lastCheckpoint: ProcessorCheckpoint('1') },
    ]);
    assertDeepEqual(received, [messageAt('1'), messageAt('2')]);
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

    assertDeepEqual(froms[1], { lastCheckpoint: ProcessorCheckpoint('1') });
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

    assertEqual(froms.length, 1);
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

    assertEqual(froms.length, 3);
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

    assertEqual(froms.length, 4);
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

    assertDeepEqual(retries, [
      [failure, 1],
      [failure, 2],
    ]);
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

    assertDeepEqual(ended, [
      { from: 'BEGINNING', end: 'failed', messages: 1, error: failure },
      {
        from: { lastCheckpoint: ProcessorCheckpoint('1') },
        end: 'completed',
        messages: 1,
        error: undefined,
      },
    ]);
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

    assertDeepEqual(events, [
      { started: 'BEGINNING' },
      { delivered: messageAt('1').type },
      { ended: 'failed' },
      { started: { lastCheckpoint: ProcessorCheckpoint('1') } },
      { delivered: MessageSourceCaughtUp(ProcessorCheckpoint('1')).type },
      { ended: 'completed' },
    ]);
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

    assertDeepEqual(ended, ['stopped']);
  });

  void it('waits the configured time before each next read', async () => {
    vi.useFakeTimers();
    try {
      const failure = new TransientError('Lost');
      const { source, froms } = sourceReading([
        { messages: [], error: failure },
      ]);

      const reading = assertRejects(
        readAll(
          readWithRetry(source, {
            from: 'BEGINNING',
            signal: new AbortController().signal,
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

      await vi.advanceTimersByTimeAsync(9);
      assertEqual(froms.length, 1);

      await vi.advanceTimersByTimeAsync(1);
      assertEqual(froms.length, 2);

      await vi.advanceTimersByTimeAsync(19);
      assertEqual(froms.length, 2);

      await vi.advanceTimersByTimeAsync(1);
      assertEqual(froms.length, 3);

      await reading;
    } finally {
      vi.useRealTimers();
    }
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

    assertDeepEqual(received, []);
    assertEqual(froms.length, 1);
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

    assertEqual(froms.length, 3);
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

    assertEqual(result, 'done');
    assertEqual(calls(), 3);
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

    assertEqual(calls(), 1);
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

    assertEqual(calls(), 2);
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

    assertEqual(calls(), 3);
  });
});

void describe('consumer read retry defaults', () => {
  void it('retries only errors with status 503', () => {
    assertEqual(
      DefaultConsumerReadRetryOptions.shouldRetryError?.(new TransientError()),
      true,
    );
    assertEqual(
      DefaultConsumerReadRetryOptions.shouldRetryError?.(new ValidationError()),
      false,
    );
  });

  void it('waits 100 ms to 200 ms before the first retry', () => {
    assertEqual(
      consumerReadRetryDelay(DefaultConsumerReadRetryOptions, 1, () => 0),
      100,
    );
    assertEqual(
      consumerReadRetryDelay(DefaultConsumerReadRetryOptions, 1, () => 1),
      200,
    );
  });

  void it('waits half as long again after each further retry', () => {
    assertEqual(
      consumerReadRetryDelay(DefaultConsumerReadRetryOptions, 3, () => 0),
      225,
    );
  });

  void it('never waits longer than 10 s', () => {
    assertEqual(
      consumerReadRetryDelay(DefaultConsumerReadRetryOptions, 50, () => 1),
      10_000,
    );
  });

  void it('reads the options as async-retry does', () => {
    assertEqual(
      consumerReadRetryDelay(
        { minTimeout: 10, factor: 2, maxTimeout: 50, randomize: false },
        3,
      ),
      40,
    );
    assertEqual(consumerReadRetryDelay({ randomize: false }, 1), 1_000);
  });
});
