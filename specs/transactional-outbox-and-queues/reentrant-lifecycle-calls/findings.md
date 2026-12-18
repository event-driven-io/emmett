# Findings: calling stop, close or start from inside a component's own stop or close hook

Question: a component runs a user hook or event listener as part of its own stop or close. Inside that hook, the user calls the same component's `close()`, `stop()` or `start()` and awaits it. If close waits for the hook and the hook waits for close, the call waits on itself. What do established libraries do?

Method: docs first, then source, then a small experiment against the released package when the source left the behaviour open. Every experiment script and its printed output is saved under `raw/experiment_*`. Experiments ran on 2026-12-17 with Node v24.12.0, .NET SDK 10.0.103 and OpenJDK 25.0.5.1. Redis 7, PostgreSQL 17 and Kafka 3.9.1 ran in Docker for the queue libraries.

"Inferred" marks a conclusion I drew from code without running it.

The behaviour of each library follows from one question: does the library await the hook's promise before its own close finishes?

- If it does (Fastify, NestJS 12), the hook that awaits close waits for itself.
- If it does not (Node.js events, BullMQ, pg-boss, Graphile Worker, KafkaJS, .NET cancellation callbacks), the nested call cannot wait for itself. What it gets back varies by library.

## Local precedent: Dumbo's SQLite singleton pool

Sources: `raw/dumbo_src_storage_sqlite_sqlite3_pool_singletonPool.ts`, `raw/dumbo_src_storage_sqlite_sqlite3_pool_dualPool.ts`, `raw/dumbo_src_storage_sqlite_sqlite3_pool_singletonPool.unit.spec.ts`, `raw/dumbo_src_storage_sqlite_sqlite3_pool_poolReentrancy.int.spec.ts`, `raw/dumbo_src_core_taskProcessing_*.ts`, `raw/emmett_src_taskProcessing_*.ts`.

Dumbo solves a different self-wait than this question: a nested `withConnection` or `withTransaction` call, not a nested close. The problem has the same shape. The pool admits one writer at a time, so a nested call that queued behind the running one would wait for itself.

What it does:

1. The writer queue is `guardExclusiveAccess`, a task processor with `maxActiveTasks: 1`. Dumbo imports it from its own `src/packages/dumbo/src/core/taskProcessing/executionGuards.ts`, not from Emmett. That file is a copy of Emmett's `guardExclusiveAccess`. The difference: the Dumbo copy takes a `logger` option, and Emmett's takes `observability` and `scheduler`.
2. `createSQLiteConnectionContext()` builds an `AsyncLocalStorage` that holds the connection now in use:

   ```ts
   if (typeof process === 'undefined') return undefined;
   const asyncHooks = process.getBuiltinModule?.('node:async_hooks');
   if (!asyncHooks) return undefined;
   const context = new asyncHooks.AsyncLocalStorage<SQLiteActiveConnection<SQLiteConnectionType>>();
   ```

3. `withConnection` and `withTransaction` run the user's handler inside `connectionContext.run({ connection }, ...)`. The connection that `withConnection` hands out has its `withTransaction` wrapped too (`transactionAwareConnection`), so a transaction opened on it also runs inside the context.
4. Each entry point first checks `activeConnection()`. If a connection is active in the current async context, the pool uses that connection and skips the writer queue: `if (connection) { return inner.withConnection((_connection, context) => handle(connection, context), options); }`. Only a call with no active connection goes through `writerGuard.execute(...)`.
5. The same check routes reads. Outside a connection, `execute.query`, `execute.batchQuery` and `execute.explain` go to the inner pool (and in the dual pool, readonly calls go to the reader pool). Inside a connection, they run on the active connection: `hasActiveConnection() ? writerPool.execute.query(...) : readerPool.execute.query(...)`.
6. `close()` is not context-aware: `await writerGuard.stop(closeOptions); await inner.close(closeOptions);`. With no `closeDeadline`, the task processor's `stop()` waits for the active task (`await waitForEndOfProcessing()`). So `pool.close()` called and awaited from inside a `withConnection` handler would wait for the handler that is waiting for it. Inferred: no test covers this.
7. A second `stop()` on the task processor returns at once and does not wait for the first one: `if (stopped) return;`. Emmett's `taskProcessor.ts` has the same line.

Runtimes:

- The detection works only where `process.getBuiltinModule` exists and returns `node:async_hooks`. Node.js added `process.getBuiltinModule` in v22.3.0 and v20.16.0 (`raw/nodejs_docs_v24.12.0_api_process.md`). I did not check Bun or Deno.
- Where `process` is missing (for example a browser or a worker without a `process` global) or `getBuiltinModule` is missing (Node older than 20.16), `connectionContext` is `undefined`. Then `activeConnection()` always returns `undefined` and every writer call goes through the queue. A nested call then queues behind its caller. It stays queued until `maxTaskIdleTime` runs out (default `DEFAULT_SQLITE_MAX_TASK_IDLE_TIME_MS = 30_000`), and then rejects with `DumboError('Task was not started within the maximum waiting time')`. Inferred from `taskProcessor.ts` `rejectExpiredQueuedTasks`.
- A caller can pass its own `connectionContext` in the options, which replaces the default.

Tests:

- `singletonPool.unit.spec.ts`, `describe('reentrancy')`: "lets withConnection nest inside withConnection", "lets withConnection nest inside withTransaction", "lets withTransaction nest inside withConnection". Each test races the nested call against a 500 ms deadline and expects the inner result, not `'timed out'`.
- `poolReentrancy.int.spec.ts` runs against both the in-memory singleton pool and the file-backed dual pool. Three tests cover the same three nestings with real SQL. A fourth, "preserves the waiting transaction caller context before and after a nested query", checks that a caller's own `AsyncLocalStorage` value survives waiting in the writer queue.
- The behaviour came in with Pongo commit `dd4a92a6` (2026-07-21), "Fixed issue with the sqlite3 transactions scopes reentrancy causing potentially deadlocks in inner scope".

## Fastify (5.12.9, avvio 9.3.1)

1. Calling and awaiting `fastify.close()` inside an `onClose` or `preClose` hook hangs. Nothing in the docs supports it or forbids it.
2. How it happens: avvio runs close work through one queue with concurrency 1: `this._closeQ = fastq(this, closeWithCbOrNextTick, 1)`. `onClose` handlers are unshifted into it, and `close()` pushes its own callback to the end: `this._closeQ.push(func)` (`raw/avvio_src_index.js`). For async handlers, the queue moves on only when the promise settles: `promise.then(() => process.nextTick(cb), (e) => process.nextTick(cb, e))`. The avvio README says so: "If the callback returns a Promise, the next `onClose()` callback and the `close()` callback wait until the Promise resolves or rejects." Fastify runs `preClose` hooks inside its own first `onClose` handler (`raw/fastify_src_fastify.js`, `hookRunnerApplication('preClose', ...)`), so `preClose` behaves the same way. There is no closing flag and no in-flight promise to return: each `close()` adds a new callback to the queue.
3. Experiment (`raw/experiment_fastify-5.12.9_*.cjs`):
   - Awaited close inside `onClose`: "nested close inside onClose: timed out after 1000 ms".
   - Awaited close inside `preClose`: "nested close inside preClose: timed out after 1000 ms".
   - The outer close resolved only after the test's deadline released the hook.
   - With no deadline, the output was "onClose runs, awaiting app.close()" and then "event loop empty, outer close still pending, process exits". Node exits once nothing else keeps the event loop alive, with both promises pending.
   - Calling close without awaiting it inside the hook works. Both promises resolve.
4. Issues: none found about a nested close. Avvio issue #57, "Should it be possible to call `close` more than once?" (`raw/avvio_issue_57_close-more-than-once.md`), has a maintainer comment: "I'm 👎 . It should error on the second time (in the callback, reject in the promise)." Today a second sequential close resolves (see the earlier experiment in `../stop-and-close-step-failures/raw/experiment_fastify-5.12.9_close-hook-errors.cjs`).

## NestJS (12.7.2, compared with 11.1.14)

1. In 12.7.2, calling and awaiting `app.close()` inside `onModuleDestroy`, `beforeApplicationShutdown` or `onApplicationShutdown` hangs. In 11.1.14, the same call starts the whole shutdown sequence again from inside the hook, which recurses. Neither is documented. The lifecycle docs describe hooks as triggered by `app.close()` or a signal, and say nothing about calling `close()` from a hook.
2. How:
   - 12.7.2 returns the in-flight shutdown promise to every caller (`raw/nestjs_pkg-12.7.2_nest-application-context.js`): `this.shutdownPromise ??= this.runShutdownSequence(signal).finally(() => { this.shutdownPromise = undefined; }); return this.shutdownPromise;`. The comment explains the intent: "Callers that arrive while a shutdown is already in flight - a process signal delivered during an explicit `close()`, or the other way round - await the very same promise instead of starting a second, concurrent teardown."
   - The sequence awaits every hook (`callAppShutdownHook` uses `await Promise.allSettled(callOperator(...))`), so a hook that awaits the shared promise waits for itself.
   - 11.1.14 has no guard (`raw/nestjs_pkg-11.1.14_nest-application-context.js`): `async close(signal) { await this.initializationPromise; await this.callDestroyHook(); await this.callBeforeShutdownHook(signal); await this.dispose(); await this.callShutdownHook(signal); ... }`.
3. Experiment (`raw/experiment_nestjs_nest-reentrant-close.mjs`):
   - 12.7.2, all three hooks: "nested close inside onApplicationShutdown: timed out after 1000 ms", and the hook ran once.
   - 12.7.2 without awaiting: the outer close resolves and the hook runs once.
   - 11.1.14: the hook ran again for each nested call, "hook call #1 … #4", until the script's own guard stopped it. This happens with or without `await`.
4. Issues and PRs:
   - Issue #16439, "NestApplicationContext.close() is not idempotent — lifecycle hooks execute multiple times on concurrent calls", reported against 11.1.14. A maintainer replied "Why would you call `close()` twice?", and later: "The only reason is that when you have a hybrid application with multiple microservices, close() would implicitly be called several times, hence, the need for an extra check."
   - PR #17625 made `shutdownPromise` the shared promise. PR #18021 kept it and fixed a signal that arrived during `close()`.
   - None of them mention a call from inside a hook (`raw/nestjs_issue_16439_*`, `raw/nestjs_pr_17625_*`, `raw/nestjs_pr_18021_*`).

## .NET Generic Host (Microsoft.Extensions.Hosting 10.0.16)

1. `StopApplication()` from inside an `ApplicationStopping` callback, or from inside `IHostedService.StopAsync`, is a no-op. It returns at once. Awaiting `host.StopAsync()` from inside `IHostedService.StopAsync` runs the whole stop sequence again, which recurses. None of this is documented as forbidden. The docs present `StopApplication()` as the way for app code to ask the host to stop.
2. How:
   - `StopApplication()` takes a lock and cancels a token (`raw/dotnet-runtime_src_Microsoft.Extensions.Hosting_Internal_ApplicationLifetime.cs`): "Lock on CTS to synchronize multiple calls to StopApplication. This guarantees that the first call to StopApplication and its callbacks run to completion before subsequent calls to StopApplication, which will no-op since the first call already requested cancellation, get a chance to execute." The C# `lock` can be re-entered on the same thread, and the `CancellationTokenSource.Cancel` docs say: "Subsequent calls to Cancel won't execute the same callback again unless reregistered." So a nested call on the same thread passes the lock and does nothing.
   - The callbacks are synchronous cancellation-token registrations. An `async` lambda registered there runs as fire-and-forget, so the host never waits for its promise (inferred from the `Action` signature, and shown in the experiment).
   - `Host.StopAsync` has no in-flight guard (`raw/dotnet-runtime_src_Microsoft.Extensions.Hosting_Internal_Host.cs`). Each call runs `StoppingAsync`, `StopApplication()`, every `IHostedService.StopAsync`, `StoppedAsync`, `NotifyStopped()` and `_hostLifetime.StopAsync`.
3. Experiment (`raw/experiment_dotnet-hosting_Program.cs`):
   - "StopApplication inside ApplicationStopping callback": "nested StopApplication() returned", and the outer `StopAsync` completed.
   - "StopApplication inside IHostedService.StopAsync": the same.
   - "await host.StopAsync() inside IHostedService.StopAsync": "hosted StopAsync call #1 … #4" until the script's guard stopped it. Each nested `StopAsync` then completed.
   - "await host.StopAsync() inside ApplicationStopping callback (async void)": the nested call completed, and the callback ran once.
   - "host.StopAsync().Wait() inside ApplicationStopping callback": the nested stop ran the hosted service's `StopAsync` (#1). The outer stop then ran it again (#2).
   - No case hung.
4. Issues: none found on a nested `StopAsync`. A related self-wait is dotnet/extensions#1363, "Hang when calling start/stop on IHost" (`raw/dotnet-extensions_issue_1363_hang-start-stop.md`). `ConsoleLifetime.OnProcessExit` called `StopApplication()` and then blocked on `_shutdownBlock.WaitOne()`, which is released only in `Dispose`. A maintainer noted: "It's not actually unblocked until Dispose."

## Spring Framework (spring-context 7.1.1)

1. `context.close()` called from inside `@PreDestroy`, from a `ContextClosedEvent` listener, or from `SmartLifecycle.stop()` returns at once without closing anything. It does not hang and does not throw. A `close()` from another thread during a close also returns early, after about 100 ms, without waiting for the first close to finish. Nothing in the docs mentions this case.
2. How (`raw/spring_src_AbstractApplicationContext.java`):
   - `close()` first calls `tryLockForShutdown()` on `startupShutdownLock = new ReentrantLock()`. The lock is re-entrant, so the same thread gets it again.
   - `doClose()` then does nothing unless `this.active.get() && this.closed.compareAndSet(false, true)`. The flag `closed` was set at the start of the first close, so the nested call skips the body.
   - A second thread loops on `tryLock(100, TimeUnit.MILLISECONDS)` and gives up when it sees `!this.active.get() || this.closed.get()`.
   - The same loop holds a deadlock guard for user code that calls `System.exit` during startup or shutdown. `isStartupShutdownThreadStuck()` checks whether the thread holding the lock is `WAITING`, interrupts it, and if it is still waiting, treats it as "very likely a System.exit call" and backs out.
3. Experiment (`raw/experiment_spring-7.1.1_Exp.java`):
   - "close() inside @PreDestroy": "nested close() returned; isActive=true", and the outer close then finished with `isActive=false`.
   - "close() inside ContextClosedEvent listener" and "close() inside SmartLifecycle.stop": the same.
   - "close() on another thread, joined from @PreDestroy": "other-thread close() returned; isActive=true", and the outer close took 102 ms.
   - `start()` inside `@PreDestroy` or inside a `ContextClosedEvent` listener returned without error. I did not check what it restarted.
4. Issues: spring-framework #31811 ("Avoid potential refresh deadlock with AbstractApplicationContext#registerShutdownHook") and #36260 ("Deadlock might occur when calling `System.exit` on startup (against multiple shutdown hooks)"). In #36260 the reporter wrote: "Blocking the `exit()` command led to a running application that was neither responsive neither shutting down." The maintainer's fix: "I'm going for a `tryLock` arrangement that repeatedly checks the stuck status on close while trying to acquire the `startupShutdownLock`." (`raw/spring_issue_*`)

## Node.js core (`net.Server` / `http.Server`, v24.12.0)

1. Calling `server.close()` inside a `'close'` listener does not hang, but it makes the server emit `'close'` again. With an `on('close')` listener that calls close every time, this loops without end. With a callback, or through the promisified form, the nested close fails with `ERR_SERVER_NOT_RUNNING`. This is documented: "The optional `callback` will be called once the `'close'` event occurs. Unlike that event, it will be called with an `Error` as its only argument if the server was not open when it was closed." (`raw/nodejs_docs_v24.12.0_api_net.md`)
2. How (`raw/nodejs_src_v24.12.0_lib_net.js`):
   - `Server.prototype.close` registers the callback as `this.once('close', ...)`. When the handle is already gone, it registers `cb(new ERR_SERVER_NOT_RUNNING())` instead.
   - It then calls `this._emitCloseIfDrained()`. With no handle and no connections, that function schedules `self.emit('close')` on the next tick, so every close call on a closed server emits `'close'` once more.
   - EventEmitter does not await listeners, so the server never waits for the listener.
   - `net.Server[Symbol.asyncDispose]` returns early when `!this._handle`. `http.Server[Symbol.asyncDispose]` has no such check: `await promisify(this.close).call(this)` (`raw/nodejs_src_v24.12.0_lib__http_server.js`).
3. Experiment (`raw/experiment_nodejs-24.12.0_server-close-in-close.cjs`), for both net and http:
   - `server.close()` inside `'close'`: "'close' emitted (#1) … (#4)" until the script removed its listener.
   - `await promisify(server.close)` inside `'close'`: the same repeated emits, and each nested close was "rejected: ERR_SERVER_NOT_RUNNING".
   - `await server[Symbol.asyncDispose]()`: net resolved once with no extra emit. http re-emitted `'close'` and rejected with `ERR_SERVER_NOT_RUNNING`.
4. Issues: none found for this case.

## BullMQ (6.7.15)

1. `worker.close()` inside a `'closed'` listener returns the in-flight close promise, which resolves. Inside a `'closing'` listener, it starts a second full close. `worker.run()` inside `'closed'` resolves at once and does nothing. None of this is documented.
2. How (`raw/bullmq_src_classes_worker.ts`, `raw/bullmq_pkg-6.7.15_dist_cjs_classes_worker.js`):
   - `close()` begins with `if (this.closing) { return this.closing; }` and then assigns `this.closing = (async () => { await this.trace(..., async span => { this.emit('closing', 'closing queue'); ... this.closed = true; this.emit('closed'); }) })()`.
   - `trace` calls the callback directly when telemetry is off: `if (!telemetry) { return callback(); }` (`raw/bullmq_src_utils_index.ts`). So `'closing'` is emitted synchronously before `this.closing` is assigned, and a listener that calls `close()` at that point does not see the guard. Inferred from the code, then confirmed by the experiment.
   - Listeners are plain EventEmitter calls, wrapped so a throwing listener becomes an `'error'` event, and they are not awaited.
   - `run()` returns early: `if (this.closing || this.paused) { return; }`.
3. Experiment (`raw/experiment_bullmq-6.7.15_close-in-listener.cjs`):
   - `'closed'` listener: "nested close inside 'closed': resolved", with closing emits 1 and closed emits 1.
   - `'closing'` listener: "'closing' listener #2", with closing emits 2 and closed emits 2, so the close sequence ran twice.
   - `run()` in `'closed'`: "nested run inside 'closed': resolved".
4. Issues: none found for this case. The close issues I found are about Redis being unreachable (#4656, #2237).

## pg-boss (12.42.2)

1. `boss.stop()` inside a `'stopped'` listener returns the in-flight stop promise, which resolves. `boss.start()` inside `'stopped'` waits for the stop to settle and then starts the instance again. Neither is documented. The events doc says only: "Emitted after `stop()`, once every worker has finished its work and maintenance has shut down."
2. How (`raw/pg-boss_src_index.ts`):
   - `stop()` returns `this.#stoppingPromise` while a stop is in flight. That promise is cleared in `finally` only after `#doStop` returns.
   - `#doStop` sets `#stopped = true` and `#started = false` and then emits synchronously: `this.emit(events.stopped)`. A listener that calls `stop()` therefore gets the same promise. The emit does not wait for the listener, so the promise settles right after the emit returns.
   - `start()` begins with `if (this.#stoppingPromise) { await this.#stoppingPromise.catch(() => {}) }` and then proceeds, because `#started` is already false.
3. Experiment (`raw/experiment_pg-boss-12.42.2_stop-in-stopped.mjs`):
   - "nested stop inside 'stopped': resolved", with one `'stopped'` emit.
   - "nested start inside 'stopped': resolved". The cleanup `stop()` afterwards emitted `'stopped'` a second time, which shows the instance had really restarted.
4. Issues: none found for this case.

## Graphile Worker (0.18.1)

1. `runner.stop()` inside a `'stop'`, `'pool:gracefulShutdown'` or `'pool:release'` listener rejects with `Error("Runner is already stopped")`. The docs say nothing about the case. `library/run.md` says only that `stop()` "stops the runner from accepting new jobs, and returns a promise that resolves when all the in progress tasks (if any) are complete."
2. How (`raw/graphile-worker_src_runner.ts`): `stop` sets `running = false` before it emits. `if (running) { running = false; ... promises.push((async () => void safeEmit(ctx, "stop", { ctx }))()); ... } else { return Promise.reject(new Error("Runner is already stopped")); }`. `safeEmit` catches and logs listener errors and does not await listeners (`raw/graphile-worker_src_lib.ts`). There is no in-flight promise to share, and no restart: a new runner comes from a new `run()`.
3. Experiment (`raw/experiment_graphile-worker-0.18.1_stop-in-stop-event.cjs`): all three events gave "rejected: Runner is already stopped", and each outer stop resolved.
4. Issues: none found for this case.

## KafkaJS (2.2.4)

1. `consumer.disconnect()` or `consumer.stop()` inside a `consumer.events.STOP` listener resolves. `consumer.run()` inside `STOP` starts the consumer again. A nested `disconnect()` during an outer `disconnect()` disconnects the cluster twice. Calling `consumer.stop()` from inside `eachBatch` or `eachMessage` hangs, and that case has an open issue (#1168). None of these are documented.
2. How:
   - `stop` is wrapped in `sharedPromiseTo` (`raw/kafkajs_src_utils_sharedPromiseTo.js`): "Function that may invoke asyncFunction if there is not a currently executing invocation. Returns promise from the currently executing invocation."
   - Inside `stop`, `STOP` is emitted synchronously after `runner.stop()`: `runner = null; consumerGroup = null; instrumentationEmitter.emit(STOP)` (`raw/kafkajs_src_consumer_index.js`). A listener that calls `stop()` or `disconnect()` gets the shared promise.
   - Listeners are not awaited: `Promise.resolve(listener(event)).catch(e => { logger.error(...) })`.
   - `disconnect()` has no guard of its own: `await stop(); await cluster.disconnect(); instrumentationEmitter.emit(DISCONNECT)`.
   - The `eachBatch` hang has the same shape as this question. `runner.stop()` waits for the running batch, and the batch waits for `stop()`.
3. Experiment (`raw/experiment_kafkajs-2.2.4_disconnect-in-stop.cjs`):
   - "disconnect -> disconnect in STOP": both resolved, "STOP emits: 1, DISCONNECT emits: 2".
   - "stop -> disconnect" and "stop -> stop": both calls resolved, with one STOP emit.
   - "stop -> run in STOP": `run` resolved, and the cleanup `disconnect()` later emitted STOP #2.
4. Issues: tulios/kafkajs#1168, "Calling consumer.stop inside eachBatch will hang the process" (open, `raw/kafkajs_issue_1168_stop-inside-eachBatch-hangs.md`). The reporter: "`await consumer.stop(); // It will hang here forever.`" A commenter gave the cause: "the runner on stop will check if anything pending under `eachBatch` and `eachMessage` this cause it to wait and hence they wait for each other and never stop." The workarounds offered were not to await (`consumer.stop().catch(...)`) or to defer the call (`setTimeout(() => {consumer.stop()}, 1)`).

## Covered and skipped

Covered: Fastify, NestJS, .NET Generic Host, Spring, Node.js core, BullMQ, pg-boss, Graphile Worker, KafkaJS, and Dumbo's SQLite pool as the local precedent. None was skipped.

Not found: no library has a test or doc for a close called from inside its own close hook. The only hang reports I found are about neighbouring cases: KafkaJS #1168 (stop inside the message handler), dotnet/extensions#1363 and Spring #31811/#36260 (shutdown waiting on a thread that waits for shutdown).

## Summary

No library detects a nested lifecycle call with `AsyncLocalStorage` or a "running hooks" flag. Dumbo's pool is the only place in this set that uses `AsyncLocalStorage` this way, and it does it for nested connection calls, not for close.

What happens depends on whether the library awaits its hooks:

- Libraries that await the hook's promise before their close can finish hang when the hook awaits close. Fastify queues the nested close behind the running hook. NestJS 12 hands back the shared shutdown promise that is waiting for the hook. NestJS 11 had no guard, so the nested call ran the whole shutdown again and recursed.
- Libraries that fire listeners without awaiting them cannot deadlock. They differ in what the nested call gets:
  - the in-flight promise, which resolves soon after: BullMQ `'closed'`, pg-boss, KafkaJS;
  - a fresh full run of the sequence: BullMQ `'closing'`, which fires before the guard is set; .NET `Host.StopAsync`; NestJS 11;
  - a rejection: Graphile Worker, "Runner is already stopped"; Node.js, `ERR_SERVER_NOT_RUNNING`;
  - an immediate return that does not wait: Spring's `closed` flag, .NET `StopApplication()`, Dumbo's task processor `stop()`.
- A nested `start()` restarted the component in pg-boss and KafkaJS. It returned without starting anything in BullMQ. Graphile Worker has no restart.
- Shared in-flight promises (NestJS 12, BullMQ, pg-boss, KafkaJS) were added so that concurrent callers would not run the teardown twice. Inside a hook that the library awaits (NestJS 12), the same promise makes a nested awaited call wait for itself.
- Where users hit the self-wait (KafkaJS #1168), the advice was not to await the nested call, or to defer it with `setTimeout`.
