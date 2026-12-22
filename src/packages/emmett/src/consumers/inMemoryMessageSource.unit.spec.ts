import { describe, it, onTestFinished } from 'vitest';
import {
  MessageSourceCaughtUp,
  MessageSourceControlMessage,
} from '../eventStore/events';
import { ProcessorCheckpoint } from '../processors';
import { assertDeepEqual, assertEqual } from '../testing';
import { asyncIterable } from '../utils';
import type { RecordedMessage } from '../typing';
import { inMemoryMessageSource } from './inMemoryMessageSource';
import {
  boundedMessageQueue,
  type MessageSourceMessage,
} from './messageSources';

const messageAt = (checkpoint: string): RecordedMessage =>
  ({
    type: 'Tested',
    data: {},
    metadata: { checkpoint: ProcessorCheckpoint(checkpoint) },
  }) as unknown as RecordedMessage;

const readMessages = async (
  source: ReturnType<typeof inMemoryMessageSource>,
  from: Parameters<typeof source.read>[0]['from'],
  take: number,
): Promise<RecordedMessage[]> => {
  const controller = new AbortController();
  const read: RecordedMessage[] = [];

  for await (const message of source.read({
    from,
    signal: controller.signal,
  })) {
    if (MessageSourceControlMessage.is(message)) continue;

    read.push(message);

    if (read.length >= take) controller.abort();
  }

  return read;
};

const startReading = (
  source: ReturnType<typeof inMemoryMessageSource>,
  from: Parameters<typeof source.read>[0]['from'],
) => {
  const controller = new AbortController();
  const iterator = source
    .read({ from, signal: controller.signal })
    [Symbol.asyncIterator]();

  const next = () => iterator.next();

  const take = async (count: number): Promise<MessageSourceMessage[]> => {
    const read: MessageSourceMessage[] = [];

    while (read.length < count) {
      const result = await next();
      if (result.done) break;
      read.push(result.value);
    }

    return read;
  };

  return {
    take,
    next,
    abort: () => controller.abort(),
  };
};

void describe('inMemoryMessageSource', () => {
  void it('reads everything appended so far from the beginning', async () => {
    const source = inMemoryMessageSource({
      messages: [messageAt('1'), messageAt('2')],
    });

    const read = await readMessages(source, 'BEGINNING', 2);

    assertEqual(2, read.length);
  });

  void it('reports the last appended checkpoint', async () => {
    const source = inMemoryMessageSource({
      messages: [messageAt('1'), messageAt('7')],
    });

    assertEqual(
      ProcessorCheckpoint('7'),
      await source.readLastMessageCheckpoint(),
    );
  });

  void it('reports no checkpoint while empty', async () => {
    const source = inMemoryMessageSource();

    assertEqual(null, await source.readLastMessageCheckpoint());
  });

  void it('skips everything at or before the requested checkpoint', async () => {
    const source = inMemoryMessageSource({
      messages: [messageAt('1'), messageAt('2'), messageAt('3')],
    });

    const read = await readMessages(
      source,
      { lastCheckpoint: ProcessorCheckpoint('1') },
      2,
    );

    assertDeepEqual(
      [ProcessorCheckpoint('2'), ProcessorCheckpoint('3')],
      read.map((m) => m.metadata.checkpoint),
    );
  });

  void it('reads everything appended so far from the beginning, then reports caught up', async () => {
    const source = inMemoryMessageSource({
      messages: [messageAt('1'), messageAt('2')],
    });
    const reader = startReading(source, 'BEGINNING');

    assertDeepEqual(
      [
        messageAt('1'),
        messageAt('2'),
        MessageSourceCaughtUp(ProcessorCheckpoint('2')),
      ],
      await reader.take(3),
    );

    reader.abort();
  });

  void it('reports only caught up for an empty source read from the beginning', async () => {
    const source = inMemoryMessageSource();
    const reader = startReading(source, 'BEGINNING');

    assertDeepEqual(
      [MessageSourceCaughtUp(ProcessorCheckpoint('0'))],
      await reader.take(1),
    );

    reader.abort();
  });

  void it('reads from the end only the caught up at the last message', async () => {
    const source = inMemoryMessageSource({
      messages: [messageAt('1'), messageAt('2')],
    });
    const reader = startReading(source, 'END');

    assertDeepEqual(
      [MessageSourceCaughtUp(ProcessorCheckpoint('2'))],
      await reader.take(1),
    );

    reader.abort();
  });

  void it('gives two readers every message independently', async () => {
    const source = inMemoryMessageSource({
      messages: [messageAt('1')],
    });
    const first = startReading(source, 'BEGINNING');
    const second = startReading(source, 'BEGINNING');

    const appended = [
      messageAt('1'),
      MessageSourceCaughtUp(ProcessorCheckpoint('1')),
    ];
    assertDeepEqual(appended, await first.take(2));
    assertDeepEqual(appended, await second.take(2));

    first.abort();
    second.abort();
  });

  void it('counts the messages between two global positions, and every message up to the last one without a position', () => {
    const source = inMemoryMessageSource({
      messages: ['1', '2', '3', '4', '5', '6'].map(messageAt),
    });

    assertEqual(
      4,
      source.countMessagesBetween?.(
        ProcessorCheckpoint('2'),
        ProcessorCheckpoint('6'),
      ),
    );
    assertEqual(
      6,
      source.countMessagesBetween?.(null, ProcessorCheckpoint('6')),
    );
  });

  void it('rejects the pulling frequency option', () => {
    inMemoryMessageSource({
      // @ts-expect-error the source is pushed to, it does not poll
      pullingFrequencyInMs: 10,
    });
  });

  void describe('from batches', () => {
    void it('ends each batch with its own caught up', async () => {
      const source = inMemoryMessageSource({
        messages: asyncIterable([
          [messageAt('1'), messageAt('2')],
          [messageAt('3')],
        ])(),
        readLastMessageCheckpoint: () => ProcessorCheckpoint('3'),
      });
      const reader = startReading(source, 'BEGINNING');

      assertDeepEqual(
        [
          messageAt('1'),
          messageAt('2'),
          MessageSourceCaughtUp(ProcessorCheckpoint('2')),
          messageAt('3'),
          MessageSourceCaughtUp(ProcessorCheckpoint('3')),
        ],
        await reader.take(5),
      );

      reader.abort();
    });

    void it('skips messages at or before the requested checkpoint', async () => {
      const source = inMemoryMessageSource({
        messages: asyncIterable([
          [messageAt('1'), messageAt('2')],
          [messageAt('3')],
        ])(),
        readLastMessageCheckpoint: () => ProcessorCheckpoint('3'),
      });
      const reader = startReading(source, {
        lastCheckpoint: ProcessorCheckpoint('1'),
      });

      assertDeepEqual(
        [
          messageAt('2'),
          MessageSourceCaughtUp(ProcessorCheckpoint('2')),
          messageAt('3'),
          MessageSourceCaughtUp(ProcessorCheckpoint('3')),
        ],
        await reader.take(4),
      );

      reader.abort();
    });

    void it('reads from the end only messages after the last checkpoint', async () => {
      const source = inMemoryMessageSource({
        messages: asyncIterable([
          [messageAt('1'), messageAt('2')],
          [messageAt('3')],
        ])(),
        readLastMessageCheckpoint: () => ProcessorCheckpoint('2'),
      });
      const reader = startReading(source, 'END');

      assertDeepEqual(
        [
          MessageSourceCaughtUp(ProcessorCheckpoint('2')),
          messageAt('3'),
          MessageSourceCaughtUp(ProcessorCheckpoint('3')),
        ],
        await reader.take(3),
      );

      reader.abort();
    });

    void it('reports the last checkpoint it is given', async () => {
      const source = inMemoryMessageSource({
        messages: asyncIterable<RecordedMessage[]>([])(),
        readLastMessageCheckpoint: () => ProcessorCheckpoint('7'),
      });

      assertEqual(
        ProcessorCheckpoint('7'),
        await source.readLastMessageCheckpoint(),
      );
    });

    void it('ends the read when the batches end', async () => {
      const source = inMemoryMessageSource({
        messages: asyncIterable([[messageAt('1')]])(),
        readLastMessageCheckpoint: () => ProcessorCheckpoint('1'),
      });
      const reader = startReading(source, 'BEGINNING');

      await reader.take(2);

      assertDeepEqual({ done: true, value: undefined }, await reader.next());
    });

    void it('continues the same batches in the next read after a read stopped', async () => {
      const source = inMemoryMessageSource({
        messages: asyncIterable([[messageAt('1')], [messageAt('2')]])(),
        readLastMessageCheckpoint: () => ProcessorCheckpoint('2'),
      });
      const first = startReading(source, 'BEGINNING');

      await first.take(2);
      first.abort();
      await first.next();

      const second = startReading(source, {
        lastCheckpoint: ProcessorCheckpoint('1'),
      });

      assertDeepEqual(
        [messageAt('2'), MessageSourceCaughtUp(ProcessorCheckpoint('2'))],
        await second.take(2),
      );

      second.abort();
    });

    void it('counts the messages between two global positions', () => {
      const source = inMemoryMessageSource({
        messages: asyncIterable<RecordedMessage[]>([])(),
        readLastMessageCheckpoint: () => ProcessorCheckpoint('6'),
      });

      assertEqual(
        4,
        source.countMessagesBetween?.(
          ProcessorCheckpoint('0000000000000000002'),
          ProcessorCheckpoint('0000000000000000006'),
        ),
      );
      assertEqual(
        6,
        source.countMessagesBetween?.(
          null,
          ProcessorCheckpoint('0000000000000000006'),
        ),
      );
    });

    void it('closes with the given close', async () => {
      let closed = false;
      const source = inMemoryMessageSource({
        messages: asyncIterable<RecordedMessage[]>([])(),
        readLastMessageCheckpoint: () => null,
        close: () => {
          closed = true;
          return Promise.resolve();
        },
      });

      await source.close();

      assertEqual(true, closed);
    });

    void it('delivers a batch appended after the reader started', async () => {
      const appended = boundedMessageQueue<RecordedMessage[]>();
      const source = inMemoryMessageSource({
        messages: appended.iterate(new AbortController().signal),
        readLastMessageCheckpoint: () => null,
      });
      const reader = startReading(source, 'BEGINNING');
      onTestFinished(() => reader.abort());

      await appended.push([messageAt('1')]);

      assertDeepEqual(
        [messageAt('1'), MessageSourceCaughtUp(ProcessorCheckpoint('1'))],
        await reader.take(2),
      );
    });

    void it('starts a fresh stream on each read when given a message factory', async () => {
      const all = [messageAt('1'), messageAt('2')];
      let calls = 0;
      const source = inMemoryMessageSource({
        messages: () => {
          calls++;
          return asyncIterable([[...all]])();
        },
        readLastMessageCheckpoint: () => ProcessorCheckpoint('2'),
      });

      const first = startReading(source, 'BEGINNING');
      assertDeepEqual(
        [
          messageAt('1'),
          messageAt('2'),
          MessageSourceCaughtUp(ProcessorCheckpoint('2')),
        ],
        await first.take(3),
      );
      first.abort();
      await first.next();

      const second = startReading(source, 'BEGINNING');
      assertDeepEqual(
        [
          messageAt('1'),
          messageAt('2'),
          MessageSourceCaughtUp(ProcessorCheckpoint('2')),
        ],
        await second.take(3),
      );
      second.abort();

      assertEqual(2, calls);
    });
  });
});
