import assert from 'node:assert';
import { noopLogger } from '@event-driven-io/almanac';
import { describe, it } from 'vitest';
import { asyncAwaiter } from '../utils';
import { Scheduler } from '../utils/scheduler';
import {
  guardConcurrentAccess,
  guardBoundedAccess,
  guardExclusiveAccess,
  guardInitializedOnce,
} from './executionGuards';
import { flushPendingCallbacks, gatedWork } from './gatedWork.testHelpers';

describe('Task Processing Guards', () => {
  describe('guardConcurrentAccess', () => {
    it('runs all operations at the same time', async () => {
      const guard = guardConcurrentAccess();
      const log: string[] = [];
      const operations = ['first', 'second', 'third'].map((name) =>
        gatedWork(name, log),
      );

      const executions = operations.map(({ work }) => guard.execute(work));

      assert.deepStrictEqual(log, [
        'first started',
        'second started',
        'third started',
      ]);

      for (const { finish } of operations) finish();
      await Promise.all(executions);
    });

    it('aborts the context of an operation still running once the close deadline passed', async () => {
      const scheduler = Scheduler.fixed();
      const guard = guardConcurrentAccess({ scheduler });
      const operationStarted = Promise.withResolvers<void>();

      const operationPromise = guard.execute(async ({ abort: { signal } }) => {
        operationStarted.resolve();
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return signal.reason instanceof Error ? signal.reason.message : '';
      });

      await operationStarted.promise;
      const stopping = guard.stop({ closeDeadline: 10 });
      await scheduler.advanceBy(10);
      await stopping;

      assert.strictEqual(
        await operationPromise,
        'TaskProcessor has been stopped',
      );
    });
  });

  describe('guardExclusiveAccess', () => {
    it('runs operations one at a time, in the order they were requested', async () => {
      const guard = guardExclusiveAccess();
      const log: string[] = [];
      const [first, second] = [
        gatedWork('first', log),
        gatedWork('second', log),
      ];

      const executions = [
        guard.execute(first.work),
        guard.execute(second.work),
      ];

      assert.deepStrictEqual(log, ['first started']);

      first.finish();
      await second.started;
      second.finish();
      await Promise.all(executions);

      assert.deepStrictEqual(log, [
        'first started',
        'first finished',
        'second started',
        'second finished',
      ]);
    });

    it('propagates errors correctly', async () => {
      const guard = guardExclusiveAccess();

      await assert.rejects(
        () => guard.execute(() => Promise.reject(new Error('test error'))),
        /test error/,
      );
    });

    it('stops and rejects new operations after stop with force', async () => {
      const guard = guardExclusiveAccess();

      await guard.stop({ force: true });

      await assert.rejects(
        () => guard.execute(() => Promise.resolve(42)),
        /TaskProcessor has been stopped/,
      );
    });

    it('stops only after the running operation finished when stopping without force', async () => {
      const guard = guardExclusiveAccess();
      const log: string[] = [];
      const operation = gatedWork('operation', log);
      const execution = guard.execute(operation.work);

      const stopping = guard.stop().then(() => log.push('stopped'));
      await flushPendingCallbacks();
      operation.finish();
      await stopping;
      await execution;

      assert.deepStrictEqual(log, [
        'operation started',
        'operation finished',
        'stopped',
      ]);
    });

    it('lets callers wait until every requested exclusive operation finished', async () => {
      const guard = guardExclusiveAccess();
      const log: string[] = [];
      const first = gatedWork('first', log);
      const executions = [
        guard.execute(first.work),
        guard.execute(() => {
          log.push('second ran');
          return Promise.resolve();
        }),
      ];

      const loggedAtEnd = guard.waitForEndOfProcessing().then(() => [...log]);
      first.finish();

      assert.deepStrictEqual(await loggedAtEnd, [
        'first started',
        'first finished',
        'second ran',
      ]);
      await Promise.all(executions);
    });

    it('aborts active operation context on force stop', async () => {
      const guard = guardExclusiveAccess();

      let markOperationStarted: () => void = () => {};
      const operationStarted = new Promise<void>((resolve) => {
        markOperationStarted = resolve;
      });
      const operationPromise = guard.execute(({ abort: { signal } }) => {
        return new Promise((_resolve, reject) => {
          markOperationStarted();
          signal.addEventListener('abort', () => {
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new Error(String(signal.reason)),
            );
          });
        });
      });

      await operationStarted;
      await guard.stop({ force: true });

      await assert.rejects(operationPromise, /TaskProcessor has been stopped/);
    });

    it('rejects operation when its signal is already aborted', async () => {
      const guard = guardExclusiveAccess();
      const abortController = new AbortController();
      abortController.abort(new Error('exclusive aborted'));

      await assert.rejects(
        () =>
          guard.execute(() => Promise.resolve(1), {
            abort: { signal: abortController.signal },
          }),
        /exclusive aborted/,
      );
    });
  });

  describe('guardBoundedAccess', () => {
    it('runs no more operations at the same time than there are resources', async () => {
      let resourceId = 0;
      const guard = guardBoundedAccess(() => ({ id: ++resourceId }), {
        maxResources: 2,
        reuseResources: true,
      });
      const finish = asyncAwaiter();
      let running = 0;
      let mostRunning = 0;

      const executions = Array.from({ length: 4 }, () =>
        guard.execute(async (resource) => {
          running++;
          mostRunning = Math.max(mostRunning, running);
          await finish.wait;
          running--;
          return resource.id;
        }),
      );
      await flushPendingCallbacks();

      assert.strictEqual(running, 2);

      finish.resolve();
      const results = await Promise.all(executions);

      assert.strictEqual(mostRunning, 2);
      assert.strictEqual(results.length, 4);
    });

    it('reuses resources when enabled', async () => {
      const createdResources: number[] = [];
      const guard = guardBoundedAccess(
        () => {
          const id = createdResources.length + 1;
          createdResources.push(id);
          return { id };
        },
        {
          maxResources: 2,
          reuseResources: true,
        },
      );

      await Promise.all([
        guard.execute((r) => Promise.resolve(r.id)),
        guard.execute((r) => Promise.resolve(r.id)),
        guard.execute((r) => Promise.resolve(r.id)),
        guard.execute((r) => Promise.resolve(r.id)),
      ]);

      assert.strictEqual(
        createdResources.length,
        2,
        'Should only create maxResources when reusing',
      );
    });

    it('releases resources on error', async () => {
      const guard = guardBoundedAccess(() => ({ id: 1 }), {
        maxResources: 1,
        reuseResources: true,
      });

      await assert.rejects(
        () => guard.execute(() => Promise.reject(new Error('test error'))),
        /test error/,
      );

      const result = await guard.execute((r) => Promise.resolve(r.id));
      assert.strictEqual(
        result,
        1,
        'Should be able to use resource after error',
      );
    });

    it('closes resources only after the running operation finished on stop', async () => {
      const log: string[] = [];
      const guard = guardBoundedAccess(() => ({ id: 1 }), {
        maxResources: 1,
        reuseResources: true,
        closeResource: (resource) => {
          log.push(`resource ${resource.id} closed`);
        },
      });
      const operation = gatedWork('operation', log);
      const execution = guard.execute(operation.work);

      const stopping = guard.stop();
      await flushPendingCallbacks();
      operation.finish();
      await stopping;
      await execution;

      assert.deepStrictEqual(log, [
        'operation started',
        'operation finished',
        'resource 1 closed',
      ]);
    });

    it('stops and clears queue on stop with force', async () => {
      const guard = guardBoundedAccess(() => ({ id: 1 }), {
        maxResources: 1,
        reuseResources: false,
      });

      await guard.stop({ force: true });

      await assert.rejects(
        () => guard.execute(() => Promise.resolve(1)),
        /TaskProcessor has been stopped/,
      );
    });

    it('stops only after the running operation finished when stopping without force', async () => {
      const guard = guardBoundedAccess(() => ({ id: 1 }), {
        maxResources: 1,
        reuseResources: true,
      });
      const log: string[] = [];
      const operation = gatedWork('operation', log);
      const execution = guard.execute(operation.work);

      const stopping = guard.stop().then(() => log.push('stopped'));
      await flushPendingCallbacks();
      operation.finish();
      await stopping;
      await execution;

      assert.deepStrictEqual(log, [
        'operation started',
        'operation finished',
        'stopped',
      ]);
    });

    it('lets callers wait until every requested bounded operation finished', async () => {
      const guard = guardBoundedAccess(() => ({ id: 1 }), {
        maxResources: 1,
      });
      const log: string[] = [];
      const first = gatedWork('first', log);
      const executions = [
        guard.execute(first.work),
        guard.execute(() => {
          log.push('second ran');
          return Promise.resolve();
        }),
      ];

      const loggedAtEnd = guard.waitForEndOfProcessing().then(() => [...log]);
      first.finish();

      assert.deepStrictEqual(await loggedAtEnd, [
        'first started',
        'first finished',
        'second ran',
      ]);
      await Promise.all(executions);
    });

    it('aborts active operation context on force stop', async () => {
      const guard = guardBoundedAccess(() => ({ id: 1 }), {
        maxResources: 1,
        reuseResources: true,
      });

      let markOperationStarted: () => void = () => {};
      const operationStarted = new Promise<void>((resolve) => {
        markOperationStarted = resolve;
      });
      const operationPromise = guard.execute(
        (_resource, { abort: { signal } }) => {
          return new Promise((_resolve, reject) => {
            markOperationStarted();
            signal.addEventListener('abort', () => {
              reject(
                signal.reason instanceof Error
                  ? signal.reason
                  : new Error(String(signal.reason)),
              );
            });
          });
        },
      );

      await operationStarted;
      await guard.stop({ force: true });

      await assert.rejects(operationPromise, /TaskProcessor has been stopped/);
    });

    it('rejects operation when its signal is already aborted', async () => {
      const guard = guardBoundedAccess(() => ({ id: 1 }), {
        maxResources: 1,
        reuseResources: true,
      });
      const abortController = new AbortController();
      abortController.abort(new Error('bounded aborted'));

      await assert.rejects(
        () =>
          guard.execute(() => Promise.resolve(1), {
            abort: { signal: abortController.signal },
          }),
        /bounded aborted/,
      );
    });

    it('frees the slot when caller aborts acquire while resource is still being created', async () => {
      const slowResources = [
        Promise.withResolvers<{ id: number }>(),
        Promise.withResolvers<{ id: number }>(),
      ];
      const resourceRequested = [
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
      ];
      let requestedResources = 0;
      const guard = guardBoundedAccess(
        () => {
          const index = requestedResources++;
          if (index >= slowResources.length) return { id: index + 1 };

          resourceRequested[index]!.resolve();
          return slowResources[index]!.promise;
        },
        { maxResources: 2 },
      );

      for (const index of [0, 1]) {
        const abortController = new AbortController();
        const acquisition = guard.acquire({
          abort: { signal: abortController.signal },
        });
        await resourceRequested[index]!.promise;

        abortController.abort(new Error('caller gave up'));
        await assert.rejects(acquisition, /caller gave up/);

        slowResources[index]!.resolve({ id: index + 1 });
      }

      const thirdResource = await guard.acquire();
      await guard.stop({ force: true });

      assert.deepStrictEqual(thirdResource, { id: 3 });
    });
  });

  describe('guardInitializedOnce', () => {
    it('initializes once for callers that ask while the initialization still runs', async () => {
      let initCount = 0;
      const initialization = gatedWork('initialization', []);
      const guard = guardInitializedOnce(async () => {
        initCount++;
        await initialization.work();
        return `init-${initCount}`;
      });

      const callers = [
        guard.ensureInitialized(),
        guard.ensureInitialized(),
        guard.ensureInitialized(),
      ];
      await initialization.started;
      initialization.finish();
      const results = await Promise.all(callers);

      assert.strictEqual(initCount, 1, 'Should initialize only once');
      assert.deepStrictEqual(
        results,
        ['init-1', 'init-1', 'init-1'],
        'All calls should return the same result',
      );
    });

    it('retries on failure', async () => {
      let attempts = 0;
      const guard = guardInitializedOnce(
        () => {
          attempts++;
          if (attempts < 3) {
            throw new Error('Not ready yet');
          }
          return Promise.resolve(`success-${attempts}`);
        },
        { maxRetries: 5 },
      );

      const result = await guard.ensureInitialized();
      assert.strictEqual(attempts, 3, 'Should retry until success');
      assert.strictEqual(
        result,
        'success-3',
        'Should return result from successful attempt',
      );
    });

    it('throws after max retries exceeded', async () => {
      let attempts = 0;
      const guard = guardInitializedOnce(
        async () => {
          attempts++;
          return Promise.reject(new Error('Always fails'));
        },
        { maxRetries: 2 },
      );

      await assert.rejects(() => guard.ensureInitialized(), /Always fails/);
      assert.strictEqual(attempts, 3, 'Should attempt maxRetries + 1 times');
    });

    it('allows reset to reinitialize', async () => {
      let initCount = 0;
      const guard = guardInitializedOnce(() => {
        initCount++;
        return Promise.resolve(`value-${initCount}`);
      });

      const first = await guard.ensureInitialized();
      assert.strictEqual(initCount, 1);
      assert.strictEqual(first, 'value-1');

      guard.reset();
      const second = await guard.ensureInitialized();
      assert.strictEqual(initCount, 2, 'Should reinitialize after reset');
      assert.strictEqual(
        second,
        'value-2',
        'Should return new value after reset',
      );
    });

    it('stops and prevents new initialization after stop', async () => {
      const guard = guardInitializedOnce(() => {
        return Promise.resolve('initialized');
      });

      await guard.stop({ force: true });

      await assert.rejects(
        () => guard.ensureInitialized(),
        /TaskProcessor has been stopped/,
      );
    });

    it('rejects initialization when its signal is already aborted', async () => {
      const guard = guardInitializedOnce(() => Promise.resolve('initialized'));
      const abortController = new AbortController();
      abortController.abort(new Error('initialization aborted'));

      await assert.rejects(
        () =>
          guard.ensureInitialized({
            abort: { signal: abortController.signal },
          }),
        /initialization aborted/,
      );
    });

    it('lets one-time initialization observe caller abort while setup is running', async () => {
      const abortController = new AbortController();
      const initializationStarted = asyncAwaiter();
      let observedSignal: AbortSignal | undefined;
      const guard = guardInitializedOnce(async ({ abort }) => {
        observedSignal = abort.signal;
        initializationStarted.resolve();
        await new Promise<void>((resolve) => {
          abort.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        return 'initialized';
      });

      const initialization = guard.ensureInitialized({
        abort: { signal: abortController.signal },
      });

      await initializationStarted.wait;
      abortController.abort(new Error('stop initialization'));

      await assert.rejects(initialization, /stop initialization/);
      assert.strictEqual(observedSignal?.aborted, true);
    });
  });

  describe('observability option', () => {
    it('every guard runs its operations when given an observability option', async () => {
      const observability = { logger: noopLogger };

      const exclusive = guardExclusiveAccess({ observability });
      const concurrent = guardConcurrentAccess({ observability });
      const bounded = guardBoundedAccess(() => 'resource', {
        maxResources: 1,
        observability,
      });
      const initialized = guardInitializedOnce(() => Promise.resolve(42), {
        observability,
      });

      assert.strictEqual(
        await exclusive.execute(() => Promise.resolve('exclusive')),
        'exclusive',
      );
      assert.strictEqual(
        await concurrent.execute(() => Promise.resolve('concurrent')),
        'concurrent',
      );
      assert.strictEqual(
        await bounded.execute((resource) => Promise.resolve(resource)),
        'resource',
      );
      assert.strictEqual(await initialized.ensureInitialized(), 42);

      await Promise.all([
        exclusive.stop(),
        concurrent.stop(),
        bounded.stop(),
        initialized.stop(),
      ]);
    });
  });
});
