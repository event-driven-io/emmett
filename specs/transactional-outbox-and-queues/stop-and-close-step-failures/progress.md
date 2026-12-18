# Progress: stop and close step failures

Question: when stop/close runs several steps and one fails, do the others run, how is the failure reported, what happens to errors from user hooks/listeners, and is a later start blocked?

## Steps

- [x] 0. Prior research in ../queue-claim-and-settle-errors (findings.md: fetch/settle only, nothing on stop steps; raw/ reused)
- [x] 1. pg-boss
- [x] 2. Graphile Worker
- [x] 3. River
- [x] 4. Oban
- [x] 5. Wolverine
- [x] 6. Fastify
- [x] 7. NestJS
- [x] 8. KafkaJS
- [x] 9. BullMQ
- [x] 10. close-with-grace, @godaddy/terminus
- [x] 11. .NET Generic Host
- [x] 12. Spring
- [x] 13. findings.md

## Log

- Prior findings.md covers fetch/settle errors only. Reused raw copies: pg-boss manager.ts, events.md (copied here).
- pg-boss done: docs ops.md (stop options, "treat a stop() that throws as terminal"), src/index.ts (`stop`, `#doStop`: sequential awaits, no try/catch per step; `start` waits on in-flight stop), manager.ts (`stop` uses Promise.allSettled over offWork; `failWip` catches and reports per worker, swallows emit throw).
- Graphile Worker done: main.ts (`deactivate`, `terminate`, `gracefulShutdown`, `forcefulShutdown`: allSettled + log + AggregateError at end; onDeactivate/onTerminate errors collected), lib.ts (`safeEmit` catches listener errors; `withReleasers` LIFO, all run, first error thrown at end), runner.ts (`stop`: Promise.all then release(); on rejection logs and resolves, release() not called).
- River done: client.go (`Stop`, `StopAndCancel`, stop goroutine), startstop/start_stop.go (`Service.Stop()` has no error; `StopInit` finalizeStop(false) on ctx timeout keeps client un-restartable until a stop completes; successful stop resets for Start).
- Fastify done: Hooks.md, Server.md (close lifecycle), fastify.js (preClose runner callback ignores err), lib/hooks.js, avvio index.js/README (onClose error stored in `_error`, queue continues). Experiment with local fastify 5.12.9 confirms: preClose error skips later preClose hooks and is dropped; all onClose hooks run; close() rejects at end with the last error only.
- NestJS done: docs lifecycle-events.md (order, "resolved or rejected"), master + published 12.7.2 hooks (`callModuleDestroyHook`, `callBeforeAppShutdownHook`, `callAppShutdownHook`: Promise.allSettled per level, Logger.error per rejection; module class hook try/catch + log), nest-application-context.ts (`runShutdownSequence` sequential awaits; signal handler logs ERROR_DURING_SHUTDOWN and exit(1)).
- KafkaJS done: consumer/index.js (`stop`, `disconnect`: log + rethrow; disconnect skips cluster.disconnect when stop throws; `on()` wraps listener with Promise.resolve(...).catch(log)), runner.js (`stop`: three steps in one try, `catch (e) {}`), docs InstrumentationEvents.md ("Errors in the listeners won't affect the consumer").
- BullMQ done: worker.ts `close` (each cleanup in its own try/catch, error -> `error` event, close resolves; `run()` after close returns at once), queue-base.ts `emit` (listener throw -> `error` event -> console.error), docs graceful-shutdown.md.
- close-with-grace done: index.js `run` (single user fn; reject -> logger.error + exit(1); second error -> onSecondError + exit(1)), README.
- terminus done: lib/terminus.js `cleanup` (beforeShutdown, server stop, onSignal, onShutdown in one try; first error skips rest, logger + exit(1)), README.
- Wolverine done: WolverineRuntime.HostService.cs (`StopAsync` single-entry, `runShutdownAsync` joiners always succeed, `shutdownAsync` sequential with catches only for OperationCanceled/ObjectDisposed, per-receiver hold loop logs), WolverineRuntime.Agents.cs `teardownAgentsAsync`, WolverineRuntime.Disposal.cs, jasperfx DisposableExtensions.cs (`SafeDispose` swallows).
- Oban: fetched oban.ex, queues/watchman.ex (terminate catches exits), queues/supervisor.ex, erlang supervisor.erl, telemetry README/src. Still to read.
- Oban done: queues/watchman.ex `terminate` (catches `:exit` from Producer.shutdown, emits [:oban, :queue, :shutdown]), queues/supervisor.ex (children order), erlang supervisor.erl `terminate_children`/`do_terminate` (each child shut down, abnormal exit -> shutdown_error report, continue), telemetry.erl `do_execute` (handler failure caught, handler detached, failure event + LOG_ERROR).
- .NET Generic Host done: Host.cs `StopAsync` (every phase with abortOnFirstException: false, exceptions collected, single rethrown or AggregateException at end, after NotifyStopped and IHostLifetime.StopAsync), ApplicationLifetime.cs `StopApplication` (Cancel() errors logged "An error occurred stopping the application"), CancellationTokenSource.Cancel docs (callbacks all run, AggregateException), generic-host.md (order; note doc order differs from source comment).
- Spring done: AbstractApplicationContext `doClose` (ContextClosedEvent publish and lifecycleProcessor.onClose each in try/catch + warn), DefaultLifecycleProcessor `doStop` (catch Throwable, warn "Failed to stop bean", latch count down; phase timeout default 10000 ms in source, docs say 30 s), `doStart` (throws ApplicationContextException; skips beans with isRunning() true), DisposableBeanAdapter `destroy`, InitDestroyAnnotationBeanPostProcessor `postProcessBeforeDestruction` (@PreDestroy: warn), DefaultSingletonBeanRegistry `destroyBean` (warn, continue), SimpleApplicationEventMulticaster `invokeListener` (no ErrorHandler -> listener exception propagates), docs factory-nature.adoc.
- Versions collected. Next: findings.md.
- findings.md written. Nothing skipped. Open items listed in findings.md section 4.
