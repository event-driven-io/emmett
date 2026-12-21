import { EmmettError } from '../errors';
import { asyncAwaiter, orTimeout, TimedOut } from '../utils/promises';
import type { Scheduler } from '../utils/scheduler';
import { ProcessorCheckpoint } from './checkpoints';
import type { WaitOptions } from './types';

export type CheckpointProgressOptions = {
  processorId: string;
  instanceId: string;
  scheduler: Scheduler;
  current: () => ProcessorCheckpoint | null;
  isClosed: () => boolean;
};

/**
 * Tracks checkpoint advancement for a processor so callers can await a target checkpoint until it is reached, reset, closed, or timed out.
 *
 * @param options Processor identifiers, scheduler for timeouts, and accessors for current checkpoint and closed state.
 * @returns Notifiers (`notify`, `reset`) and the `whenProcessed` waiter.
 */
export const checkpointProgress = (options: CheckpointProgressOptions) => {
  const { processorId, instanceId, scheduler, current, isClosed } = options;
  let gate = asyncAwaiter<'progress' | 'reset'>();

  const wake = (event: 'progress' | 'reset') => {
    const currentGate = gate;
    gate = asyncAwaiter<'progress' | 'reset'>();
    currentGate.resolve(event);
  };

  const hasProcessed = (target: ProcessorCheckpoint): boolean => {
    const position = current();
    return (
      position !== null && ProcessorCheckpoint.compare(position, target) >= 0
    );
  };

  const stoppedError = (
    target: ProcessorCheckpoint,
    action: 'stopped' | 'closed',
    last: ProcessorCheckpoint | null,
  ) =>
    new EmmettError(
      `Processor ${processorId} with instance id ${instanceId} was ${action} before reaching checkpoint ${target} (last processed checkpoint: ${last ?? 'none'})`,
    );

  return {
    notify: () => wake('progress'),
    reset: () => wake('reset'),
    whenProcessed: async (
      target: ProcessorCheckpoint,
      waitOptions?: WaitOptions,
    ): Promise<void> => {
      let done = false;
      const wait = async (): Promise<void> => {
        while (!done && !hasProcessed(target)) {
          const lastKnown = current();
          if (isClosed()) throw stoppedError(target, 'closed', lastKnown);

          const outcome = await gate.wait;
          if (done) return;
          if (outcome === 'reset') {
            throw stoppedError(target, 'stopped', lastKnown);
          }
        }
      };

      const outcome = await orTimeout(wait(), waitOptions?.timeout, scheduler);
      done = true;

      if (outcome === TimedOut) {
        throw new EmmettError(
          `Processor ${processorId} with instance id ${instanceId} did not process checkpoint ${target} within ${waitOptions?.timeout}ms (last processed checkpoint: ${current() ?? 'none'})`,
        );
      }
    },
  };
};
