/**
 * Returns a random number generator that gives the same numbers for the same
 * seed, so a test that uses random faults fails the same way on every run.
 * It uses the mulberry32 algorithm, which is fast and spreads well, but is not
 * meant for anything that needs security.
 */
export const seededRandom = (seed: number): (() => number) => {
  let state = seed >>> 0;

  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
};
