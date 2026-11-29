import { describe, it } from 'vitest';
import { assertDeepEqual, assertNotDeepEqual, assertTrue } from './assertions';
import { seededRandom } from './seededRandom';

const take = (random: () => number, count: number) =>
  Array.from({ length: count }, () => random());

void describe('seededRandom', () => {
  void it('gives the same numbers for the same seed', () => {
    assertDeepEqual(take(seededRandom(42), 5), take(seededRandom(42), 5));
  });

  void it('gives other numbers for another seed', () => {
    assertNotDeepEqual(take(seededRandom(42), 5), take(seededRandom(43), 5));
  });

  void it('gives numbers from 0 up to, but not including, 1', () => {
    assertTrue(
      take(seededRandom(7), 1_000).every((value) => value >= 0 && value < 1),
    );
  });
});
