import { describe, it } from 'vitest';
import { EmmettError } from '../errors';
import { assertEqual, assertRejects } from '../testing';
import { Scheduler } from '../utils/scheduler';
import { checkpointProgress } from './checkpointProgress';
import type { ProcessorCheckpoint } from './checkpoints';
import { bigIntProcessorCheckpoint } from './checkpoints';

const checkpoint = (n: bigint) => bigIntProcessorCheckpoint(n);

void describe('checkpointProgress', () => {
  void it('resolves immediately when the target checkpoint is already reached', async () => {
    const scheduler = Scheduler.fixed();
    const progress = checkpointProgress({
      processorId: 'orders',
      instanceId: 'orders-1',
      scheduler,
      current: () => checkpoint(5n),
      isClosed: () => false,
    });

    await progress.whenProcessed(checkpoint(3n));
    await progress.whenProcessed(checkpoint(5n));
    assertEqual(0, scheduler.countPending());
  });

  void it('waits until notify advances the checkpoint to or past the target', async () => {
    const scheduler = Scheduler.fixed();
    let current: ProcessorCheckpoint | null = null;
    const progress = checkpointProgress({
      processorId: 'orders',
      instanceId: 'orders-1',
      scheduler,
      current: () => current,
      isClosed: () => false,
    });

    let resolved = false;
    const waiting = progress.whenProcessed(checkpoint(3n)).then(() => {
      resolved = true;
    });

    current = checkpoint(2n);
    progress.notify();
    await Promise.resolve();
    assertEqual(false, resolved);

    current = checkpoint(3n);
    progress.notify();
    await waiting;
    assertEqual(true, resolved);
  });

  void it('wakes all concurrent waiters when notify reaches their targets', async () => {
    const scheduler = Scheduler.fixed();
    let current: ProcessorCheckpoint | null = checkpoint(1n);
    const progress = checkpointProgress({
      processorId: 'orders',
      instanceId: 'orders-1',
      scheduler,
      current: () => current,
      isClosed: () => false,
    });

    const resolved: string[] = [];
    const wait2 = progress.whenProcessed(checkpoint(2n)).then(() => {
      resolved.push('2');
    });
    const wait4 = progress.whenProcessed(checkpoint(4n)).then(() => {
      resolved.push('4');
    });

    current = checkpoint(2n);
    progress.notify();
    await wait2;
    assertEqual('2', resolved.join(','));

    current = checkpoint(5n);
    progress.notify();
    await wait4;
    assertEqual('2,4', resolved.join(','));
  });

  void it('rejects pending waiters when reset is called', async () => {
    const scheduler = Scheduler.fixed();
    const progress = checkpointProgress({
      processorId: 'orders',
      instanceId: 'orders-1',
      scheduler,
      current: () => checkpoint(1n),
      isClosed: () => false,
    });

    const waiting = progress.whenProcessed(checkpoint(3n));
    progress.reset();

    await assertRejects(
      waiting,
      (error: unknown) =>
        error instanceof EmmettError &&
        error.message.includes('was stopped before reaching checkpoint'),
    );
  });

  void it('rejects immediately when the processor is already closed', async () => {
    const scheduler = Scheduler.fixed();
    const progress = checkpointProgress({
      processorId: 'orders',
      instanceId: 'orders-1',
      scheduler,
      current: () => null,
      isClosed: () => true,
    });

    await assertRejects(
      progress.whenProcessed(checkpoint(1n)),
      (error: unknown) =>
        error instanceof EmmettError &&
        error.message.includes('was closed before reaching checkpoint'),
    );
  });

  void it('rejects when the timeout elapses before the target checkpoint is reached', async () => {
    const scheduler = Scheduler.fixed();
    const progress = checkpointProgress({
      processorId: 'orders',
      instanceId: 'orders-1',
      scheduler,
      current: () => checkpoint(1n),
      isClosed: () => false,
    });

    const waiting = progress.whenProcessed(checkpoint(3n), { timeout: 500 });
    const rejection = assertRejects(
      waiting,
      (error: unknown) =>
        error instanceof EmmettError &&
        error.message.includes('did not process checkpoint') &&
        error.message.includes('within 500ms'),
    );

    await scheduler.advanceBy(500);
    await rejection;
    assertEqual(0, scheduler.countPending());
  });
});
