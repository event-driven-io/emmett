import {
  assertDeepEqual,
  assertEqual,
  Scheduler,
} from '@event-driven-io/emmett';
import { describe, it } from 'vitest';
import { collect } from '../collectors/collect';
import { fromArray } from '../generators/fromArray';
import { waitAtMost } from './waitAtMost';

void describe('waitAtMost transform', () => {
  void it('passes items until the wait time passed and ends the stream then', async () => {
    const scheduler = Scheduler.fixed();
    const transformedStream = fromArray([1, 2, 3]).pipeThrough(
      waitAtMost(10, { scheduler }),
    );
    const reader = transformedStream.getReader();

    assertEqual(1, (await reader.read()).value);
    await scheduler.advanceBy(9);
    assertEqual(2, (await reader.read()).value);

    await scheduler.advanceBy(1);
    assertEqual(true, (await reader.read()).done);
  });

  void it('transform all events within the wait time', async () => {
    const events = [1, 2, 3];
    const waitTimeInMs = 20;

    const sourceStream = fromArray(events);
    const transformedStream = sourceStream.pipeThrough(
      waitAtMost(waitTimeInMs),
    );

    const result = await collect(transformedStream);
    assertDeepEqual([1, 2, 3], result);
  });

  void it('handles an empty stream correctly', async () => {
    const events: number[] = [];
    const waitTimeInMs = 10;

    const sourceStream = fromArray(events);
    const transformedStream = sourceStream.pipeThrough(
      waitAtMost(waitTimeInMs),
    );

    const result = await collect(transformedStream);
    assertDeepEqual([], result);
  });
});
