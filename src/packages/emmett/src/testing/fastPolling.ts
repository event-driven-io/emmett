/**
 * Short polling and batching intervals for integration tests that run a
 * consumer against a real store on `Scheduler.system` and wait on hooks
 * (`whenStarted`, `whenProcessed`, `whenCaughtUp`, `stopAfter`) rather than
 * testing timing behaviour.
 */
export const fastPolling = {
  batchDeadlineInMs: 0,
  pullingFrequencyInMs: 5,
  backoff: { maxInMs: 10 },
} as const;
