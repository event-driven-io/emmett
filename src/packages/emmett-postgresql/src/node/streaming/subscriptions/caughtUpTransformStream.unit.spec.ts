import type {
  Event,
  ReadEvent,
  ReadEventMetadataWithGlobalPosition,
} from '@event-driven-io/emmett';
import {
  assertDeepEqual,
  bigIntProcessorCheckpoint,
  MessageSourceCaughtUp,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import { describe, it } from 'vitest';
import { collect } from '../../streaming';
import { noMoreWritingOn, writeToStream } from '../../streaming/writers';
import {
  CaughtUpTransformStream,
  streamTrackingGlobalPosition,
} from './caughtUpTransformStream';

type ShoppingCartOpened = Event<'ShoppingCartOpened', { cartId: string }>;

void describe('CaughtUpTransformStream', () => {
  const readEvent = (
    globalPosition: bigint,
  ): ReadEvent<ShoppingCartOpened, ReadEventMetadataWithGlobalPosition> => ({
    type: 'ShoppingCartOpened',
    kind: 'Event',
    schemaVersion: 1,
    data: { cartId: 'cartId' },
    metadata: {
      messageId: uuid(),
      globalPosition: bigIntProcessorCheckpoint(globalPosition),
      streamPosition: globalPosition,
      checkpoint: bigIntProcessorCheckpoint(globalPosition),
      streamName: 'test',
    },
  });

  void it('should process initial events and emit caught up event', async () => {
    const initialEvents = [readEvent(1n), readEvent(2n), readEvent(3n)];

    const stream = await noMoreWritingOn(
      streamTrackingGlobalPosition(initialEvents),
    );

    const results = await collect(stream);

    assertDeepEqual(
      [...initialEvents, MessageSourceCaughtUp(bigIntProcessorCheckpoint(3n))],
      results,
    );
  });

  void it('should process new events and emit caught up event when highest position is reached', async () => {
    const initialEvents = [readEvent(1n), readEvent(2n)];
    const newEvent = readEvent(3n);

    const stream = streamTrackingGlobalPosition(initialEvents);

    const [_, results] = await Promise.all([
      writeToStream(stream, [newEvent]),
      collect(stream.readable),
    ]);

    assertDeepEqual(
      [
        ...initialEvents,
        MessageSourceCaughtUp(bigIntProcessorCheckpoint(2n)),
        newEvent,
        MessageSourceCaughtUp(bigIntProcessorCheckpoint(3n)),
      ],
      results,
    );
  });

  void it('should handle no initial events and emit caught up event', async () => {
    const stream = new CaughtUpTransformStream([]);
    await stream.writable.close();

    const results = await collect(stream.readable);

    assertDeepEqual(
      [MessageSourceCaughtUp(bigIntProcessorCheckpoint(0n))],
      results,
    );
  });

  void it('should not emit caught up event if current position is lower than highest position', async () => {
    const initialEvents = [readEvent(5n)];
    const stream = streamTrackingGlobalPosition(initialEvents);
    stream.logPosition = bigIntProcessorCheckpoint(10n);
    const newEvent = readEvent(6n);

    const [_, results] = await Promise.all([
      writeToStream(stream, [newEvent]),
      collect(stream.readable),
    ]);

    assertDeepEqual(
      [
        ...initialEvents,
        MessageSourceCaughtUp(bigIntProcessorCheckpoint(5n)),
        newEvent,
      ],
      results,
    );
  });

  void it('should handle an event with the same global position as the highest position', async () => {
    const initialEvents = [readEvent(5n)];
    const stream = streamTrackingGlobalPosition(initialEvents);
    stream.logPosition = bigIntProcessorCheckpoint(10n);
    const newEvent = readEvent(10n);

    const [_, results] = await Promise.all([
      writeToStream(stream, [newEvent]),
      collect(stream.readable),
    ]);

    assertDeepEqual(
      [
        ...initialEvents,
        MessageSourceCaughtUp(bigIntProcessorCheckpoint(5n)),
        newEvent,
        MessageSourceCaughtUp(bigIntProcessorCheckpoint(10n)),
      ],
      results,
    );
  });
});
