import assert from 'assert';
import { logger, type LogEvent } from '@event-driven-io/almanac';
import { beforeEach, describe, it, vi } from 'vitest';
import { EmmettError } from '../errors';
import {
  collectGarbage,
  heapUsedAfterCollecting,
  retainedIndexes,
} from '../testing/garbageCollection.testHelpers';
import { Clock } from '../utils/clock';
import { Scheduler } from '../utils/scheduler';
import { taskProcessor, type Task, type TaskProcessor } from './taskProcessor';
import { gatedWork } from './gatedWork.testHelpers';

describe('TaskProcessor', () => {
  let processor: TaskProcessor;

  beforeEach(() => {
    processor = taskProcessor({
      maxActiveTasks: 2,
      maxQueueSize: 3,
    });
  });

  it('runs an enqueued task and resolves with its result', async () => {
    const task: Task<string> = ({ release }: { release: () => void }) => {
      release();
      return Promise.resolve('Task should be processed successfully');
    };
    const result = await processor.enqueue(task);

    assert.ok(result, 'Task should be processed successfully');
  });

  it('runs a second task while the first one still runs when two tasks may be active', async () => {
    const log: string[] = [];
    const first = gatedWork('first', log);
    const second = gatedWork('second', log);

    const tasks = [
      processor.enqueue(first.work),
      processor.enqueue(second.work),
    ];

    assert.deepStrictEqual(log, ['first started', 'second started']);

    first.finish();
    second.finish();
    await Promise.all(tasks);
  });

  it('starts a waiting task once one of the two active tasks finished', async () => {
    const log: string[] = [];
    const first = gatedWork('first', log);
    const second = gatedWork('second', log);
    const waiting = gatedWork('waiting', log);

    const tasks = [
      processor.enqueue(first.work),
      processor.enqueue(second.work),
      processor.enqueue(waiting.work),
    ];

    assert.deepStrictEqual(log, ['first started', 'second started']);

    first.finish();
    await waiting.started;

    assert.deepStrictEqual(log, [
      'first started',
      'second started',
      'first finished',
      'waiting started',
    ]);

    second.finish();
    waiting.finish();
    await Promise.all(tasks);
  });

  it('runs ungrouped tasks in the order they were enqueued', async () => {
    const taskResults: string[] = [];
    const tasks = [
      processor.enqueue(async ({ release }) => {
        taskResults.push('Task 1 completed');
        release();
        return Promise.resolve();
      }),
      processor.enqueue(async ({ release }) => {
        taskResults.push('Task 2 completed');
        release();
        return Promise.resolve();
      }),
      processor.enqueue(async ({ release }) => {
        taskResults.push('Task 3 completed');
        release();
        return Promise.resolve();
      }),
    ];

    await Promise.all(tasks);

    assert.deepStrictEqual(
      taskResults,
      ['Task 1 completed', 'Task 2 completed', 'Task 3 completed'],
      'Tasks should be processed in FIFO order',
    );
  });

  it('runs tasks of the same group one after another, in the order they were enqueued', async () => {
    const log: string[] = [];
    const first = gatedWork('group 1 first', log);
    const second = gatedWork('group 1 second', log);

    const tasks = [
      processor.enqueue(first.work, { taskGroupId: 'group1' }),
      processor.enqueue(second.work, { taskGroupId: 'group1' }),
    ];

    assert.deepStrictEqual(log, ['group 1 first started']);

    first.finish();
    await second.started;
    second.finish();
    await Promise.all(tasks);

    assert.deepStrictEqual(log, [
      'group 1 first started',
      'group 1 first finished',
      'group 1 second started',
      'group 1 second finished',
    ]);
  });

  it('runs a task of another group ahead of a task that waits for its own group', async () => {
    const log: string[] = [];
    const first = gatedWork('group 1 first', log);
    const second = gatedWork('group 1 second', log);
    const otherGroup = gatedWork('group 2', log);

    const tasks = [
      processor.enqueue(first.work, { taskGroupId: 'group1' }),
      processor.enqueue(second.work, { taskGroupId: 'group1' }),
      processor.enqueue(otherGroup.work, { taskGroupId: 'group2' }),
    ];

    assert.deepStrictEqual(log, ['group 1 first started', 'group 2 started']);

    first.finish();
    await second.started;
    second.finish();
    otherGroup.finish();
    await Promise.all(tasks);
  });

  it('runs an ungrouped task ahead of a task that waits for its own group', async () => {
    const log: string[] = [];
    const first = gatedWork('group 1 first', log);
    const second = gatedWork('group 1 second', log);
    const ungrouped = gatedWork('ungrouped', log);

    const tasks = [
      processor.enqueue(first.work, { taskGroupId: 'group1' }),
      processor.enqueue(second.work, { taskGroupId: 'group1' }),
      processor.enqueue(ungrouped.work),
    ];

    assert.deepStrictEqual(log, ['group 1 first started', 'ungrouped started']);

    first.finish();
    await second.started;
    second.finish();
    ungrouped.finish();
    await Promise.all(tasks);
  });

  it('rejects a task enqueued when the queue is already full', async () => {
    const tasks = [
      processor.enqueue(({ release }) => {
        release();
        return Promise.resolve();
      }),
      processor.enqueue(({ release }) => {
        release();
        return Promise.resolve();
      }),
      processor.enqueue(({ release }) => {
        release();
        return Promise.resolve();
      }),
      processor.enqueue(({ release }) => {
        release();
        return Promise.resolve();
      }),
      processor.enqueue(({ release }) => {
        release();
        return Promise.resolve();
      }),
      // 5 + 1
      processor.enqueue(({ release }) => {
        release();
        return Promise.resolve();
      }),
    ];

    await assert.rejects(
      () => Promise.all(tasks),
      /Too many pending tasks/,
      'Should reject tasks when queue size is exceeded',
    );
  });

  it('rejects queued tasks on stop without orphaning promises', async () => {
    const singleTaskProcessor = taskProcessor({
      maxActiveTasks: 1,
      maxQueueSize: 10,
    });

    let releaseActiveTask: () => void = () => {};
    const activeTaskCanFinish = new Promise<void>((resolve) => {
      releaseActiveTask = resolve;
    });

    const activeTask = singleTaskProcessor.enqueue(async ({ release }) => {
      await activeTaskCanFinish;
      release();
      return 'active';
    });

    const queuedTask = singleTaskProcessor.enqueue(({ release }) => {
      release();
      return Promise.resolve('queued');
    });

    const stopPromise = singleTaskProcessor.stop();

    await assert.rejects(queuedTask, /TaskProcessor has been stopped/);

    releaseActiveTask();
    await stopPromise;
    await assert.doesNotReject(activeTask);
  });

  it('rejects queued tasks immediately on force stop', async () => {
    const singleTaskProcessor = taskProcessor({
      maxActiveTasks: 1,
      maxQueueSize: 10,
    });

    let releaseActiveTask: () => void = () => {};
    const activeTaskCanFinish = new Promise<void>((resolve) => {
      releaseActiveTask = resolve;
    });
    const activeTask = singleTaskProcessor.enqueue(async ({ release }) => {
      await activeTaskCanFinish;
      release();
      return 'active';
    });

    const queuedTask = singleTaskProcessor.enqueue(({ release }) => {
      release();
      return Promise.resolve('queued');
    });

    await singleTaskProcessor.stop({ force: true });

    await assert.rejects(queuedTask, /TaskProcessor has been stopped/);
    releaseActiveTask();
    await assert.doesNotReject(activeTask);
  });

  it('lets a started task run longer than the maximum waiting time', async () => {
    const clock = Clock.fixed(0);
    const scheduler = Scheduler.fixed(clock);
    const singleTaskProcessor = taskProcessor({
      maxActiveTasks: 1,
      maxQueueSize: 10,
      maxTaskIdleTime: 10,
      clock,
      scheduler,
    });
    const active = gatedWork('active', []);

    const activeTask = singleTaskProcessor.enqueue(active.work);
    await scheduler.advanceBy(30);
    active.finish();

    await assert.doesNotReject(activeTask);
  });

  it('rejects a waiting task once its maximum waiting time passed and never starts it', async () => {
    const clock = Clock.fixed(0);
    const scheduler = Scheduler.fixed(clock);
    const singleTaskProcessor = taskProcessor({
      maxActiveTasks: 1,
      maxQueueSize: 10,
      maxTaskIdleTime: 10,
      clock,
      scheduler,
    });
    const active = gatedWork('active', []);
    const activeTask = singleTaskProcessor.enqueue(active.work);

    let queuedTaskRan = false;
    const queuedTask = singleTaskProcessor.enqueue(({ release }) => {
      queuedTaskRan = true;
      release();
      return Promise.resolve('queued');
    });
    const rejected = assert.rejects(queuedTask, (error) => {
      assert.ok(error instanceof EmmettError);
      assert.strictEqual(
        error.message,
        'Task was not started within the maximum waiting time',
      );
      return true;
    });
    await scheduler.advanceBy(10);
    await rejected;

    active.finish();
    await activeTask;
    await singleTaskProcessor.waitForEndOfProcessing();

    assert.strictEqual(queuedTaskRan, false);
  });

  it('does not start a waiting task whose maximum waiting time passed on the clock before its expiry timer ran', async () => {
    const clock = Clock.fixed(0);
    const singleTaskProcessor = taskProcessor({
      maxActiveTasks: 1,
      maxQueueSize: 10,
      maxTaskIdleTime: 60_000,
      clock,
      scheduler: Scheduler.fixed(clock),
    });
    const active = gatedWork('active', []);
    const activeTask = singleTaskProcessor.enqueue(active.work);

    let queuedTaskRan = false;
    const queuedTask = singleTaskProcessor.enqueue(({ release }) => {
      queuedTaskRan = true;
      release();
      return Promise.resolve('queued');
    });

    clock.advanceBy(60_001);
    active.finish();

    await activeTask;
    await assert.rejects(
      queuedTask,
      /Task was not started within the maximum waiting time/,
    );
    assert.strictEqual(queuedTaskRan, false);
  });

  it('starts the next waiting task after skipping one whose maximum waiting time passed', async () => {
    const clock = Clock.fixed(0);
    const singleTaskProcessor = taskProcessor({
      maxActiveTasks: 1,
      maxQueueSize: 10,
      maxTaskIdleTime: 10,
      clock,
      scheduler: Scheduler.fixed(clock),
    });
    const active = gatedWork('active', []);
    const activeTask = singleTaskProcessor.enqueue(active.work);

    let timedOutTaskRan = false;
    const timedOutTask = singleTaskProcessor.enqueue(({ release }) => {
      timedOutTaskRan = true;
      release();
      return Promise.resolve('timed out');
    });

    clock.advanceBy(30);

    const nextTask = singleTaskProcessor.enqueue(({ release }) => {
      release();
      return Promise.resolve('next');
    });

    active.finish();

    await activeTask;
    await assert.rejects(
      timedOutTask,
      /Task was not started within the maximum waiting time/,
    );
    assert.strictEqual(await nextTask, 'next');
    assert.strictEqual(timedOutTaskRan, false);
  });

  it('lets another caller wait after a previous waiting caller times out', async () => {
    const clock = Clock.fixed(0);
    const scheduler = Scheduler.fixed(clock);
    const singleTaskProcessor = taskProcessor({
      maxActiveTasks: 1,
      maxQueueSize: 1,
      maxTaskIdleTime: 10,
      clock,
      scheduler,
    });

    let releaseActiveTask: () => void = () => {};
    const activeTaskCanFinish = new Promise<void>((resolve) => {
      releaseActiveTask = resolve;
    });
    const activeTask = singleTaskProcessor.enqueue(async ({ release }) => {
      await activeTaskCanFinish;
      release();
      return 'active';
    });

    const timedOutTask = singleTaskProcessor.enqueue(({ release }) => {
      release();
      return Promise.resolve('timed out');
    });
    const rejected = assert.rejects(
      timedOutTask,
      /Task was not started within the maximum waiting time/,
    );
    await scheduler.advanceBy(10);
    await rejected;

    const replacementTask = singleTaskProcessor.enqueue(({ release }) => {
      release();
      return Promise.resolve('replacement');
    });

    releaseActiveTask();
    assert.strictEqual(await activeTask, 'active');
    assert.strictEqual(await replacementTask, 'replacement');
  });

  it('does not start waiting work after the caller aborts', async () => {
    const singleTaskProcessor = taskProcessor({
      maxActiveTasks: 1,
      maxQueueSize: 10,
    });
    const abortController = new AbortController();
    let releaseActiveTask: () => void = () => {};
    const activeTaskCanFinish = new Promise<void>((resolve) => {
      releaseActiveTask = resolve;
    });
    let queuedTaskRan = false;

    const activeTask = singleTaskProcessor.enqueue(async ({ release }) => {
      await activeTaskCanFinish;
      release();
      return 'active';
    });

    const queuedTask = singleTaskProcessor.enqueue(
      ({ release }) => {
        queuedTaskRan = true;
        release();
        return Promise.resolve('queued');
      },
      { abort: { signal: abortController.signal } },
    );

    abortController.abort(new Error('queued task aborted'));

    await assert.rejects(queuedTask, /queued task aborted/);

    releaseActiveTask();
    await activeTask;
    await singleTaskProcessor.waitForEndOfProcessing();

    assert.strictEqual(queuedTaskRan, false);
  });

  it('lets another caller wait after a previous waiting caller aborts', async () => {
    const singleTaskProcessor = taskProcessor({
      maxActiveTasks: 1,
      maxQueueSize: 1,
    });
    const abortController = new AbortController();
    let releaseActiveTask: () => void = () => {};
    const activeTaskCanFinish = new Promise<void>((resolve) => {
      releaseActiveTask = resolve;
    });

    const activeTask = singleTaskProcessor.enqueue(async ({ release }) => {
      await activeTaskCanFinish;
      release();
      return 'active';
    });

    const abortedTask = singleTaskProcessor.enqueue(
      ({ release }) => {
        release();
        return Promise.resolve('aborted');
      },
      { abort: { signal: abortController.signal } },
    );

    abortController.abort(new Error('queued task aborted'));

    await assert.rejects(abortedTask, /queued task aborted/);

    const replacementTask = singleTaskProcessor.enqueue(({ release }) => {
      release();
      return Promise.resolve('replacement');
    });

    releaseActiveTask();
    assert.strictEqual(await activeTask, 'active');
    assert.strictEqual(await replacementTask, 'replacement');
  });

  it('keeps an acquired slot unavailable until the caller gives it back', async () => {
    const singleTaskProcessor = taskProcessor({
      maxActiveTasks: 1,
      maxQueueSize: 10,
    });

    let releaseSlot: () => void = () => {};
    let queuedTaskRan = false;

    const activeTask = singleTaskProcessor.enqueue(
      ({ release }) => {
        releaseSlot = release;
        return Promise.resolve('active');
      },
      { releaseMode: 'manual' },
    );
    const queuedTask = singleTaskProcessor.enqueue(({ release }) => {
      queuedTaskRan = true;
      release();
      return Promise.resolve('queued');
    });

    assert.strictEqual(await activeTask, 'active');
    assert.strictEqual(queuedTaskRan, false);

    releaseSlot();

    assert.strictEqual(await queuedTask, 'queued');
    assert.strictEqual(queuedTaskRan, true);
  });

  it('lets the next caller start after earlier work finishes', async () => {
    const singleTaskProcessor = taskProcessor({
      maxActiveTasks: 1,
      maxQueueSize: 10,
    });

    let queuedTaskRan = false;
    const activeTask = singleTaskProcessor.enqueue(() => {
      return Promise.resolve('active');
    });
    const queuedTask = singleTaskProcessor.enqueue(() => {
      queuedTaskRan = true;
      return Promise.resolve('queued');
    });

    assert.strictEqual(await activeTask, 'active');
    assert.strictEqual(await queuedTask, 'queued');
    assert.strictEqual(queuedTaskRan, true);
  });

  it('lets a long operation make room for the next caller early', async () => {
    const singleTaskProcessor = taskProcessor({
      maxActiveTasks: 1,
      maxQueueSize: 10,
    });
    const activeTaskCanFinish = Promise.withResolvers<void>();

    let queuedTaskRan = false;
    const activeTask = singleTaskProcessor.enqueue(async ({ release }) => {
      release();
      release();
      await activeTaskCanFinish.promise;
      return 'active';
    });
    const queuedTask = singleTaskProcessor.enqueue(() => {
      queuedTaskRan = true;
      return Promise.resolve('queued');
    });

    assert.strictEqual(await queuedTask, 'queued');
    assert.strictEqual(queuedTaskRan, true);

    activeTaskCanFinish.resolve();
    assert.strictEqual(await activeTask, 'active');
    await singleTaskProcessor.waitForEndOfProcessing();
  });

  it('continues processing work after a task fails during setup', async () => {
    const singleTaskProcessor = taskProcessor({
      maxActiveTasks: 1,
      maxQueueSize: 10,
    });

    await assert.rejects(
      () =>
        singleTaskProcessor.enqueue(() => {
          throw new Error('setup failed');
        }),
      /setup failed/,
    );

    const nextTask = await singleTaskProcessor.enqueue(({ release }) => {
      release();
      return Promise.resolve('next task completed');
    });

    assert.strictEqual(nextTask, 'next task completed');
  });

  it('continues processing work after a running task rejects', async () => {
    const singleTaskProcessor = taskProcessor({
      maxActiveTasks: 1,
      maxQueueSize: 10,
    });

    await assert.rejects(
      () =>
        singleTaskProcessor.enqueue(() => {
          return Promise.reject(new Error('task failed'));
        }),
      /task failed/,
    );

    const nextTask = await singleTaskProcessor.enqueue(({ release }) => {
      release();
      return Promise.resolve('next task completed');
    });

    assert.strictEqual(nextTask, 'next task completed');
  });

  it('aborts active task context on force stop', async () => {
    const singleTaskProcessor = taskProcessor({
      maxActiveTasks: 1,
      maxQueueSize: 10,
    });

    const activeTask = singleTaskProcessor.enqueue(({ abort: { signal } }) => {
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(
            signal.reason instanceof Error
              ? signal.reason
              : new Error(String(signal.reason)),
          );
        });
      });
    });

    await singleTaskProcessor.stop({ force: true });

    await assert.rejects(activeTask, /TaskProcessor has been stopped/);
  });

  it('does not abort active task context on graceful stop', async () => {
    const singleTaskProcessor = taskProcessor({
      maxActiveTasks: 1,
      maxQueueSize: 10,
    });

    let releaseActiveTask: () => void = () => {};
    const activeTaskCanFinish = new Promise<void>((resolve) => {
      releaseActiveTask = resolve;
    });
    let wasAborted = false;

    const activeTask = singleTaskProcessor.enqueue(
      async ({ release, abort: { signal } }) => {
        signal.addEventListener('abort', () => {
          wasAborted = true;
        });
        await activeTaskCanFinish;
        release();
        return 'active';
      },
    );

    const stopPromise = singleTaskProcessor.stop();
    releaseActiveTask();
    await stopPromise;

    assert.strictEqual(await activeTask, 'active');
    assert.strictEqual(wasAborted, false);
  });

  it('releases finished work while its group still has work waiting', async () => {
    const busyProcessor = taskProcessor({
      maxActiveTasks: 1,
      maxQueueSize: 1_000,
    });
    const handled: WeakRef<object>[] = [];

    const finished = Array.from({ length: 200 }, (_, index) => {
      const message = { index };
      handled.push(new WeakRef(message));

      return busyProcessor.enqueue(() => Promise.resolve(message.index), {
        taskGroupId: 'account',
      });
    });

    let unblock: () => void = () => {};
    const blocking = busyProcessor.enqueue(
      () =>
        new Promise<void>((resolve) => {
          unblock = resolve;
        }),
      { taskGroupId: 'account' },
    );
    const waiting = busyProcessor.enqueue(() => Promise.resolve(), {
      taskGroupId: 'account',
    });

    await Promise.all(finished);
    await collectGarbage();

    const retained = retainedIndexes(handled).length;

    unblock();
    await Promise.all([blocking, waiting]);

    assert.strictEqual(retained, 0, 'Finished work is still retained');
  });

  it('forgets task groups after their work finishes', async () => {
    const groupsProcessor = taskProcessor({
      maxActiveTasks: 10,
      maxQueueSize: 1_000,
    });
    const groupCount = 200;
    const groupIdLength = 100_000;
    const allGroupIdsSize = groupCount * groupIdLength;

    const heapBefore = await heapUsedAfterCollecting();

    for (let index = 0; index < groupCount; index++)
      void groupsProcessor.enqueue(() => Promise.resolve(), {
        taskGroupId: `${index}:`.padEnd(groupIdLength, '-'),
      });

    await groupsProcessor.waitForEndOfProcessing();

    const heapGrowth = (await heapUsedAfterCollecting()) - heapBefore;

    await groupsProcessor.stop();

    assert.ok(
      heapGrowth < allGroupIdsSize / 4,
      `Heap grew by ${heapGrowth} bytes after ${groupCount} finished groups`,
    );
  });

  it('stop with a close deadline returns once the deadline passed and releases the task that did not finish', async () => {
    const clock = Clock.fixed(0);
    const scheduler = Scheduler.fixed(clock);
    const closingProcessor = taskProcessor({
      maxActiveTasks: 1,
      maxQueueSize: 10,
      scheduler,
    });
    const startedIds: string[] = [];

    const enqueueNeverSettlingTask = (): WeakRef<object> => {
      const message = { id: 'never-settles' };

      void closingProcessor.enqueue(() => {
        startedIds.push(message.id);
        return new Promise<void>(() => {});
      });

      return new WeakRef(message);
    };
    const handled = enqueueNeverSettlingTask();

    let stoppedAt: number | undefined;
    const stopping = closingProcessor.stop({ closeDeadline: 20 }).then(() => {
      stoppedAt = clock.now();
    });
    await scheduler.advanceBy(100);
    await stopping;

    await collectGarbage();

    assert.deepStrictEqual(startedIds, ['never-settles']);
    assert.strictEqual(stoppedAt, 20);
    assert.strictEqual(
      retainedIndexes([handled]).length,
      0,
      'Unfinished task is still retained after stop',
    );
    await assert.rejects(
      closingProcessor.enqueue(() => Promise.resolve()),
      EmmettError,
    );
  });

  it('force stop releases the task that did not finish', async () => {
    const closingProcessor = taskProcessor({
      maxActiveTasks: 1,
      maxQueueSize: 10,
    });
    const startedIds: string[] = [];

    const enqueueNeverSettlingTask = (): WeakRef<object> => {
      const message = { id: 'never-settles' };

      void closingProcessor.enqueue(() => {
        startedIds.push(message.id);
        return new Promise<void>(() => {});
      });

      return new WeakRef(message);
    };
    const handled = enqueueNeverSettlingTask();

    await closingProcessor.stop({ force: true });

    await collectGarbage();

    assert.deepStrictEqual(startedIds, ['never-settles']);
    assert.strictEqual(
      retainedIndexes([handled]).length,
      0,
      'Unfinished task is still retained after force stop',
    );
    await assert.rejects(
      closingProcessor.enqueue(() => Promise.resolve()),
      EmmettError,
    );
  });
});

describe('TaskProcessor observability', () => {
  it('a failing task rejects its caller and is not logged through the configured observability', async () => {
    const events: LogEvent[] = [];
    const processor = taskProcessor({
      maxActiveTasks: 1,
      maxQueueSize: 1,
      observability: { logger: logger({ log: (e) => events.push(e) }) },
    });
    const failure = new EmmettError('task failed');

    await assert.rejects(
      processor.enqueue(() => Promise.reject(failure), { taskGroupId: 'g1' }),
      failure,
    );
    await processor.waitForEndOfProcessing();

    assert.deepStrictEqual(events, []);
  });

  it('nothing reaches the console when no observability is configured', async () => {
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    let calls: number | undefined;

    try {
      const processor = taskProcessor({ maxActiveTasks: 1, maxQueueSize: 1 });

      await assert.rejects(
        processor.enqueue(() => Promise.reject(new EmmettError('task failed'))),
      );
      await processor.waitForEndOfProcessing();
      calls = consoleError.mock.calls.length + consoleLog.mock.calls.length;
    } finally {
      consoleError.mockRestore();
      consoleLog.mockRestore();
    }

    assert.strictEqual(calls, 0);
  });
});
