---
documentationType: how-to-guide
outline: deep
---

# Resilience {#resilience}

In production, databases restart, deployments replace running processes, and multiple instances run side by side. Without explicit lifecycle and retry handling, a deploy can close a connection pool mid-batch, a brief database outage can halt background consumers, or a crashed instance can leave a processor lock held for minutes.

Emmett handles these failures through automatic retries for transient errors, graceful consumer stop and restart, self-renewing processor locks, and ordered process shutdown. This guide shows you how to configure each part for a production service. For business failures and handler-level retries, see [Error Handling](/guides/error-handling).

## Retry Transient Outages {#retry-outages}

Databases restart and network connections drop. Emmett retries transient errors (such as 503-class errors and lost connections) across command handlers, processors, and consumers without extra wiring.

Command handlers and processors retry optimistic-concurrency conflicts and transient handler errors automatically; see [Retry a Transient Failure](/guides/error-handling#retry) and [Retry a Transient Failure in a Processor](/guides/error-handling#processor-retry).

Consumers retry transient startup and read failures forever by default using `DefaultConsumerReadRetryOptions`. If your service starts before the database is ready, the consumer keeps retrying until the database accepts connections. When you want a finite limit instead of retrying forever, spread `DefaultConsumerReadRetryOptions` and override the fields you need:

<<< @/snippets/resilience/resilience.unit.spec.ts#retry-failed-start{4-10}

Let `resilience.retryOptions` handle startup and read retries. Do not write your own restart loop inside `hooks.onStop`. See [Retry a Failed Read of the Store](/guides/error-handling#consumer-resilience) for the transient errors each store retries.

## Stop, Restart, and Observe Consumers {#consumer-lifecycle}

Everything a consumer does between `start()` and the moment it stops is one run. `stop()` and `close()` serve different purposes:

- Call `stop()` when you want to pause a consumer, change its setup, or replay after resetting a checkpoint. It ends the current run while keeping the consumer's connections open, so you can call `start()` again.
- Call `close()` when you are done with the consumer permanently. It ends the run, closes every processor and the message source, runs `hooks.onClose`, and closes any pool or client the consumer created. Any `start()` after `close()` rejects with an `EmmettError`.

<<< @/snippets/resilience/resilience.unit.spec.ts#stop-restart-close{13,19,22}

Every stop is graceful. The consumer stops reading new batches, aborts `context.signal`, waits for the batch in progress to finish and store its checkpoint, stops each processor to release its lock, and runs `hooks.onStop` before resolving. If a batch or read is waiting to retry when `stop()` or `SIGTERM` arrives, the wait ends right away and the checkpoint stays unchanged so the next run picks up from the same batch.

Inside slow handlers, forward `context.signal` to outbound calls or check `signal?.aborted` in loops. That lets in-flight work finish early instead of delaying shutdown:

<<< @/snippets/resilience/resilience.unit.spec.ts#handler-signal{3-6}

Calling `stop()` or `close()` concurrently is safe, and calling `start()` while a stop is in progress waits for that stop to finish before starting a fresh run. If a teardown step fails (such as a lock release or a throwing `onStop` or `onClose` hook), Emmett still closes the remaining resources and rejects at the end with the error, or with an `AggregateError` when more than one step failed.

Do not await `stop()`, `close()`, or `start()` of the same consumer inside `hooks.onStop`, `hooks.onClose`, or a processor's `onClose`, because the active stop or close waits for those hooks to return.

For health and readiness probes, read `consumer.status` rather than relying on `isRunning` alone. Treat `'starting'` as warming up (for example while waiting for a lock handoff on deploy), `'running'` as healthy, `'stopping'` and `'closing'` as draining, and alert when a long-running consumer drops to `'stopped'` or `'closed'`:

<<< @/snippets/resilience/resilience.unit.spec.ts#consumer-status

## Coordinate Processor Locks Across Replicas {#processor-locks}

When you run more than one replica of a service, a database lock ensures each processor runs on only one replica at a time. PostgreSQL processors enable `postgreSQLProcessorLock` by default. SQLite processors enable `sqliteProcessorLock` when you pass `lock: true` or `lock: { timeoutSeconds }`.

Both locks default to a 30-second timeout and renew automatically every 10 seconds while the processor is idle or handling a slow batch. When a starting replica finds a lock already held, it waits and retries with backoff and jitter for up to 40 seconds without holding a database connection open:

- After a crash, the old replica stops renewing and its lock expires within 30 seconds, so the new replica takes over automatically.
- If another live replica still holds and renews the lock, the wait ends after 40 seconds and `start()` rejects with an `EmmettError` naming the processor.
- During a brief database outage, lock acquisition retries within the same window and hands off to `resilience.retryOptions` if the outage lasts longer.

### Reclaim Locks Immediately with `processorInstanceId` {#processor-instance-id}

If each replica has a stable identity, such as `process.env.POD_NAME` in a Kubernetes StatefulSet, pass it as `processorInstanceId`. A lock is always granted immediately to its current owner, so a restarted replica reclaims its lock right away instead of waiting 30 seconds for the old lease to expire:

<<< @/snippets/resilience/resilience.unit.spec.ts#processor-instance-id{3}

Never assign the same `processorInstanceId` to two live processes at once, because the lock treats them as the same owner and lets both write. For rolling deployments where old and new replicas overlap, omit `processorInstanceId` so Emmett generates a unique id per process start.

### Upgrade Safely from Versions Without Lock Renewal {#rolling-upgrade}

Lock expiry is checked using the timeout of the replica trying to take the lock. Earlier Emmett versions defaulted to 300 seconds and did not renew idle locks. During a rolling upgrade from such a version, a new replica with the 30-second default could take a lock from an idle older replica while it is still running.

Set `lock: { timeoutSeconds: 300 }` on your processors during the upgrade (or `lockTimeoutSeconds: 300` when constructing `postgreSQLProcessorLock` or `sqliteProcessorLock` directly), then remove the override once every replica runs a version with lock renewal:

<<< @/snippets/resilience/resilience.unit.spec.ts#rolling-upgrade{3}

## Shut Down the Process in Order {#graceful-shutdown}

Closing a database pool while an HTTP request or consumer batch is still appending fails live work and leaves processor locks held until they expire. When the process receives `SIGTERM` or `SIGINT`, Emmett shuts down in three ordered stages, waiting for each stage to finish before starting the next:

1. `entryPoints`: HTTP servers stop accepting new requests and finish the ones in progress.
2. `work`: started consumers stop reading, finish the batch in progress, store its checkpoint, release processor locks, and close.
3. `resources`: event stores close the connection pools or clients they created.

Emmett registers its own components in those stages automatically: `startAPI` in Express.js or Hono and `getApplication` in Fastify register in `entryPoints`, started consumers register in `work`, and event stores with managed pools or clients register in `resources`.

Whenever an event store, consumer, or processor belongs to a lexical scope, declare it with `await using`. All three implement `[Symbol.asyncDispose]`, so they close in reverse order when leaving the scope, even on error. An event store closes every consumer it created before closing its own pool:

<<< @/snippets/resilience/resilience.unit.spec.ts#await-using{1-2}

If you create your own database pools, caches, or external clients outside Emmett, register them once at startup with `onShutdown` so they close in the right stage. Do not call `onShutdown` per request, because each call adds another handler:

<<< @./../packages/emmett-fastify/src/application.shutdown.int.spec.ts#fastify-graceful-shutdown{6}

After the three stages finish, Node.js still waits if an unregistered client, stray timer, or stuck close handler keeps the event loop alive. Call `exitOnShutdown` once at startup so the process always exits:

<<< @./../packages/emmett-fastify/src/application.shutdown.int.spec.ts#fastify-exit-on-shutdown{1}

The process exits with code `0` after every stage finishes. It exits with code `1` when a handler fails, when shutdown exceeds `timeoutInMs`, or on a second `SIGTERM` or `SIGINT` while shutdown is already running. Do not call `exitOnShutdown` in tests, because it exits the test runner process.

## Further Readings {#readings}

- [Error Handling](/guides/error-handling) - business failures, handler retries, consumer read resilience, and Problem Details
- [Fastify Integration](/frameworks/fastify) - Fastify entry-point shutdown setup
- [Express.js Integration](/frameworks/expressjs) - Express server setup and shutdown
- [Hono Integration](/frameworks/honojs) - Hono server setup and shutdown
