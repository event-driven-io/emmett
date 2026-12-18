# Findings: what libraries do when one stop or close step fails

Checked on 2026-12-17.

Question: when a component's stop or close runs several steps (stop workers, release locks, close connections, run user stop/close hooks or event listeners) and one step fails, what do established libraries do? For each library:

1. Do the other steps still run?
2. How is the failure reported?
3. What happens to an error thrown by a user hook or listener during stop/close?
4. Is a later start or restart blocked (only where the library supports restart)?

Versions: pg-boss 12.42.2 (`master`), Graphile Worker 0.18.1 (`main`), River 0.51.2 (`master` at 918d086112), Oban 2.24.x (`main` at d1262f0685), Wolverine 7.2.0 (`main` at cd50f1345a), Fastify 5.12.10 (`main`; experiment run on the locally installed 5.12.9 with avvio 9.3.1), avvio `main` (10.0.0), NestJS 12.7.2 (`master`, checked against the published package), KafkaJS 2.2.4 (`master`), BullMQ 6.7.15 (`master`), close-with-grace 2.5.0, @godaddy/terminus 4.12.1, .NET `dotnet/runtime` `main` at d88efacf93, Spring Framework `main` at 2bc23c599d, Erlang/OTP `master`, `beam-telemetry/telemetry` `main`.

Every source and doc page used is in `raw/`. File names follow the upstream path, for example `raw/pg-boss_src_index.ts` is `src/index.ts` in `timgit/pg-boss`. Claims name the function, not the line. "Inferred" marks anything I read from the code path but did not see stated in docs or confirmed by a test.

Prior research: `../queue-claim-and-settle-errors/findings.md` covers fetch and settle errors only. It says nothing about stop steps. Its `raw/` copies of pg-boss, Graphile Worker, River and Oban sources were reused and copied here.

## 1. Database-backed queues

### 1.1 pg-boss

Steps of `stop()` (`src/index.ts`, `#doStop`): notifier, manager (workers), timekeeper, boss (maintenance), navigator, BAM commands, then `shutdown`: `manager.failWip()`, `manager.settleCleanups()`, registrar, clock detach, pool close, set stopped, emit `stopped`.

1. Other steps after a failure: mixed.
   - The top-level steps are plain sequential `await`s with no per-step `catch`. A throw from one skips the rest: `await this.#notifier.stop(); await this.#manager.stop(); await this.#timekeeper.stop(); ...` inside a `try { ... } finally { clearTimeout(bamTimer) }`. The `finally` only clears a timer (inferred: a failing step skips the pool close and the `stopped` event).
   - Inside some steps every item is reached. `Manager.stop` (`src/manager.ts`) stops queues with `await Promise.allSettled([...names].map(name => this.offWork(name, { wait: false })))`. `Manager.failWip` fails each worker's active jobs in its own `try/catch`; the comment: "Last step of a shutdown: closing the pool, marking the instance stopped, and emitting `stopped` all wait on this, so every worker has to be reached even when one of them cannot be failed." and "Its own failure is reported rather than thrown: the remaining workers still have to be aborted."
2. Reporting: a failed top-level step rejects `stop()` at once with that error (inferred from the code). A failed per-worker fail inside `failWip` is emitted as an `error` event, not thrown. Docs (`docs/api/ops.md`, `stop` > `close`): "If the close rejects, the pool stays as the driver leaves it. A further `stop()` has nothing to retry. So treat a `stop()` that throws as terminal for that instance, and don't call it again."
3. User listeners: the `error` emit inside `failWip` is wrapped in an empty `catch`, with the comment: "An `error` event nobody listens for throws ERR_UNHANDLED_ERROR straight back out of emit(). [...] Reporting the failure matters less than reaching the workers after this one, the pool close, and the `stopped` event." The final `this.emit(events.stopped)` is not wrapped, so a listener that throws there would reject `stop()` after all steps are done (inferred). pg-boss has no stop hooks besides events.
4. Restart: `start()` waits for an in-flight stop and ignores its result: `if (this.#stoppingPromise) { await this.#stoppingPromise.catch(() => {}) }`. But `#started` is set back to `false` only at the end of `shutdown`. So after a stop that threw before that point, `start()` hits `if (this.#started) { return this }` and does nothing (inferred). The docs say to treat the instance as finished after a `stop()` that throws.

Sources: https://github.com/timgit/pg-boss/blob/master/src/index.ts (`start`, `stop`, `#doStop`), https://github.com/timgit/pg-boss/blob/master/src/manager.ts (`stop`, `failWip`), https://github.com/timgit/pg-boss/blob/master/docs/api/ops.md, https://github.com/timgit/pg-boss/blob/master/docs/api/events.md.

### 1.2 Graphile Worker

Worker pool shutdown (`src/main.ts`): `gracefulShutdown` runs `deactivate()` (release the local queue, then `onDeactivate`) and releases every worker. Then it fails the jobs of workers that did not release, and `terminate()` releases the complete/fail batchers and runs `onTerminate`. The runner (`src/runner.ts`, `stop`) emits `stop`, releases cron, shuts down the worker pool, then runs the releasers (pool and the like).

1. Other steps after a failure: yes, inside the pool. Each step catches, logs and moves on, and the errors are thrown together at the end:
   - `deactivate`: "Log but continue regardless" after the local queue release fails, and "Note: this runs regardless of success of the above" before `onDeactivate`. Then `throw new AggregateError(errors, "Errors occurred whilst deactivating queue")`.
   - `gracefulShutdown`: `await Promise.allSettled([deactivatePromise, ...workerPromises])`, then one error is rethrown as is, or several as `new AggregateError(gracefulShutdownErrors, "Errors occurred whilst shutting down worker")`. A failed graceful shutdown starts `forcefulShutdown` and then rethrows: `return Promise.resolve(forcefulPromise).then(() => { throw e; })`.
   - `terminate`: `Promise.allSettled` over both batcher releases, then `onTerminate` in its own `try/catch`, then a single error or `AggregateError(terminateErrors, "Errors occurred whilst terminating queue")`.
   - `withReleasers` (`src/lib.ts`): releasers run in reverse order, each in `try/catch`; "Call releasers in reverse order - LIFO queue." The first error is kept and thrown after all of them ran: `firstError ??= coerceError(e)` ... `if (firstError) { throw firstError; }`.
   - Exception in the runner: `stop` does `Promise.all(promises).then(() => release(), (error) => { logger.error(...) })`. If the pool shutdown rejects, `release()` is not called and `stop()` resolves after logging "Error occurred whilst attempting to release runner options" (inferred from the code, not tested).
2. Reporting: the pool's shutdown promise rejects at the end with one error or an `AggregateError`. Each failure is also logged (`logger.error`) and emitted as an event (`pool:gracefulShutdown:error`, `pool:gracefulShutdown:workerError`, `pool:forcefulShutdown:error`; docs `worker-events.md`: "When a worker pool graceful shutdown throws an error", "When a worker pool graceful shutdown is successful, but one of the workers throws an error from release()"). The errors are also pushed to `_finErrors`, which reject `workerPool.promise` ("Errors that should be raised from the workerPool.promise").
3. User listeners: every event goes through `safeEmit` (`src/lib.ts`), which catches and logs: `logger.error(\`Emitting ${eventName} raised an error - this should never happen: ...\`)`. The runner wraps even its `stop` event: `promises.push((async () => void safeEmit(ctx, "stop", { ctx }))())` with the comment "Wrap in async IIFE to capture synchronous errors". The `onDeactivate` and `onTerminate` callbacks are caught, logged (`onDeactivate raised an error`) and added to the aggregated error. They are options of the internal `_runTaskList`, not a documented public hook.
4. Restart: not supported. A second `stop()` rejects with `new Error("Runner is already stopped")`; a new runner comes from a new `run()` call (docs `library/run.md`).

Sources: https://github.com/graphile/worker/blob/main/src/main.ts (`deactivate`, `terminate`, `gracefulShutdown`, `forcefulShutdown`), https://github.com/graphile/worker/blob/main/src/lib.ts (`safeEmit`, `withReleasers`), https://github.com/graphile/worker/blob/main/src/runner.ts (`buildRunner`, `stop`), https://worker.graphile.org/docs/worker-events, https://worker.graphile.org/docs/library/run.

### 1.3 River (Go)

Steps (`client.go`, the goroutine started in `Start`): stop all producers in parallel, cancel the work context, then stop the other services (completer, leader elector, notifier and so on) and the queue maintainer in parallel.

1. Other steps after a failure: a stop step cannot fail in River. The service interface (`rivershared/startstop/start_stop.go`) gives `Stop()` no error return: "Stop stops a service. Services are responsible for making sure their stop is complete before returning [...] Services are expected to be able to tolerate (1) being stopped without having been started, and (2) being double-stopped." `StopAllParallel` calls `service.Stop()` on every service and waits for all of them.
2. Reporting: `Client.Stop(ctx)` returns only the context's error when the caller's deadline passes: "If the provided context is done before shutdown has completed, Stop will return immediately with the context's error." Errors inside services are logged by the services themselves (inferred from the interface; not traced per service). Docs (`graceful-shutdown`): a job that ignores cancellation can make "calls to Stop or StopAndCancel [...] hang forever".
3. User hooks: River has no user stop hook or stop listener. User code runs only as job handlers, which get their context cancelled.
4. Restart: after a completed stop the client can start again. `finalizeStop(true)` resets `isRunning`, `started` and `stopped`, and `StartInit` then starts afresh. After a stop whose context timed out, `Stop` calls `finalizeStop(false) // not stopped; allow Stop to be called again`. The doc comment of `StopInit` says passing `false` "cancel[s] the stop action, keeping the service from starting again, and potentially allowing the service to try another stop" (inferred: `Start` is a no-op until a later stop completes).

Sources: https://github.com/riverqueue/river/blob/master/client.go (`Start`, `Stop`, `StopAndCancel`), https://github.com/riverqueue/river/blob/master/rivershared/startstop/start_stop.go (`Service`, `StartInit`, `StopInit`, `StopAllParallel`), https://riverqueue.com/docs/graceful-shutdown.

### 1.4 Oban (Elixir)

Stop is OTP supervisor shutdown. Each queue runs a supervisor with a task supervisor (foreman), a producer and a watchman (`lib/oban/queues/supervisor.ex`). Children stop in reverse start order, so the watchman goes first. Its `terminate/2` asks the producer to stop fetching, waits up to `shutdown_grace_period` (default 15 s) for jobs to drain, then emits `[:oban, :queue, :shutdown]`.

1. Other steps after a failure: yes. Erlang's supervisor (`lib/stdlib/src/supervisor.erl`, `terminate_children`, `do_terminate`) shuts down every child in turn. A child that exits with an unexpected reason is reported and the loop goes on: `{error, OtherReason} -> ?report_error(shutdown_error, OtherReason, Child, SupName)` and then `ok`. The watchman catches exits so it does not fail the shutdown itself (`lib/oban/queues/watchman.ex`): "The producer may not exist, and we don't want to raise during shutdown." followed by `catch :exit, _reason -> :ok`.
2. Reporting: logged as a supervisor `shutdown_error` report. Nothing is returned to the caller of the shutdown.
3. User listeners: telemetry handlers attached to `[:oban, :queue, :shutdown]` run inside `:telemetry.execute`. A handler that raises, exits or throws is caught, detached, and logged, and a failure event is emitted (`telemetry.erl`, `do_execute`; module doc: "If the function fails (raises, exits or throws) then the handler is removed and a failure event is emitted."). The log line: "Handler ~p has failed and has been detached." So the shutdown goes on, but that handler gets no further events until it is attached again.
4. Restart: governed by OTP restart rules, not by the shutdown outcome. A shutdown error is only reported, so it does not block a later start (inferred).

Sources: https://github.com/oban-bg/oban/blob/main/lib/oban/queues/watchman.ex, https://github.com/oban-bg/oban/blob/main/lib/oban/queues/supervisor.ex, https://github.com/oban-bg/oban/blob/main/lib/oban.ex (`:shutdown_grace_period`), https://github.com/erlang/otp/blob/master/lib/stdlib/src/supervisor.erl, https://github.com/beam-telemetry/telemetry/blob/main/src/telemetry.erl.

### 1.5 Wolverine (.NET)

Steps (`WolverineRuntime.HostService.cs`, `shutdownAsync`): cancel the stopping and agent tokens, stop the metrics sweeper, turn off health checks, dispose the idle-agent loop, drain endpoints, drain the stores, hold the rows of handlers still running, release node ownership, tear down agents, cancel durability, dispose the observer.

1. Other steps after a failure: mixed.
   - The main sequence is plain `await`s. Only some steps have a `catch`, and those catch only certain types. The store drain catches `OperationCanceledException` ("Best-effort drain"). The ownership release catches `ObjectDisposedException` and `OperationCanceledException`, with the comment "any envelopes left as owner_id = node_id will be reclaimed by the durability agent's recovery polling on the next live node, so dropping the release here is functionally safe". Any other exception skips the rest of the sequence (inferred).
   - Per-item loops catch everything and log: `holdRowsStillRunningPastShutdownAsync` does `Logger.LogError(e, "Error holding the inbox rows still running at {Uri} past shutdown", receiver.Uri)` and goes on to the next receiver.
   - Timer and loop disposal uses `SafeDispose` (JasperFx `DisposableExtensions.cs`): "Attempts to call Dispose(), but swallows and discards any exceptions thrown".
2. Reporting: the first caller of `StopAsync` gets the exception. Callers that join an in-flight stop always succeed (`runShutdownAsync`): "Joiners are waiting to know the shutdown has finished, not to be told a second time about a failure that was already reported to whoever drove it -- disposal is a joiner, and turning one failed stop into a failed Dispose() as well helps nobody."
3. User hooks: Wolverine itself runs inside the .NET Generic Host, so the host's rules below apply to it as a hosted service. I did not trace Wolverine's own observer callbacks further.
4. Restart: not supported. `StopAsync` is single-entry; the stop task is stored in `_stopped` once and returned to every later caller ("Single-entry and joinable").

Sources: https://github.com/JasperFx/wolverine/blob/main/src/Wolverine/Runtime/WolverineRuntime.HostService.cs (`StopAsync`, `runShutdownAsync`, `shutdownAsync`, `holdRowsStillRunningPastShutdownAsync`), https://github.com/JasperFx/wolverine/blob/main/src/Wolverine/Runtime/WolverineRuntime.Agents.cs (`teardownAgentsAsync`), https://github.com/JasperFx/wolverine/blob/main/src/Wolverine/Runtime/WolverineRuntime.Disposal.cs, https://github.com/JasperFx/jasperfx/blob/main/src/JasperFx/Core/DisposableExtensions.cs.

## 2. Node.js libraries

### 2.1 Fastify

Steps (`docs/Reference/Server.md`, "Shutdown lifecycle"): mark closing, run `preClose` hooks, drain connections, `server.close()`, run `onClose` hooks, then resolve the `close()` promise. `onClose` hooks of child plugins run before those of parents (`docs/Reference/Hooks.md`).

1. Other steps after a failure:
   - `onClose`: yes, every hook runs. avvio's `onClose` stores the error and the close queue goes on: `this._closeQ.unshift(func, (err) => { err && (this._error = err) })` (avvio `index.js`). avvio README: "If the callback returns a Promise, the next `onClose()` callback and the `close()` callback wait until the Promise resolves or rejects."
   - `preClose`: no. A failing `preClose` hook skips the later `preClose` hooks. The server close goes on, because Fastify's callback ignores the error: `hookRunnerApplication('preClose', fastify[kAvvioBoot], fastify, function () { ... instance.server.close(...) })` (`fastify.js`).
2. Reporting: `close()` rejects after all `onClose` hooks ran, with the last stored error only. Earlier errors are overwritten, not aggregated. A `preClose` error is dropped: not thrown, not logged by Fastify. Experiment (`raw/experiment_fastify-5.12.9_close-hook-errors.cjs`, run on Fastify 5.12.9) registers a failing `preClose` hook before a passing one, and three `onClose` hooks of which the first two fail. It printed:
   ```
   preClose 1
   onClose 3
   onClose 2
   onClose 1 (runs last)
   close rejected: onClose 1 failed
   second close resolved
   ```
   "preClose 2" never ran, "onClose 2 failed" was lost, and only the last `onClose` error reached the caller.
3. User hooks: as above, `onClose` errors propagate (last one wins) and `preClose` errors are swallowed.
4. Restart: Fastify has no restart. A second `close()` resolved in the experiment.

Sources: https://github.com/fastify/fastify/blob/main/docs/Reference/Hooks.md (`onClose`, `preClose`), https://github.com/fastify/fastify/blob/main/docs/Reference/Server.md (`close`), https://github.com/fastify/fastify/blob/main/fastify.js, https://github.com/fastify/fastify/blob/main/lib/hooks.js (`hookRunnerApplication`), https://github.com/fastify/avvio/blob/main/index.js (`onClose`, `close`, `closeWithCbOrNextTick`), https://github.com/fastify/avvio/blob/main/README.md.

### 2.2 NestJS

Steps (`nest-application-context.ts`, `runShutdownSequence`): `prepareClose`, `onModuleDestroy` hooks, `beforeApplicationShutdown` hooks, `dispose()` (a no-op in the plain application context, "Nest application context has no server to dispose"; not traced for `NestApplication`), `onApplicationShutdown` hooks, then removing the signal listeners. Docs (`fundamentals/lifecycle-events`): "If a registered method returns a promise, Nest doesn't continue the sequence until the promise is resolved or rejected."

1. Other steps after a failure: for user hooks, yes. Each hook caller (`hooks/on-module-destroy.hook.ts`, `before-app-shutdown.hook.ts`, `on-app-shutdown.hook.ts`) runs the hooks of one hierarchy level with `Promise.allSettled` and logs each rejection. The module class's own hook is in `try { ... } catch (err) { Logger.error(err, err?.stack) }`. So every hook runs and the sequence goes on. The published 12.7.2 package has the same code (`raw/nestjs_pkg-12.7.2_hooks_on-module-destroy.hook.js`). For the framework's own step `dispose()`, the sequence is a plain `await`, so a throw there skips `onApplicationShutdown` (inferred).
2. Reporting: hook errors are logged only (`Logger.error`); `close()` does not reject for them. When shutdown started from a signal and something does throw, the signal handler logs `MESSAGES.ERROR_DURING_SHUTDOWN` and calls `process.exit(1)` (`listenToShutdownSignals`).
3. User hooks: caught and logged, never propagated (see 1).
4. Restart: no restart API. The shutdown promise is cleared after it settles ("Let the context be shut down again once this cycle has settled, successfully or not."), so a later `close()` runs the sequence again rather than returning a cached failure.

Sources: https://github.com/nestjs/nest/blob/master/packages/core/nest-application-context.ts (`close`, `shutdown`, `runShutdownSequence`, `listenToShutdownSignals`), https://github.com/nestjs/nest/blob/master/packages/core/hooks/on-module-destroy.hook.ts, https://github.com/nestjs/nest/blob/master/packages/core/hooks/before-app-shutdown.hook.ts, https://github.com/nestjs/nest/blob/master/packages/core/hooks/on-app-shutdown.hook.ts, https://docs.nestjs.com/fundamentals/lifecycle-events.

### 2.3 KafkaJS

Steps: `consumer.disconnect()` = `stop()` then `cluster.disconnect()` then emit `DISCONNECT`. `consumer.stop()` = `runner.stop()`, clear state, emit `STOP`. `runner.stop()` = stop the fetch manager, wait for the consumer, leave the group (`src/consumer/runner.js`).

1. Other steps after a failure: no.
   - `runner.stop()` runs its three steps in one `try` with an empty `catch`: `try { await this.fetchManager.stop(); await this.waitForConsumer(); await this.consumerGroup.leave() } catch (e) {}`. A failure skips the later steps silently, including leaving the group.
   - `disconnect()`: if `stop()` throws, `cluster.disconnect()` is skipped.
2. Reporting: `stop()` and `disconnect()` log and rethrow at once: `logger.error(\`Caught error when stopping the consumer: ${e.message}\`, ...); throw e` and `logger.error(\`Caught error when disconnecting the consumer: ${e.message}\`, ...); throw e`. Errors inside `runner.stop()` are swallowed with no log.
3. User listeners: docs (`InstrumentationEvents.md`): "The listeners are always async, even when using regular functions. The consumer will never block when executing your listeners. Errors in the listeners won't affect the consumer." Source (`on`): `Promise.resolve(listener(event)).catch(e => { logger.error(\`Failed to execute listener: ${e.message}\`, ...) })`. A rejected promise is logged. A listener that throws synchronously runs before `Promise.resolve`, so its error escapes the wrapper and would reach `stop()`'s `catch` and be rethrown (inferred, not tested).
4. Restart: `stop()` clears `runner` and `consumerGroup` before it emits `STOP`. `run()` refuses only when `consumerGroup` is set ("consumer#run was called, but the consumer is already running"), so a later `run()` is not blocked (inferred).

Sources: https://github.com/tulios/kafkajs/blob/master/src/consumer/index.js (`disconnect`, `stop`, `run`, `on`), https://github.com/tulios/kafkajs/blob/master/src/consumer/runner.js (`stop`), https://github.com/tulios/kafkajs/blob/master/src/instrumentation/emitter.js, https://kafka.js.org/docs/instrumentation-events.

### 2.4 BullMQ

Steps of `Worker.close()` (`src/classes/worker.ts`): emit `closing`, abort the delay, wait for current jobs (unless `force`), close the lock manager, clean the child pool, close the Redis backend, stop the stalled checker, mark closed, emit `closed`.

1. Other steps after a failure: yes. Source comment and code: "Run cleanup functions sequentially and make sure all are run despite any errors" then `for (const cleanup of asyncCleanups) { try { await cleanup(); } catch (err) { this.emit('error', <Error>err); } }`.
2. Reporting: each failure is emitted as an `error` event. `close()` itself resolves; it does not reject for a failed step.
3. User listeners: `QueueBase.emit` (`src/classes/queue-base.ts`) catches a listener that throws and re-emits it as `error`. If the `error` emit throws too (for example no `error` listener), it logs with `console.error`: "We give up if the error event also throws an exception."
4. Restart: no. `run()` returns at once when `this.closing` is set; `close()` is one-way whether or not a step failed.

Sources: https://github.com/taskforcesh/bullmq/blob/master/src/classes/worker.ts (`close`, `run`), https://github.com/taskforcesh/bullmq/blob/master/src/classes/queue-base.ts (`emit`), https://docs.bullmq.io/guide/workers/graceful-shutdown.

### 2.5 close-with-grace

close-with-grace runs one user function on a signal, an uncaught error, or `close()`, and then exits the process. It has no steps of its own; the user's function holds all of them.

1. Other steps: not applicable. The order and isolation of steps are up to the user's function.
2. Reporting: README: "If the function rejects with an `Error`, or call the callback with an `Error` as first argument, the process will be closed with exit code `1`." Source (`run`): `catch (err) { if (logger) logger.error(err); process.exit(1) }`. A second error while closing calls `onSecondError` or logs "second error, exiting", then `process.exit(1)`.
3. User hook: the user's function's error is caught, logged and turned into exit code 1.
4. Restart: not applicable; the process exits.

Sources: https://github.com/mcollina/close-with-grace/blob/main/index.js, https://github.com/mcollina/close-with-grace/blob/main/README.md.

### 2.6 @godaddy/terminus

Steps (`lib/terminus.js`, `cleanup`): `beforeShutdown`, stop the HTTP server, `onSignal`, `onShutdown`, then exit or re-send the signal.

1. Other steps after a failure: no. All four are in one `try`; the first throw skips the rest.
2. Reporting: `catch (error) { logger('error happened during shutdown', error); process.exit(1) }`.
3. User hooks (`beforeShutdown`, `onSignal`, `onShutdown`): their errors stop the sequence, are logged and lead to exit code 1.
4. Restart: not applicable; the process exits.

Sources: https://github.com/godaddy/terminus/blob/main/lib/terminus.js, https://github.com/godaddy/terminus/blob/main/README.md.

## 3. Other ecosystems

### 3.1 .NET Generic Host

Steps of `Host.StopAsync` (`Microsoft.Extensions.Hosting/src/Internal/Host.cs`): `IHostedLifecycleService.StoppingAsync`, `ApplicationStopping` callbacks, `IHostedService.StopAsync` (services in reverse order), `IHostedLifecycleService.StoppedAsync`, `ApplicationStopped` callbacks, `IHostLifetime.StopAsync`. The docs (`generic-host.md`) list `ApplicationStopping` before `StoppingAsync`; the source comment and code run `StoppingAsync` first.

1. Other steps after a failure: yes. Every stop phase calls `ForeachService(..., abortOnFirstException: false, exceptions, ...)`. In the sequential mode each service is in its own `try/catch` that adds to `exceptions`. In the concurrent mode (`ServicesStopConcurrently`) all tasks run and their exceptions are collected. The host lifetime stop is wrapped too: "This may not catch exceptions, so we do it here."
2. Reporting: at the end, after every phase: one exception is rethrown as is, several as `new AggregateException("One or more hosted services failed to stop or one or more background services threw an exception.", exceptions)`. Both are logged first (`_logger.StoppedWithException`).
3. User callbacks: `ApplicationStopping` and `ApplicationStopped` callbacks are cancellation-token registrations. `StopApplication()` catches and logs: "This catches all exceptions and does not re-throw." and `_logger.ApplicationError(..., "An error occurred stopping the application", ex)` (`ApplicationLifetime.cs`). `CancellationTokenSource.Cancel()` docs: "one callback throwing an exception will not prevent other registered callbacks from being executed", with exceptions aggregated into an `AggregateException`. So all callbacks run, and their failures are logged, not thrown from `StopAsync`. `IHostedService.StopAsync` failures are thrown, as in 2.
4. Restart: not checked. The host sets `_hostStopped = true`; I found no documented restart of a stopped host.

Sources: https://github.com/dotnet/runtime/blob/main/src/libraries/Microsoft.Extensions.Hosting/src/Internal/Host.cs (`StopAsync`, `ForeachService`), https://github.com/dotnet/runtime/blob/main/src/libraries/Microsoft.Extensions.Hosting/src/Internal/ApplicationLifetime.cs (`StopApplication`, `NotifyStopped`), https://learn.microsoft.com/dotnet/core/extensions/generic-host, https://learn.microsoft.com/dotnet/api/system.threading.cancellationtokensource.cancel.

### 3.2 Spring Framework

Steps of context close (`AbstractApplicationContext.doClose`): publish `ContextClosedEvent`, stop `Lifecycle` beans through the lifecycle processor (by phase), destroy singletons (`@PreDestroy`, `DisposableBean.destroy`, `AutoCloseable.close`, custom destroy methods), close the bean factory, `onClose()`.

1. Other steps after a failure: yes. Every level catches and logs, then goes on:
   - `doClose`: `catch (Throwable ex) { logger.warn("Exception thrown from ApplicationListener handling ContextClosedEvent", ex); }` and `logger.warn("Exception thrown from LifecycleProcessor on context close", ex)`.
   - `DefaultLifecycleProcessor.doStop`: `catch (Throwable ex) { logger.warn("Failed to stop bean '" + beanName + "'", ex); if (bean instanceof SmartLifecycle) { latch.countDown(); } }`. The latch count-down keeps a failed bean from holding the phase. A `SmartLifecycle` that never calls its stop callback holds its phase until the phase timeout, after which Spring logs "Shutdown phase ... ends with ... still running after timeout" and goes on. The source default is 10000 ms (`timeoutPerShutdownPhase = 10000`); the reference docs say "The default per-phase timeout is 30 seconds".
   - `DefaultSingletonBeanRegistry.destroyBean`: `logger.warn("Destruction of bean with name '" + beanName + "' threw an exception", ex)`, then it goes on with contained beans.
   - `DisposableBeanAdapter.destroy`: separate `try/catch` for `DisposableBean.destroy()` ("Invocation of destroy method failed on bean with name ...") and for `close()` ("Invocation of close method failed ...").
2. Reporting: logged at warn level only. `close()` does not throw for these failures.
3. User hooks: `@PreDestroy` errors are caught in `InitDestroyAnnotationBeanPostProcessor.postProcessBeforeDestruction`: "Destroy method on bean with name '...' threw an exception" (warn). `ContextClosedEvent` listeners: with no `ErrorHandler` set, `SimpleApplicationEventMulticaster.invokeListener` lets a listener's exception propagate. So later listeners for that event are skipped (inferred), and `doClose` catches and logs it as above.
4. Restart: supported for `Lifecycle` beans through `ConfigurableApplicationContext.stop()` and `start()` (docs `factory-nature.adoc`: "for example, for a stop/restart scenario at runtime"). Start is strict where stop is lenient: `doStart` wraps a failure in `ApplicationContextException("Failed to start bean '...'")` and throws. A bean whose `stop()` failed is skipped on the next start if it still reports `isRunning()`: `if (!bean.isRunning() && ...)` (inferred: whether it restarts depends on the bean's own `isRunning()` after the failed stop). A closed context cannot be refreshed again in general; not checked further.

Sources: https://github.com/spring-projects/spring-framework/blob/main/spring-context/src/main/java/org/springframework/context/support/AbstractApplicationContext.java (`doClose`), https://github.com/spring-projects/spring-framework/blob/main/spring-context/src/main/java/org/springframework/context/support/DefaultLifecycleProcessor.java (`doStop`, `doStart`, `LifecycleGroup.stop`), https://github.com/spring-projects/spring-framework/blob/main/spring-beans/src/main/java/org/springframework/beans/factory/support/DisposableBeanAdapter.java, https://github.com/spring-projects/spring-framework/blob/main/spring-beans/src/main/java/org/springframework/beans/factory/support/DefaultSingletonBeanRegistry.java, https://github.com/spring-projects/spring-framework/blob/main/spring-beans/src/main/java/org/springframework/beans/factory/annotation/InitDestroyAnnotationBeanPostProcessor.java, https://github.com/spring-projects/spring-framework/blob/main/spring-context/src/main/java/org/springframework/context/event/SimpleApplicationEventMulticaster.java, https://docs.spring.io/spring-framework/reference/core/beans/factory-nature.html.

## 4. Not covered

- Nothing was skipped. close-with-grace and terminus are both covered.
- Not traced: errors inside individual River services' `Stop()`; Wolverine's observer callbacks; whether a stopped .NET host can start again; whether Fastify or NestJS can be started again after close (neither has a restart API); the KafkaJS synchronous-listener case and the Graphile runner case where `release()` is skipped (both read from code, not tested).

## 5. Summary

Three patterns show up.

The first, and the most common, is "run every step, collect the failures, report at the end". Graphile Worker (pool shutdown and releasers), BullMQ, the .NET Generic Host, Spring, Erlang/OTP supervisors (and so Oban), and Fastify's `onClose` hooks all keep going after a failed step. They differ in how they report:
- An aggregate thrown after all steps ran: Graphile Worker (`AggregateError`) and .NET (`AggregateException`). Both throw a single error as is.
- The first or last error only, thrown at the end: Graphile's releasers keep the first; Fastify keeps the last and drops the others.
- Logged or emitted only, with `stop`/`close` still succeeding: BullMQ (`error` event per step), Spring (warn log per bean), OTP supervisors (`shutdown_error` report), NestJS lifecycle hooks (`Logger.error`).

The second is "stop at the first failure": terminus, KafkaJS (`runner.stop` swallows silently; `stop`/`disconnect` log and rethrow), and the top-level sequences of pg-boss, Wolverine and NestJS's framework steps. Even these libraries isolate the parts they care about. pg-boss makes sure every worker is reached in `failWip` and swallows an `error` emit that throws. Wolverine catches cancellation during drain and release, logs per receiver, and swallows timer disposal errors. Both explain this in comments as "reaching the remaining steps matters more than reporting this failure".

The third concerns user code during stop or close: hooks, listeners and telemetry handlers. Most libraries catch these errors and log them rather than let them change the outcome: Graphile Worker's `safeEmit`, BullMQ's `emit`, the KafkaJS listener wrapper (for async listeners), Erlang's telemetry (which also detaches the failing handler), NestJS's lifecycle hooks, Spring's `@PreDestroy`/`DisposableBean`, and .NET's `ApplicationStopping`/`ApplicationStopped` callbacks. The exceptions are hooks that are themselves the shutdown work: Fastify's `onClose` (the last error rejects `close()`), .NET's `IHostedService.StopAsync` (aggregated and thrown), Graphile's internal `onDeactivate`/`onTerminate` (aggregated and thrown), and the single user function in close-with-grace and terminus (logged, exit code 1). Fastify's `preClose` is an outlier: its error is dropped silently and the remaining `preClose` hooks are skipped.

On restart after a failed stop, the libraries that support restart differ. River lets a client start again only after a stop that completed; a stop that timed out leaves it unable to start until another stop completes. KafkaJS clears its state before the step that can still fail, so `run()` is not blocked. Spring's `start()` skips a bean that still says it is running. pg-boss's docs say to treat an instance whose `stop()` threw as finished, and its code makes a later `start()` a no-op in that state. Graphile Worker, BullMQ and Wolverine do not restart a stopped instance at all.
