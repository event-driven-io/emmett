---
documentationType: how-to-guide
outline: deep
---

# Resilience {#resilience}

A running Emmett application holds HTTP servers, background consumers, processor locks, and database connection pools. Keeping it resilient means shutting those pieces down in order, letting in-flight batches finish and release their locks, restarting consumers cleanly, and recovering after a crash or rolling deploy without manual intervention.

## Graceful Shutdown {#graceful-shutdown}

When the process receives `SIGTERM` or `SIGINT`, Emmett closes the application in three steps, and each step waits until the one before has finished:

1. `entryPoints`: HTTP servers and other entry points stop taking new requests and finish the ones in progress.
2. `work`: started consumers stop reading, finish the batch in progress, store its checkpoint, release processor locks, and close.
3. `resources`: event stores close the connection pools or clients they created.

Because `entryPoints` and `work` finish before `resources`, a request or a processor that is still appending gets a working event store, and every processor releases its lock before any pool it uses closes.

### What Registers Itself {#automatic-shutdown}

Emmett registers its own resources automatically:

- HTTP servers started with `startAPI` in Express.js or Hono, and applications created with `getApplication` in Fastify, register in the `entryPoints` step.
- Started consumers register in the `work` step and unregister once they close. Processors do not register listeners of their own because only consumers start them.
- Event stores that manage a connection pool or client register in the `resources` step.

Register your own resources with `onShutdown` once at startup, right after you create them. Do not call `onShutdown` per request because each call adds another handler.

<<< @./../packages/emmett-fastify/src/application.shutdown.int.spec.ts#fastify-graceful-shutdown

### Exit the Process After Shutdown {#exit-on-shutdown}

After the three steps run, Node.js exits only when nothing keeps the event loop alive. An unregistered client, an open timer, or a close handler that never resolves keeps the process running until the platform kills it. To ensure the process exits in every case, call `exitOnShutdown` once at startup:

<<< @./../packages/emmett-fastify/src/application.shutdown.int.spec.ts#fastify-exit-on-shutdown

The process exits with code `0` after every step finishes. It exits with code `1` when a handler fails, when shutdown takes longer than `timeoutInMs`, or on a second `SIGTERM` or `SIGINT` while shutdown is already running. Do not call `exitOnShutdown` in tests, because it exits the test runner process.

### Scoped Cleanup with `await using` {#await-using}

Event stores, consumers, and processors implement `[Symbol.asyncDispose]`. In short-lived scripts, jobs, and tests, declare them with `await using` so they close automatically in reverse order when leaving the scope, even if an error is thrown:

```typescript
import { getPostgreSQLEventStore } from '@event-driven-io/emmett-postgresql';
import { pgEventStoreDriver } from '@event-driven-io/emmett-postgresql/pg';

await using eventStore = getPostgreSQLEventStore({
  driver: pgEventStoreDriver,
  connectionString,
});
const consumer = eventStore.consumer();
```

An event store closes the consumers it created before closing its own pool. For a consumer you create directly, declare it with `await using` as well.

## Stop, Close, and Restart Consumers {#consumer-lifecycle}

Everything a consumer does between `start()` and the moment it stops is one run. `stop()` ends the current run while keeping the consumer's connections open so the same consumer can call `start()` again. `close()` ends the current run and disposes the consumer permanently: it closes each processor, closes the message source, runs `hooks.onClose`, and closes any pool or client the consumer created. Calling `start()` on a closing or closed consumer rejects with an `EmmettError`.

Processors split the same way: `stop()` clears the lock renewal timer, aborts an in-flight start, rejects pending `whenProcessed` waits, drops the cached checkpoint, and releases the lock. `close()` runs `stop()`, runs the processor's `onClose` hook, and closes any pool the processor created itself. A processor starts again only after `stop()`, and rejects `start()` with an `EmmettError` after `close()`.

### What a Stop Waits For {#what-stop-waits-for}

Every stop is graceful:

1. The consumer reads no new batch and aborts the handler `context.signal`, so a long handler can stop its work early.
2. The batch in progress finishes and stores its checkpoint. A wait between batch retries or read retries ends immediately; the batch is handled again on the next `start()`.
3. Each processor stops and releases its lock.
4. The consumer runs `hooks.onStop`.

Only then does `stop()` resolve. Concurrent `stop()` and `close()` calls wait for the same run. When `consumer.stop()` and `store.close()` run together, both wait until every processor releases its lock before the store ends its pool.

### Consumer Status {#consumer-status}

Read `consumer.status` to observe where a consumer is in its lifecycle. Status moves one step at a time:

```text
'uninitialized' -> 'initializing' -> 'stopped' -> 'starting' -> 'running' -> 'stopping' -> 'stopped'
close():   [running consumer: 'stopping' -> 'stopped' ->] 'closing' -> 'closed'
```

| Status            | `isRunning`                                      | Meaning                                                                     |
| ----------------- | ------------------------------------------------ | --------------------------------------------------------------------------- |
| `'uninitialized'` | `false`                                          | Before the first `init()` or `start()`, or after a failed `init()`.         |
| `'initializing'`  | `false` during `init()`; `true` during `start()` | `hooks.onInit` and each processor's `init()` are running.                   |
| `'stopped'`       | `false`                                          | After `init()`, after a stop, or after a run or start ended on its own.     |
| `'starting'`      | `true`                                           | Resolving start positions and acquiring processor locks.                    |
| `'running'`       | `true`                                           | Reading and handling batches.                                               |
| `'stopping'`      | `true`                                           | Finishing the in-flight batch, releasing locks, and running `hooks.onStop`. |
| `'closing'`       | `false`                                          | Closing processors, source, `hooks.onClose`, and owned pools or clients.    |
| `'closed'`        | `false`                                          | Disposed; any further `start()` rejects with `EmmettError`.                 |

Use `status` for readiness probes: report healthy or warming up during `'starting'` (for example while waiting for a rolling deploy lock handoff) and alert on `'stopped'`.

### Overlapping Calls and Failed Teardown Steps {#overlapping-calls}

Overlapping lifecycle calls settle according to call order:

- Calling `start()` during a running `stop()` waits for the stop to finish, then starts one new run with fresh locks and start positions. A failed step during that stop does not cancel the waiting `start()`.
- Calling `start()` while another `start()` is already waiting returns the same promise.
- Calling `stop()` or `close()` while `start()` is in `'starting'` cancels the start immediately: lock waits abort, locks already acquired are released, `start()` resolves without starting, and `whenStarted()` rejects with an `EmmettError`.
- Every stop and close step runs even if an earlier step fails (a failed lock release, a throwing `hooks.onStop`, or a throwing `hooks.onClose`). Each failure is recorded on its span and logged as an error. Once all steps finish, the waiting call rejects with that error, or with an `AggregateError` when more than one step failed, while `status` still reaches `'stopped'` or `'closed'`.

### Lifecycle Calls Inside `onStop` and `onClose` {#hooks-rule}

`hooks.onStop`, `hooks.onClose`, and processor `hooks.onClose` run as steps inside a stop or close, and the caller that triggered the stop or close waits for them to complete. Do not await `stop()`, `close()`, or `start()` of the same consumer inside `onStop` or `onClose`, because doing so waits on the stop or close that is currently running.

### Retrying a Failed Start {#retry-failed-start}

A consumer already retries transient startup and read failures automatically using `resilience.retryOptions` (defaulting to `DefaultConsumerReadRetryOptions`), so an application that starts before its database is reachable keeps retrying instead of failing immediately. Use `resilience.retryOptions` to control how many times startup and reads retry instead of restarting the consumer manually inside `hooks.onStop`:

```typescript
import { DefaultConsumerReadRetryOptions } from '@event-driven-io/emmett';
import { postgreSQLEventStoreConsumer } from '@event-driven-io/emmett-postgresql';
import { pgEventStoreDriver } from '@event-driven-io/emmett-postgresql/pg';

const consumer = postgreSQLEventStoreConsumer({
  driver: pgEventStoreDriver,
  connectionString,
  resilience: {
    retryOptions: {
      ...DefaultConsumerReadRetryOptions,
      forever: false,
      retries: 20,
    },
  },
});
```

See [Retry a Failed Read of the Store](/guides/error-handling#consumer-resilience) for the full list of transient errors per store.

## Processor Locks and Rolling Deploys {#processor-locks}

PostgreSQL processors acquire a database-backed lock (`postgreSQLProcessorLock`) by default, and SQLite processors support the same lock opt-in (`lock: true` or `lock: { timeoutSeconds }`).

### 30-Second Lock Timeout and Renewal {#lock-timeout}

Both `postgreSQLProcessorLock` and `sqliteProcessorLock` default to a 30-second lock timeout (`timeoutInMs = 30_000`), renewed automatically by the processor every 10 seconds (`renewIntervalInMs = 10_000`) while the processor is idle or handling a long batch.

When a consumer starts and finds a lock already held, each processor retries acquisition with exponential backoff and jitter for one lock timeout plus one renewal interval (40 seconds by default):

- A lock left behind by a crashed instance stops renewing and expires within 30 seconds, so the new instance acquires it automatically.
- A lock held by a live instance that keeps renewing does not expire, so after 40 seconds `processor.start()` fails with an `EmmettError` naming the processor.
- Transient database errors during lock acquisition retry within the same 40-second window and stay transient if they outlast it so `resilience.retryOptions` can retry startup; non-transient errors end the wait immediately.
- Each acquisition attempt runs in its own short transaction, so no database connection is held open while waiting.

::: warning Rolling upgrades from versions without lock renewal
Lock expiry is evaluated using the timeout of the instance trying to acquire the lock. Versions released before processor lock renewal existed used a 300-second default and did not renew idle locks. During a rolling upgrade from such a version, set `lock: { timeoutSeconds: 300 }` on your processors (or `lockTimeoutSeconds: 300` when constructing `postgreSQLProcessorLock` or `sqliteProcessorLock` directly) until every running instance has been upgraded to a version with lock renewal.
:::

### Production Setup: Stable `processorInstanceId` {#processor-instance-id}

Set a stable `processorInstanceId` per process in production, such as a Kubernetes StatefulSet pod name or a stable worker identifier:

```typescript
import { postgreSQLEventStoreConsumer } from '@event-driven-io/emmett-postgresql';
import { pgEventStoreDriver } from '@event-driven-io/emmett-postgresql/pg';

const consumer = postgreSQLEventStoreConsumer({
  driver: pgEventStoreDriver,
  connectionString,
});

consumer.reactor({
  processorId: 'order-notifications',
  processorInstanceId: process.env.POD_NAME,
  eachMessage: async (event) => {
    // handle event
  },
});
```

Because a lock is always granted immediately to its current owner, a process restarted with the same `processorInstanceId` after a crash reclaims its lock right away instead of waiting 30 seconds for the previous lease to expire. Never run two live processes with the same `processorInstanceId` at the same time, because the lock treats them as the same owner. When `processorInstanceId` is omitted, Emmett generates a unique id per process start, which is safe for rolling deployments and waits for the lock timeout after a crash.

## See Also {#see-also}

- [Error Handling](/guides/error-handling) - handler retries, consumer read resilience, and Problem Details
- [Fastify Integration](/frameworks/fastify) - Fastify entry-point shutdown setup
- [Express.js Integration](/frameworks/expressjs) - Express server setup and shutdown
- [Hono Integration](/frameworks/honojs) - Hono server setup and shutdown
