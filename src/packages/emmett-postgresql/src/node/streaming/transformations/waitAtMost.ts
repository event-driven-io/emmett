import type { ScheduledTask, Scheduler } from '@event-driven-io/emmett';
import { TransformStream } from 'node:stream/web';

export const waitAtMost = <Item>(
  waitTimeInMs: number,
  options?: { scheduler?: Scheduler },
) =>
  new TransformStream<Item, Item>({
    start(controller) {
      const timer = schedule(
        () => controller.terminate(),
        waitTimeInMs,
        options?.scheduler,
      );

      const originalTerminate = controller.terminate.bind(controller);

      // Clear the timeout if the stream is terminated early
      controller.terminate = () => {
        timer.cancel();
        originalTerminate();
      };
    },
    transform(chunk, controller) {
      controller.enqueue(chunk);
    },
  });

const schedule = (
  task: () => void,
  delayInMs: number,
  scheduler: Scheduler | undefined,
): ScheduledTask => {
  if (scheduler) return scheduler.schedule(task, delayInMs);

  const timeoutId = setTimeout(task, delayInMs);
  return { cancel: () => clearTimeout(timeoutId) };
};
