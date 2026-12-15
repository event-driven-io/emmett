import { assertDeepEqual } from '@event-driven-io/emmett';
import { describe, it } from 'vitest';
import { collect } from '../collectors/collect';
import { fromArray } from '../generators/fromArray';
import { stopAfter } from './stopAfter';

void describe('stopAfter transform', () => {
  void it('stops after a specific number', async () => {
    const sourceStream = fromArray([1, 2, 3, 4, 5]);

    const result = await collect(
      sourceStream.pipeThrough(stopAfter((x) => x === 3)),
    );

    assertDeepEqual([1, 2, 3], result);
  });

  void it('stops after a specific string', async () => {
    const sourceStream = fromArray(['a', 'b', 'c', 'd']);

    const result = await collect(
      sourceStream.pipeThrough(stopAfter((str) => str === 'c')),
    );

    assertDeepEqual(['a', 'b', 'c'], result);
  });

  void it('stops after a condition with objects', async () => {
    const sourceStream = fromArray([{ x: 1 }, { x: 2 }, { x: 3 }]);

    const result = await collect(
      sourceStream.pipeThrough(stopAfter(({ x }) => x > 1)),
    );

    assertDeepEqual([{ x: 1 }, { x: 2 }], result);
  });

  void it('handles an empty input stream', async () => {
    const sourceStream = fromArray<number>([]);

    const result = await collect(
      sourceStream.pipeThrough(stopAfter((x) => x === 3)),
    );

    assertDeepEqual([], result);
  });

  void it('handles a single element input stream', async () => {
    const sourceStream = fromArray([5]);

    const result = await collect(
      sourceStream.pipeThrough(stopAfter((x) => x === 3)),
    );

    assertDeepEqual([5], result);
  });

  void it('handles a single element that meets the stop condition', async () => {
    const sourceStream = fromArray([3]);

    const result = await collect(
      sourceStream.pipeThrough(stopAfter((x) => x === 3)),
    );

    assertDeepEqual([3], result);
  });

  void it('handles no matching item in non-empty array', async () => {
    const sourceStream = fromArray([1, 2, 3, 4, 5]);

    const result = await collect(
      sourceStream.pipeThrough(stopAfter((x) => x === 6)),
    );

    assertDeepEqual([1, 2, 3, 4, 5], result);
  });
});
