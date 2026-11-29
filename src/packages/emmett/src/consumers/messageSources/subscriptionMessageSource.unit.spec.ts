import { describe, it } from 'vitest';
import { ProcessorCheckpoint } from '../../processors';
import {
  assertDeepEqual,
  assertEqual,
  assertRejects,
  assertTrue,
} from '../../testing';
import type { AnyMessage, RecordedMessage } from '../../typing';
import type { MessageSourceMessage } from './messageSource';
import {
  boundedMessageQueue,
  subscriptionMessageSource,
  type SubscribeOptions,
} from './subscriptionMessageSource';

const messageAt = (checkpoint: string): RecordedMessage<AnyMessage, never> =>
  ({
    type: 'Tested',
    data: {},
    metadata: { checkpoint: ProcessorCheckpoint(checkpoint) },
  }) as unknown as RecordedMessage<AnyMessage, never>;

const drain = async (
  iterable: AsyncIterable<MessageSourceMessage<AnyMessage, never>>,
  take: number,
  controller: AbortController,
) => {
  const received = [];
  for await (const message of iterable) {
    received.push(message);
    if (received.length >= take) {
      controller.abort();
      break;
    }
  }
  return received;
};

void describe('boundedMessageQueue', () => {
  void it('delivers pushed items in order', async () => {
    const queue = boundedMessageQueue<number>({ capacity: 4 });
    const controller = new AbortController();

    void queue.push(1);
    void queue.push(2);
    queue.complete();

    const received = [];
    for await (const item of queue.iterate(controller.signal))
      received.push(item);

    assertDeepEqual(received, [1, 2]);
  });

  void it('applies backpressure once the capacity is reached', async () => {
    const queue = boundedMessageQueue<number>({ capacity: 1 });
    const controller = new AbortController();

    let secondPushResolved = false;

    void queue.push(1);
    void queue.push(2).then(() => {
      secondPushResolved = true;
    });

    assertEqual(secondPushResolved, false);

    const iterator = queue.iterate(controller.signal)[Symbol.asyncIterator]();
    await iterator.next();
    await Promise.resolve();
    await Promise.resolve();

    assertTrue(secondPushResolved);

    controller.abort();
  });

  void it('surfaces a failure to the iterating side', async () => {
    const queue = boundedMessageQueue<number>({ capacity: 4 });
    const controller = new AbortController();

    queue.fail(new Error('subscription died'));

    await assertRejects(
      (async () => {
        for await (const _ of queue.iterate(controller.signal));
      })(),
    );
  });

  void it('does not block the writer once the reader stopped on abort', async () => {
    const queue = boundedMessageQueue<number>({ capacity: 1 });
    const controller = new AbortController();

    const iterator = queue.iterate(controller.signal)[Symbol.asyncIterator]();
    const reading = iterator.next();
    controller.abort();
    await reading;

    const pushes = Promise.all([queue.push(1), queue.push(2)]).then(
      () => 'settled',
    );
    const timeout = new Promise<string>((resolve) =>
      setTimeout(() => resolve('blocked'), 50),
    );

    assertEqual('settled', await Promise.race([pushes, timeout]));
  });

  void it('ends a new read at once when an earlier read was aborted', async () => {
    const queue = boundedMessageQueue<number>({ capacity: 4 });
    const firstController = new AbortController();

    const firstIterator = queue
      .iterate(firstController.signal)
      [Symbol.asyncIterator]();
    const firstReading = firstIterator.next();
    firstController.abort();
    await firstReading;

    const secondController = new AbortController();
    const secondReading = (async () => {
      const received = [];
      for await (const item of queue.iterate(secondController.signal))
        received.push(item);
      return received;
    })();
    await queue.push(1);

    const timeout = new Promise<string>((resolve) =>
      setTimeout(() => resolve('blocked'), 50),
    );

    assertDeepEqual(await Promise.race([secondReading, timeout]), []);
  });
});

void describe('subscriptionMessageSource', () => {
  void it('reads from the requested position', async () => {
    const attempts: SubscribeOptions[] = [];
    const source = subscriptionMessageSource<AnyMessage, never>({
      subscribe: (options) => {
        attempts.push(options);
        return (async function* () {
          await Promise.resolve();
          yield messageAt('2');
        })();
      },
      readLastMessageCheckpoint: () => Promise.resolve(null),
    });
    const from = { lastCheckpoint: ProcessorCheckpoint('1') };

    const controller = new AbortController();
    await drain(
      source.read({ from, signal: controller.signal }),
      1,
      controller,
    );

    assertDeepEqual(attempts[0]!.from, from);
  });

  void it('fails the read with the error of the subscription', async () => {
    const failure = new Error('connection reset');
    const source = subscriptionMessageSource<AnyMessage, never>({
      subscribe: () =>
        (async function* () {
          yield messageAt('1');
          await Promise.resolve();
          throw failure;
        })(),
      readLastMessageCheckpoint: () => Promise.resolve(null),
    });

    const controller = new AbortController();

    await assertRejects(
      (async () => {
        for await (const _ of source.read({
          from: 'BEGINNING',
          signal: controller.signal,
        }));
      })(),
      failure,
    );
  });

  void it('ends when the subscription completes on its own', async () => {
    const source = subscriptionMessageSource<AnyMessage, never>({
      subscribe: () =>
        (async function* () {
          await Promise.resolve();
          yield messageAt('1');
        })(),
      readLastMessageCheckpoint: () => Promise.resolve(null),
    });

    const controller = new AbortController();
    const received = [];

    for await (const message of source.read({
      from: 'BEGINNING',
      signal: controller.signal,
    }))
      received.push(message);

    assertEqual(received.length, 1);
  });
});
