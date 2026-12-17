import {
  assertDeepEqual,
  assertEqual,
  Clock,
  Scheduler,
} from '@event-driven-io/emmett';
import type {
  ReadableStreamReadResult,
  TransformStreamDefaultController,
} from 'node:stream/web';
import { describe, it } from 'vitest';
import { collect } from '../collectors/collect';
import { fromArray } from '../generators/fromArray';
import { retryStream } from './retry';

void describe('retry', () => {
  void it('processes the stream successfully and terminate when done', async () => {
    const data = [1, 2, 3];
    const handleChunk = (
      readResult: ReadableStreamReadResult<number>,
      controller: TransformStreamDefaultController<number>,
    ) => {
      if (readResult.done) return;

      controller.enqueue(readResult.value * 2);
    };

    const transformStream = retryStream(() => fromArray(data), handleChunk, {
      retries: 3,
      minTimeout: 10,
    });

    const reader = transformStream.readable.getReader();
    const result = [];
    let readResult;

    while (!(readResult = await reader.read()).done) {
      result.push(readResult.value);
    }

    assertDeepEqual([2, 4, 6], result);
  });

  void it('retrieses on transient failure and process successfully after retries', async () => {
    let attempt = 0;
    const data = [1, 2, 3];
    const handleChunk = (
      readResult: ReadableStreamReadResult<number>,
      controller: TransformStreamDefaultController<number>,
    ) => {
      if (readResult.done) return;

      if (++attempt < 2) {
        throw new Error('Processing error');
      }
      controller.enqueue(readResult.value * 2);
    };
    const scheduler = Scheduler.fixed();

    const transformStream = retryStream(
      () => fromArray(data),
      handleChunk,
      { retries: 3, minTimeout: 10 },
      { scheduler },
    );

    const result = await scheduler.advanceUntil(
      collect(transformStream.readable),
    );

    assertDeepEqual([2, 4, 6], result);
  });

  void it('waits between retries on the given scheduler', async () => {
    const clock = Clock.fixed(0);
    const scheduler = Scheduler.fixed(clock);
    const triedAt: number[] = [];
    const handleChunk = (
      readResult: ReadableStreamReadResult<number>,
      controller: TransformStreamDefaultController<number>,
    ) => {
      if (readResult.done) return;

      if (readResult.value === 1) triedAt.push(clock.now());
      if (triedAt.length < 3) throw new Error('Processing error');

      controller.enqueue(readResult.value * 2);
    };

    const transformStream = retryStream(
      () => fromArray([1, 2, 3]),
      handleChunk,
      { retries: 2, minTimeout: 10, factor: 2, randomize: false },
      { clock, scheduler },
    );

    const result = await scheduler.advanceUntil(
      collect(transformStream.readable),
    );

    assertDeepEqual([0, 10, 30], triedAt);
    assertDeepEqual([2, 4, 6], result);
  });

  void it('handle persistent stream errors and propagate them', async () => {
    const handleChunk = () => {
      throw new Error('Chunk processing failed');
    };

    let errorCaught = false;
    const scheduler = Scheduler.fixed();

    const transformStream = retryStream(
      () => fromArray([1, 2, 3]),
      handleChunk,
      {
        retries: 1,
        minTimeout: 10,
      },
      { scheduler },
    );

    const reader = transformStream.readable.getReader();
    try {
      await scheduler.advanceUntil(reader.read());
    } catch {
      errorCaught = true;
    }

    assertEqual(true, errorCaught);
  });
});
