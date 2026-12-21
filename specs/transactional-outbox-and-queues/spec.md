# Transactional Outbox and Queues

Revision: 34

## Problem Statement

Emmett's PostgreSQL and SQLite event store consumers use a singleton checkpoint processor model backed by `emt_processors`. Only one instance of a processor holds the lock and advances the checkpoint at a time, and each handler batch runs inside the same database transaction as the checkpoint write.

In serverless and multi-worker deployments such as AWS Lambda or Cloudflare Workers, that design creates four concrete limits:

1. Parallel workers cannot drain a deep backlog (for example, 50,000 messages) at the same time because the singleton lock serializes work to one instance.
2. Calling an external broker such as AWS SQS from a reactor holds a database transaction open across network I/O. That pins pooled connections behind AWS RDS Proxy or PgBouncer, holds back PostgreSQL's `pg_snapshot_xmin` horizon, blocks SQLite WAL writers, and cannot run on Cloudflare D1 where interactive SQL transactions do not exist.
3. If a worker crashes before releasing ownership, the default 300-second lock timeout blocks progress until expiry. At the same time, `emt_processors` ownership is not refreshed while idle and `store_processor_checkpoint` did not verify `processor_instance_id`, which allowed split-brain overwrites after idle expiry (issue `#474`).
4. Applications that need durable competing-consumer queues, delayed commands, or a transactional outbox without Event Sourcing have no durable queue primitive in Emmett, and processors have no shared opt-in dead-letter mechanism for isolating poison messages.

Stopping and closing are not ordered either (issue `#485`). A second `stop()` or `close()` returns while the first stop is still closing processors. So when an event store closes its pool at the same moment, the pool ends before the processor has released its lock, and the `emt_processors` row stays `running` until the lock timeout. A `start()` during a running stop starts a second run next to the stopping one, and the next `stop()` never resolves. A crashed instance blocks a restart for the full 300-second default lock timeout, and the consumer start fails at once instead of waiting for that lock to expire.

The goal is to add durable transactional outbox and message queue support across `emmett`, `emmett-postgresql`, and `emmett-sqlite` (`sqlite3`, Cloudflare `d1`, and Cloudflare `durableObject`) that fits Emmett's Consumer and Processor model, runs safely behind AWS RDS Proxy and PgBouncer transaction pooling, supports parallel serverless draining, fixes `#474` processor lock ownership, orders consumer and processor stop and close so locks are released before pools close (`#485`), adds checkpoint rewinding (`Checkpointer.reset`), adds opt-in processor-owned dead-lettering, and emits full OpenTelemetry telemetry.

Part of this work is already on `main`. PR `#480` added processor lock renewal, checkpoint fencing on `processor_instance_id`, the additive `_v2` lock and checkpoint functions, schema-scoped lock keys, opt-in `sqliteProcessorLock` and `Checkpointer.reset`; it closes `#474`. PR `#484` added staged graceful shutdown (the `entryPoints`, `work` and `resources` steps), `await using` on event stores, consumers and processors, `hooks` on every consumer, and event stores that close the consumers they created. This spec keeps those decisions. Criteria 10.1–10.8 and the `Checkpointer.reset` parts of 8.3–8.5 describe behaviour already on `main` and must keep passing; the `type: 'stream'` parts of 8.3–8.5 are new. Where this spec changes merged code, it says so: the 30-second lock timeout, the lock wait at start, the nested `retry` of `LockAcquisitionPolicy`, the drivers no longer filling in a `fail` policy, processors no longer registering their own SIGTERM listener (a processor started without a consumer no longer closes on SIGTERM), `start()` after `close()` rejecting instead of starting again (the PR `#484` restart test is replaced), and a processor's per-run cleanup moving from `close()` to the new `stop()`.

## Solution

Emmett adds two core building blocks across `emmett` (in-memory), `emmett-postgresql`, and `emmett-sqlite` (`sqlite3`, Cloudflare `d1`, and Cloudflare `durableObject`): `MessageQueue` and `QueueConsumer`. They work both as a transactional outbox paired with an Event Store and standalone without Event Sourcing.

### 1. Producing messages and fast-path outbox

Messages enter a queue in two ways:

- **Transactional outbox with an Event Store:** Attach `forwardToQueue` to Event Store `hooks`. Appended domain events and outbox rows commit or roll back together in one atomic unit (one database transaction on PostgreSQL, `sqlite3`, and Cloudflare `durableObject`, or one atomic batch on Cloudflare `d1`). Hooks accept either a single object or an array executed in registration order. Inside `withSession({ transaction: true })`, `onAfterCommit` buffers until the outermost transaction commits and drops on rollback. Inside a caller-managed transaction (`withSession({ transaction: existingTx })`), `onAfterCommit` and `publishAfterCommit` do not run and outbox rows are inserted ready immediately (`visible_at = now`, zero grace delay).
- **Optional fast-path delivery (`publishAfterCommit`):** When configured on `forwardToQueue`, outbox rows are inserted with a short grace delay (`gracePeriodInMs`, default `60_000` ms). Right after the transaction commits, `publishAfterCommit` runs outside any database transaction and batch-deletes accepted rows. On the healthy path, no `UPDATE` statement runs. If `publishAfterCommit` throws or returns a partial failure, the already-committed append still succeeds and any leftover rows become claimable automatically after `gracePeriodInMs`.
- **Standalone queues:** Call `queue.enqueue(queueName, messages, options)` directly for commands or events, optionally inside an application database transaction and with `delayInMs` or `deliverAt`, without creating `emt_messages`.

### 2. One table, two queue modes

Emmett adds **one new table (`emt_queue_messages`)** and **extends one existing table (`emt_processors`)**. There are no separate `emt_dead_letters`, `emt_deliveries`, or `emt_outbox` tables. Competing queues, append-only streams, and dead-letter queues all share `emt_queue_messages`. That keeps Event Store plus outbox writes to two tables (one table standalone), avoids extra lookup indexes and extra batch statements on SQLite and Cloudflare D1, and lets operators inspect, delete, and move dead-letter rows with the same `MessageQueue` API.

Every named queue runs in one of two modes:

- **Competing queue (`type: 'queue'`, default):** Workers claim disjoint batches in parallel under short time-bounded leases (`visible_at` and `lease_token`), run `reactor` handlers or external broker calls outside any database transaction, and delete completed rows on ack so the active table stays small. Queues support parallel delivery (`ordering: 'standard'`) or per-`stream_id` FIFO delivery (`ordering: 'fifo'`), where only the oldest remaining row of each `stream_id` can be claimed while different streams run in parallel. Consumers use Emmett's standard `start()` lifecycle — either continuously or drain-and-exit with `stopWhen: { noMessagesLeft: true }`.
- **Append-only stream (`type: 'stream'`):** Rows are inserted with `visible_at`, `receive_count`, and `lease_token` set to `NULL` and stay in the table after consumption. Independent processors read rows in commit order and track their own checkpoints in `emt_processors` under `partition = 'emt:queue:<queue_name>'`, supporting multiple consumers and checkpoint rewinding.

### 3. Consuming with pure Emmett processors

`QueueConsumer` plugs into Emmett's existing `reactor`, `projector`, and `workflowProcessor`. Handlers stay pure: they receive typed channel metadata (`message.metadata.channel`) and return normal processor results (or throw) without touching lease tokens or calling `ack`/`nack`. For `type: 'queue'` `eachBatch` handlers and `publishAfterCommit`, handlers may also return `{ type: 'PARTIAL', failedMessages }` so accepted items delete while failed items retry; offset consumers cannot return `PARTIAL` at compile time.

`QueueConsumer` keeps Emmett's standard `MessageConsumer` lifecycle (`start()`, `stop()`, `close()`, `whenStarted()`, `status`, `isRunning`, `consumerId`, `processors`) and dumb-consumer / smart-processor boundary:

- **Consumer (`QueueConsumer`)** claims batches in a short database step (committed before delivery), delivers batches to registered processors, owns optional background lease renewal (`autoRenewLease`, default `false`, every `leaseTimeoutInMs / 3`, capped by `maxLeaseDurationInMs`), handles graceful `signal` / `stop()` shutdown (passing `context.signal` to handlers, finishing and settling the in-flight batch, and claiming no new batches), and settles rows (`ack`, `nack`, or `lease_token`-fenced dead-letter move) after processors return.
- **Processors (`reactor`, `projector`, `workflowProcessor`)** own their own `processingScope` and target storage. On `type: 'queue'`, `reactor` runs with no database transaction (safe for SQS/HTTP), while PostgreSQL and SQLite `projector` processors open their own short database transaction per batch on their target pool (without a checkpointer on `type: 'queue'`, and with a checkpointer on `type: 'stream'`). Handlers receive `context.session.queue` (always) and `context.session.messageStore` (when configured); registering `workflowProcessor` without `messageStore` throws immediately.
- **Multi-processor settlement on `type: 'queue'`:** for each message in a batch, if all processors succeed or skip, delete the row; if every processor either succeeded, skipped, or dead-lettered, write the dead-letter row(s) and delete the source row under one `lease_token` fence; if any processor failed transiently (or failed without dead-lettering enabled), nack the row with backoff while still recording any dead-letter rows from processors that dead-lettered. `{ type: 'STOP' }` without an error stops only that processor (stopping the consumer only when all processors become inactive); `{ type: 'STOP', error }` settles as a message failure (`nack` / DLQ) without killing the worker. The message that returned a plain `STOP` counts as handled by that processor, as its checkpoint does on Event Store consumers. Later messages are settled by the processors still active, so a row deleted while a processor is stopped does not reach it after a restart; a processor that must see every message uses a `type: 'stream'` queue or an Event Store consumer.
- **Failed claims, settles and lease renewals:** A claim and a settle (`ack`, `nack`, or the dead-letter move with its source-row delete) run on the queue's database and go through the consumer's `resilience.retryOptions`, like an Event Store consumer's read: by default transient errors are retried with back-off and jitter and no time limit, and a non-transient error ends the run and `start()` rejects. None of the six database-backed queues researched (pg-boss, River, Oban, Graphile Worker, Solid Queue, Wolverine) stops claiming after a time limit ([Queue Claim and Settle Errors](queue-claim-and-settle-errors/findings.md)). A settle that changes 0 rows, because another worker reclaimed the row after its lease expired, is not an error. Lease renewal follows processor lock renewal: a few quick retries of transient errors, then an error log; if renewal keeps failing, the lease lapses, the row is redelivered, and `lease_token` fencing makes the late settle change nothing. Like a processor's lock renewal, lease renewal goes on while a stop lets the in-flight batch finish, and ends once the batch is settled or the run has ended.

### 4. Opt-in dead-lettering, checkpoint rewind, and reliable locks

- **Opt-in processor-owned dead-lettering:** Dead-lettering is off by default everywhere so messages are never moved silently. Without `deadLetter`, offset consumers stop on unhandled errors and `type: 'queue'` consumers nack with exponential backoff. When enabled (`deadLetter: true` on `QueueConsumer` or `{ queue, deadLetterQueue?, policy? }` on any processor), a message dead-letters when `attempt >= (afterAttempts ?? 1) && shouldDeadLetter(error, message, attempt)`:
  - On `type: 'queue'`, `reactor` runs fast in-process retries for transient errors first, then falls back to database `nackBackoff`. Non-transient errors skip in-process retries and check `DeadLetterPolicy` against database `receive_count`. Moving a failing head row to the DLQ unblocks newer rows of that `stream_id` on `'fifo'` queues. An optional `maxReceiveCount` on the queue also moves crash-looping rows to the DLQ during `claim`.
  - On Event Store and `type: 'stream'` consumers, `attempt` is the processor's in-process attempt count (retrying dead-letterable errors in-process while `attempt < afterAttempts` regardless of `isTransientError`). Mid-batch dead-lettering uses zero `SAVEPOINT`s: the processor rolls back the failed batch transaction, commits any clean prefix in a fresh transaction, enqueues the failing message to the DLQ atomically with advancing `emt_processors` past it (so the DLQ queue must use the same connection as the processor's checkpoints, and a processor whose DLQ queue uses another one fails to start; MongoDB and EventStoreDB have no queue in this work, so their processors fail to start when given `deadLetter`, and an in-memory processor's DLQ queue must use the same `InMemoryDatabase` as its checkpoints), and continues with the rest of the batch. For `eachBatch` handlers (such as `projector`) that throw without identifying the failing message, the processor falls back to processing that batch one message at a time to isolate the failing item cleanly.
- **Checkpoint rewind (`Checkpointer.reset`, on `main` since PR `#480`):** Required `reset` across all five checkpointers (InMemory, PostgreSQL, SQLite, MongoDB, EventStoreDB) resets a processor to `'BEGINNING'` or to a specific checkpoint. On existing `emt_processors` rows, reset preserves `processor_instance_id` so a live running processor receives `'MISMATCH'` (not `'TAKEN_OVER'`), rolls back its batch transaction, and stops cleanly without retrying or overwriting the reset checkpoint.
- **Reliable processor locks (`#474`, on `main` since PR `#480`):** Offset processors refresh their `emt_processors` lease via throttled `ProcessorLock.renew` while idle or handling long batches and verify `processor_instance_id` on checkpoint writes whenever a database lock (`postgreSQLProcessorLock` or opt-in `sqliteProcessorLock`) is active, returning `'TAKEN_OVER'` on mismatch. Unlocked SQLite processors execute zero lock queries and skip instance-ID fencing so restarts never hit false `'TAKEN_OVER'` failures.
- **Ordered stop and close (`#485`):** `stop()`, `close()`, restarts, shutdown, and the lock defaults are described in section 5.

```mermaid
flowchart LR
  App["App / EventStore.appendToStream"] -->|"Atomic tx (or D1 batch)"| ES["Event Store (optional)"]
  App -->|"forwardToQueue / enqueue"| Q["MessageQueue (emt_queue_messages)"]
  App -.->|"Optional publishAfterCommit"| Broker["External Broker / Handler"]
  Broker -.->|"Batch DELETE on success"| Q
  Q -->|"type: 'queue' (short lease)"| QC["QueueConsumer + Processors"]
  QC -->|"External I/O outside DB tx"| Broker
  QC -->|"Fenced Ack / Nack / Opt-in DLQ"| Q
  Q -->|"type: 'stream' (offset)"| SC["Stream Consumer + Processors"]
  SC -->|"Checkpoints, lock renew & rewind"| Proc["emt_processors"]
  SC -->|"Opt-in atomic DLQ + checkpoint"| Q
```

### 5. Stopping, closing, and restarting consumers (`#485`)

A consumer reads messages and passes them to its processors. Everything it does between `start()` and the moment it stops is one **run**. `stop()` ends the run, and the same consumer can then `start()` a new one. `close()` ends the run and disposes the consumer: it closes its processors and its source, and a later `start()` rejects with an `EmmettError`. Processors split the same way: `stop()` releases what the run opened, and `close()` also releases what the processor opened for itself, such as its own connection pool.

**What a stop waits for.** Every stop is graceful, for every consumer:

1. The consumer reads or claims no new batch, and the handlers' `context.signal` is aborted, so a long handler can end its work early on its own.
2. The batch in progress finishes. An Event Store consumer stores its checkpoint; a `QueueConsumer` settles the batch. A batch that is waiting between retries stops retrying; it is handled again on the next start, or redelivered when its lease expires.
3. Each processor stops: it clears its lock renewal timer, rejects pending `whenProcessed` waits, drops its cached checkpoint, and releases its lock.

Only then does `stop()` resolve, and every `stop()` and `close()` called in the meantime waits for the same run. This fixes `#485`: when the consumer's `stop()` and the store's `close()` run together, both wait until the locks are released, and only then does the store end its pool. Releasing a lock is one short query, so a normal stop takes as long as the batch in progress plus a few milliseconds. A batch too slow to finish is cut off only by the process, through `exitOnShutdown({ timeoutInMs })`.

```text
consumer.start()             run 1 handles batches
consumer.stop()   ─┐         no new batch; the batch in progress finishes and stores its checkpoint
store.close()     ─┤ wait    each processor releases its lock
                   └───────► both resolve; the store then ends its pool
consumer2.start()            a consumer on a new store gets the lock at once
```

**Close order.** `close()` stops the run, then closes each processor (running its `onClose` hook and closing a pool the processor created itself), then closes the source, then runs the consumer's `onClose` hook, where a consumer closes a pool it created. Processors therefore close while the pools they share are still open. `close()` also closes the processors of a consumer that never started, and it runs once.

**Overlapping calls.** What a caller gets depends on the order of the calls, not on how long a stop takes:

- `start()` during a running stop waits for the stop to end, then starts a new run with fresh locks and start positions.
- `stop()` or `close()` while `start()` is still starting, whether it waits for a lock or for an earlier stop, cancels that start. Lock waits end at once, locks already acquired are released, `start()` resolves without starting, and `whenStarted()` rejects with an `EmmettError` saying the consumer was stopped before it started.
- `start()` after `close()` rejects with an `EmmettError`, on consumers and on processors. A processor starts again only after `stop()`.
- A `start()` called while another `start()` already waits, for a stop or for locks, returns that start's promise, so one stop is followed by one new run.
- However a run ends, by `stop()`, by `close()`, or because a processor failed to start, it first aborts its signal. Every lock wait still running then ends at once, and every lock already acquired is released, so no processor can get a lock after its run has ended.

**Consumer status.** A consumer reports a `status` that moves one step at a time, never jumping:

```text
'stopped' → 'starting' → 'running' → 'stopping' → 'stopped'
close():   [running consumer: 'stopping' → 'stopped' →] 'closing' → 'closed'
```

- `'stopped'`: before the first start, after each stop, and after a run or a start that ended on its own.
- `'starting'`: the whole `start()`: `init`, start positions, processor locks, and the consumer's `resilience` retries of a failed start.
- `'running'`: the run handles batches.
- `'stopping'`: the batch in progress finishes, checkpoints are stored or the batch is settled, and locks are released.
- `'closing'`: after the stop has ended, the processors, the source and the `onClose` hook close. A `start()` during `'closing'` rejects with an `EmmettError`, as after `close()`.
- `'closed'`: the close has ended.

A `start()` called during a stop leaves `status` at `'stopping'`; when the stop has ended, `status` moves to `'stopped'` and then `'starting'`. A failed step of that stop does not cancel the waiting `start()`: `stop()` rejects at the end, and the new run starts. A lock whose release failed is handled like any lock still held at start: the same processor keeps its instance id within a process, so it takes the lock back at once, and if the database is still failing, the lock query's transient errors are retried within the lock wait (Q95). A `stop()` or `close()` that cancels a start moves it from `'starting'` to `'stopping'`, where lock waits end and acquired locks are released, and then to `'stopped'`; a `close()` then goes on to `'closing'` and `'closed'`. A run that ends on its own, because of `stopWhen`, because every processor became inactive, or because of an error that ends the run, runs the same stop steps as `stop()` and moves from `'running'` to `'stopping'` and then to `'stopped'`; a start that fails also runs them and moves from `'starting'` to `'stopping'` and then to `'stopped'`, as a cancelled start does (Q90). `start()` returns only after those steps have finished, as today: the processors are stopped and their locks are released (Q92). If `onStop` started a new run, that run is already going when `start()` returns (Q100). `isRunning` is `true` while `status` is `'starting'`, `'running'` or `'stopping'`, so it stays `true` until a stop has fully ended. Each time a stop has ended, also when the run stopped on its own or a start failed, the consumer calls `hooks.onStop` while `status` is `'stopped'`, before `close()` moves on to `'closing'` and before a waiting `start()` moves to `'starting'`; it tells the application that the consumer stopped, and lets a test read the `'stopped'` step (Q91). A readiness check can report `'starting'` during the lock wait of a rolling deploy and alert only on `'stopped'`. Processors keep `isActive` and get no status, because only consumers start them.

**Shutdown on SIGTERM.** Only consumers listen for SIGTERM; processors register no listener of their own, because only consumers start processors. On SIGTERM, a consumer closes in the `work` shutdown step as described above, so event stores end their pools only in the later `resources` step.

**When a lock release fails.** If the release query fails, for example because the database restarted, the processor logs an error, `emmett.processor.lock.release.exception`, that names it and says the lock stays held until it expires. The processor still runs `onClose` and closes its own pool, the other processors still stop, and once every step has run `stop()` and `close()` reject with the release error, as for any failed step (Q94). The release is not retried: the lock expires after its timeout, and a restart with the same `processorInstanceId` takes it back at once. Tools that hold leases (River, Oban, AWS KCL, Azure Event Hubs) also record failed lock operations, keep running, and rely on lease expiry.

**When any stop or close step fails.** Every stop and close step runs, whatever fails before it: the processors stop, each lock release, `onStop`, the processors' `onClose`, closing the source, the consumer's `onClose` and closing the pools. Each failure is recorded in telemetry: the step's span gets status Error with `error.type`, and an `error` log named after the span is written, such as `emmett.processor.lock.release.exception` or `emmett.consumer.hooks.on_stop.exception`. When all steps have run, the call that waited rejects: `stop()`, `close()`, or `start()` when the run stopped on its own or the start failed. It rejects with the error when one step failed, and with an `AggregateError` holding every error when several failed. An error that ended the run or failed the start counts the same way: `start()` rejects with it alone when no step failed, and with an `AggregateError` when a step failed too (Q101). `status` still reaches `'stopped'`, or `'closed'` for `close()`. Most libraries researched run every step. Fewer reject at the end: Graphile Worker throws an `AggregateError` and the .NET Generic Host an `AggregateException` after every step ran, and Fastify's `onClose` rejects `close()` at the end; BullMQ, Spring, NestJS and Erlang supervisors only report the errors ([Stop and Close Step Failures](stop-and-close-step-failures/findings.md)) (Q94).

**Lifecycle calls inside the consumer's own stop or close.** `onStop`, `onClose` and a processor's `onClose` run as steps of a stop or close, and the call that started it waits for them. If such a step awaits `close()`, `stop()` or `start()` on the same consumer, that call would wait for the running stop or close, which waits for the step, and both would hang. Where the runtime can use `AsyncLocalStorage`, every consumer creates a re-entrancy context by default, as Dumbo's SQLite pool creates its `connectionContext`, and runs its stop and close steps inside it (Q99). A call made from those steps is then detected and reuses the running sequence, as a nested `withConnection` in Dumbo reuses the active connection: it does not run the steps itself and returns at once. It cannot return the running promise, because that promise waits for the step that made the call (Q96). A call counts as nested only while the sequence that made it is still running. `AsyncLocalStorage` also passes the context to work a step leaves behind, such as a timer that calls `start()` later, so the consumer marks the sequence as ended when it ends, and a later call runs as a normal call. A new run that the sequence starts runs outside the context. Once `close()` has been called, every later step is a step of the close: also `onStop` of the stop that `close()` runs first, and of a `stop()` that was already running when `close()` was called.

- `stop()` from a step of a stop, `stop()` or `close()` from a step of a close: the call returns at once, and the running sequence goes on as planned.
- `close()` from a step of a stop, also a stop of a run that ended on its own: the call returns at once, and after `onStop` the running sequence goes on to the close steps: `'closing'`, the processors' `onClose`, the source, the consumer's `onClose`, the pools, `'closed'`. The outer caller (`stop()`, or `start()` for a run that ended on its own) waits for those steps too, gets their errors under the failure rule above, and resolves with `status` `'closed'`.
- `start()` from `onStop` of a stop that is not part of a close: the call returns at once, and after `onStop` the running sequence starts a new run, as a `start()` that waited for the stop does. The outer `stop()` resolves after `onStop`. Nobody awaits the new run: its start is seen through `whenStarted()`, and its errors are recorded in telemetry (Q97). When the run ended on its own or the start failed, the call that waits is the first `start()`: it also settles after `onStop`, and resolves or rejects with the run or start error, as without a nested call. The sequence starts the new run before that `start()` settles, so `status` and `whenStarted()` already refer to the new run when it settles. The consumer catches the new run's promise, so its errors are recorded in telemetry and never become an unhandled rejection (Q100).
- `start()` from a step of a close rejects at once with an `EmmettError`, as any `start()` during or after `close()` does.

A restart from `onStop` after a failed start is not limited; the JSDoc of `onStop` and the Resilience guide point to the consumer's `resilience` policy for retrying a failed start with back-off (Q101). Where the runtime has no `node:async_hooks`, nothing is detected. The JSDoc of `onStop` and `onClose` and the Resilience guide say not to await `close()`, `stop()` or `start()` of the same consumer inside them. No library researched detects such a call; those that await their hooks, such as Fastify and NestJS, hang, and KafkaJS reports the same hang for `stop()` inside its message handler ([Re-entrant Lifecycle Calls](reentrant-lifecycle-calls/findings.md)).

**Lock timeout and waiting for a lock.** Lock renewal (`#474`) makes a short lease safe, so `postgreSQLProcessorLock` and `sqliteProcessorLock` default to a 30-second lock timeout, renewed every 10 seconds. The old 300-second default was set before renewal existed. Tools that renew their leases use similar values: Kubernetes `client-go` 15 s, River 5 s, Oban 30 s, BullMQ 30 s, AWS KCL 10 s, Azure Event Hubs 60 s. Expiry is judged with the timeout of the instance that tries to take the lock, and versions before lock renewal do not renew an idle lock. During a rolling upgrade from such a version, a new instance can take a lock 30 s after an old instance's last write while the old instance keeps handling. This is accepted: the Resilience guide's upgrade note says to set `lockTimeoutSeconds: 300` until every instance runs a version with lock renewal (Q80).

When a consumer starts and finds a lock held, it keeps trying for one lock timeout plus one renewal interval, 40 seconds by default. It retries like Emmett's other retries, with back-off and jitter: the waits grow 1.5 times from 100 ms up to 5 s, each multiplied by a random factor between 1 and 2, so instances started together do not query the lock at the same moment. The tries stop once 40 seconds have passed since the first one. A lock left by a crashed instance stops being renewed and expires within that window, so the start gets it. A lock that a live instance keeps renewing does not expire, so `processor.start()` throws an `EmmettError` naming the processor, and the start fails. A lock query that throws a transient error, for example while the database restarts, is retried within the same 40 seconds, as Emmett's other retry defaults retry transient errors; any other error ends the wait at once. A thrown error that ends the wait reaches the consumer as an Emmett error, mapped the way Emmett maps other errors, so an outage longer than 40 seconds stays transient and the consumer's start retry tries again. Every retry, after a held lock or after a transient error, logs a warning. Whatever ends the wait without the lock, the start is an error. `rebuildPostgreSQLProjections` keeps its default of 100 tries, about 8 minutes: a rebuild registers its projections under the same processor ids as the running projectors, so it usually waits for the projectors of the previous deployment to stop. `rebuildSQLiteProjections` has no lock option, as SQLite locks are opt-in, so it gets no such default. Each try runs in its own short transaction, and no connection or transaction is held between tries.

**Instance identity.** `processorInstanceId` names the owner of a lock. Set a stable id per process, such as a Kubernetes StatefulSet pod name: a process restarted after a crash then takes its lock back at once, because the lock is always granted to its current owner. One id must never run in two live processes at once, as the lock cannot tell them apart. Without a configured id, Emmett generates a random id per process start, which waits for the lock timeout after a crash.

**Serverless.** A serverless invocation gets no SIGTERM when its time runs out, so a draining consumer has to be told when to stop. `QueueConsumer` takes a `signal` option, and aborting it does the same as `stop()`. A consumer created per invocation looks like this:

```ts
export const handler = async (event: unknown, context: Context) => {
  await using consumer = postgreSQLQueueConsumer({
    queue,
    queueName: 'orders',
    stopWhen: { noMessagesLeft: true },
    signal: AbortSignal.timeout(context.getRemainingTimeInMillis() - 5_000),
  });
  consumer.reactor({ processorId: 'order-notifications', eachMessage: notifyCustomer });
  await consumer.start();
};
```

`start()` resolves when the queue is empty or the signal fires, and `await using` closes the consumer before the handler returns. The caller's `queue` stays open for the next invocation.

**Documentation.** A new framework-independent Resilience guide describes all of this, together with the graceful shutdown section moved out of the Fastify guide.

## Acceptance criteria

Transactional Outbox and Queues

1. Developer atomically enqueues outbox messages alongside `eventStore.appendToStream` using `forwardToQueue` across PostgreSQL and all three SQLite drivers.
   1.1. GIVEN a PostgreSQL, `sqlite3`, or Cloudflare `durableObject` event store configured with `hooks: forwardToQueue(queue, { queue: 'orders-outbox' })` WHEN `eventStore.appendToStream('order-1', [{ type: 'OrderPlaced', data: { total: 42 } }])` commits THEN `emt_messages` contains the `OrderPlaced` event at stream position `1` AND `emt_queue_messages` contains 1 row for `queue_name = 'orders-outbox'` with `stream_id = 'order-1'`, `message_type = 'OrderPlaced'`, and `message_data = { total: 42 }`.
   1.2. GIVEN a PostgreSQL, `sqlite3`, or Cloudflare `durableObject` event store configured with `hooks: [forwardToQueue(queue, { queue: 'orders-outbox' }), { onBeforeCommit: throwingHook }]` WHEN `eventStore.appendToStream('order-1', [event])` fails and rolls back THEN `emt_messages` has 0 rows for `'order-1'` AND `emt_queue_messages` has 0 rows for `'orders-outbox'`.
   1.3. GIVEN a Cloudflare `d1` event store (`supportsTransactions = false`) configured with `hooks: forwardToQueue(queue, { queue: 'orders-outbox' })` WHEN `eventStore.appendToStream('order-1', thirtyEvents)` executes (30 events, exceeding D1's 100-bound-parameter ceiling without `json_each`) THEN all 30 rows are atomically written to `emt_streams`, `emt_messages`, and `emt_queue_messages` inside one `execute.batchCommand` call without hitting D1's parameter limit AND when an append fails with `ExpectedVersionConflictError` then 0 rows are inserted into `emt_messages` and 0 rows are inserted into `emt_queue_messages`.
   1.4. GIVEN an event store configured with `hooks: forwardToQueue(queue, { queue: 'orders-outbox', filter: (m) => m.type === 'OrderPlaced', map: (m) => ({ ...m, type: 'OrderPlacedIntegration' }) })` WHEN `appendToStream` appends `OrderCreated` and `OrderPlaced` THEN `emt_queue_messages` contains only 1 row with `message_type = 'OrderPlacedIntegration'`.
   1.5. GIVEN an event store configured with `hooks: [{ onBeforeCommit: userBeforeHook, onAfterCommit: userAfterHook }, forwardToQueue(queue, { queue: 'orders-outbox' })]` WHEN `appendToStream` commits THEN `userBeforeHook` runs before `forwardToQueue`'s `onBeforeCommit`, and `userAfterHook` runs before `forwardToQueue`'s `onAfterCommit`.
   1.6. GIVEN a processor running inside `eventStoreConsumer` that appends a new event via `context.session.messageStore.appendToStream` on an event store with `forwardToQueue(queue, { queue: 'orders-outbox', publishAfterCommit, gracePeriodInMs: 60_000 })` WHEN the processor transaction commits THEN the appended event is atomically inserted into `emt_queue_messages` with `visible_at` equal to commit time `T` (0 grace delay), `publishAfterCommit` is NOT called inside the caller-managed transaction, and starting a `stopWhen: { noMessagesLeft: true }` queue consumer at time `T` immediately claims and delivers the message.

2. Developer enables `publishAfterCommit` on `forwardToQueue` to publish immediately after commit and recover leftovers after `gracePeriodInMs`.
   2.1. GIVEN `forwardToQueue(queue, { queue: 'orders-outbox', publishAfterCommit, gracePeriodInMs: 60_000 })` WHEN `eventStore.appendToStream('order-1', [event1, event2])` commits and `publishAfterCommit` receives `[event1, event2]` and returns `void` THEN `publishAfterCommit` is invoked once after commit, both rows are deleted from `emt_queue_messages` in a single batch `DELETE`, and 0 rows remain in `emt_queue_messages`.
   2.2. GIVEN `eventStore.withSession({ transaction: true })` running two `appendToStream` calls on a transactional store (PostgreSQL, `sqlite3`, or Cloudflare `durableObject`) where the second call throws and rolls back WHEN the session finishes THEN `onAfterCommit` and `publishAfterCommit` are called 0 times and 0 rows exist in `emt_queue_messages`.
   2.3. GIVEN `eventStore.withSession({ transaction: true })` running two `appendToStream` calls on a transactional store (PostgreSQL, `sqlite3`, or Cloudflare `durableObject`) that both succeed WHEN the outer transaction commits THEN `onAfterCommit` fires once after the outer commit (not between call 1 and call 2) with all committed messages.
   2.4. GIVEN `publishAfterCommit` receives mapped `[event1, event2]` at clock time `T` and returns `{ type: 'PARTIAL', failedMessages: [{ message: event2, error }] }` WHEN `appendToStream` returns THEN `appendToStream` resolves without failing the already-committed write, `event1` is deleted from `emt_queue_messages`, `event2` remains in `emt_queue_messages` with `visible_at = T + 60_000 ms`, a `stopWhen: { noMessagesLeft: true }` consumer run at `T + 30_000 ms` claims 0 rows, and a run at `T + 60_001 ms` claims and delivers `event2`.
   2.5. GIVEN `publishAfterCommit` throws an error on `[event1, event2]` at clock time `T` WHEN `appendToStream` returns THEN `appendToStream` resolves without failing the already-committed write and both `event1` and `event2` remain in `emt_queue_messages` with `visible_at = T + 60_000 ms` until consumed at `T + 60_001 ms`.

3. Developer uses `MessageQueue` standalone without `emt_messages` to enqueue, delay, inspect, and delete messages.
   3.1. GIVEN a `PostgreSQLMessageQueue`, `SQLiteMessageQueue`, or `InMemoryMessageQueue` with no `emt_messages` table created WHEN the caller runs a business SQL write and `queue.enqueue('emails', [{ type: 'SendEmail', kind: 'Command', data: { to: 'a@b.com' } }], { transaction, streamId: 'user-7' })` inside one transaction (or via D1 session + `execute.batchCommand` on Cloudflare `d1`) and commits THEN `emt_queue_messages` contains 1 row with `queue_name = 'emails'`, `stream_id = 'user-7'`, `message_kind = 'C'`, `receive_count = 0`, and `lease_token = NULL`.
   3.2. GIVEN `queue.enqueue('emails', [command])` called without an explicit `streamId` WHEN the row is stored THEN `stream_id` defaults to `'emails'` (`queue_name`) and is never `NULL`.
   3.3. GIVEN `queue.enqueue('emails', [command], { delayInMs: 15_000 })` at clock time `T` WHEN a `stopWhen: { noMessagesLeft: true }` consumer runs at `T + 5_000 ms` THEN 0 messages are claimed, AND WHEN it runs at `T + 15_000 ms` THEN the 1 command is claimed and delivered.
   3.4. GIVEN `queue.enqueue('emails', [command], { deliverAt: new Date(T + 20_000) })` at clock time `T` WHEN a `stopWhen: { noMessagesLeft: true }` consumer runs at `T + 19_999 ms` THEN 0 messages are claimed, AND WHEN it runs at `T + 20_000 ms` THEN the 1 command is claimed and delivered.
   3.5. GIVEN 3 messages enqueued in `'emails'` at padded positions `'0000000000000000001'`, `'0000000000000000002'`, and `'0000000000000000003'` WHEN `queue.peek('emails', { limit: 2 })` is called THEN the first 2 messages are returned in ascending `seq` order without claiming or modifying leases, AND calling `queue.peek('emails', { afterPosition: '0000000000000000002', limit: 2 })` returns only the 3rd message, AND calling `queue.delete('emails', ['0000000000000000001'])` deletes only the 1st message leaving 2 rows.
   3.6. GIVEN 2 messages in `'emails'` WHEN `queue.move('emails', 'emails')` is called THEN it returns `{ movedCount: 0, positions: [] }` and both rows stay unchanged; AND GIVEN a `type: 'stream'` queue `'audit-stream'` WHEN `queue.move('emails', 'audit-stream')` is called THEN it throws `EmmettError` and both queues stay unchanged.

4. Workers consume a `type: 'queue'` (`ordering: 'standard'`) backlog via `start()` (continuous or `stopWhen: { noMessagesLeft: true }`) using `reactor`, `projector`, or `workflowProcessor` without holding database transactions open during `reactor` handlers.
   4.1. GIVEN 200 ready messages in PostgreSQL queue `'orders-outbox'` (`type: 'queue'`, `ordering: 'standard'`, `claimMode: 'competing'`) WHEN 4 `postgreSQLQueueConsumer` instances configured with `stopWhen: { noMessagesLeft: true }` and `batchSize: 50` invoke `start()` concurrently THEN all 200 messages are processed across the 4 consumers in parallel with disjoint batches (each `messageId` processed exactly once when handlers succeed), 0 messages remain in `emt_queue_messages`, and each consumer terminates once no ready messages remain.
   4.2. GIVEN a `postgreSQLQueueConsumer` or `sqliteQueueConsumer` whose `reactor` `eachBatch` handler pauses on an async external call WHEN the handler is executing THEN no PostgreSQL transaction or SQLite write lock is held open during the handler call, allowing concurrent `enqueue` and competing consumer `start()` operations on the same database to complete without waiting for the handler.
   4.3. GIVEN a `queueConsumer` configured with `stopWhen: { noMessagesLeft: true }`, `batchSize: 50`, and `signal` from an `AbortController` with 100 messages waiting WHEN `signal` aborts while the first batch of 50 is in flight THEN the consumer passes `signal` to handlers, waits for the first batch to finish and settle (deleting all 50 acknowledged rows), claims 0 additional batches (leaving the remaining 50 rows untouched), and resolves cleanly.
   4.4. GIVEN a `queueConsumer` started with `start()` on an empty `type: 'queue'` with default polling (`pullingFrequencyInMs: 50`, backoff `2x` up to `250`) WHEN the consumer polls while empty THEN poll wait intervals back off from `50 ms` to `100 ms` to `200 ms` to `250 ms`, AND WHEN a new message is enqueued it is processed and acked, AND WHEN `stop()` and `close()` are called the polling loop terminates cleanly.
   4.5. GIVEN a `sqlite3` WAL `sqliteQueueConsumer` polling an empty queue WHEN two consecutive empty polls run THEN the second poll executes a read-only `SELECT` probe (`wasEmpty`) without starting a `BEGIN IMMEDIATE` write transaction and completes immediately even while a second connection holds an open `BEGIN IMMEDIATE` write lock.
   4.6. GIVEN a Cloudflare `durableObject` `SQLiteMessageQueue` and `sqliteQueueConsumer` configured with `onScheduleAlarm` and `stopWhen: { noMessagesLeft: true }` WHEN `enqueue` inserts a message ready at `T + 10_000 ms`, WHEN `nack` reschedules a message to `T + 15_000 ms`, and WHEN `start()` finishes with a delayed message remaining at `T + 20_000 ms` THEN `onScheduleAlarm` is invoked with `new Date(T + 10_000)`, `new Date(T + 15_000)`, and `new Date(T + 20_000)` respectively.
   4.7. GIVEN a `sqliteQueueConsumer` (`stopWhen: { noMessagesLeft: true }`) consuming `'orders-outbox'` from 5 messages down to 0 messages WHEN a 6th message is subsequently enqueued THEN its assigned `seq` is strictly greater than the 5th message's `seq` (never reusing deleted IDs because of `INTEGER PRIMARY KEY AUTOINCREMENT`).
   4.8. GIVEN a `type: 'queue'` `QueueConsumer` with two registered processors (`'p1'` with `deadLetter: true` and `'p2'` with `deadLetter: true`) consuming `[m1, m2, m3, m4]` WHEN both succeed on `m1`, `'p1'` succeeds and `'p2'` dead-letters `m2`, `'p1'` succeeds while `'p2'` fails transiently on `m3`, and `'p1'` dead-letters while `'p2'` fails transiently on `m4` THEN `m1` is deleted, `m2` is enqueued to `'dlq:orders-outbox'` and deleted from `emt_queue_messages`, `m3` is nacked with backoff and remains in `emt_queue_messages`, and `m4` writes `'p1'`'s dead-letter row into `'dlq:orders-outbox'` AND nacks `m4` with backoff in `emt_queue_messages`.
   4.9. GIVEN a `postgreSQLQueueConsumer`, `sqliteQueueConsumer`, or `inMemoryQueueConsumer` configured with an Event Store as `messageStore` (and `context.session.queue` available) WHEN a registered `workflowProcessor` consumes an `OrderPlaced` command from `'orders-intake'` and emits an `OrderConfirmed` event while a `reactor` enqueues a `SendEmail` command via `context.session.queue.enqueue('emails', ...)` THEN `OrderConfirmed` is appended to `messageStore`, `SendEmail` is enqueued in `'emails'`, and the source message in `'orders-intake'` is acknowledged.
   4.10. GIVEN a standalone `QueueConsumer` created without `messageStore` WHEN `consumer.workflowProcessor(...)` is called THEN registration immediately throws a clear Emmett error stating that `workflowProcessor` requires `messageStore`.
   4.11. GIVEN a `type: 'queue'` `QueueConsumer` with processors `'p1'` and `'p2'` that claims `[m1, m2, m3]` in one batch WHEN `'p1'` returns `{ type: 'STOP' }` on `m1` and `'p2'` handles all three THEN all three rows are deleted, `'p1'` is inactive and receives no later message, `'p2'` handles a newly enqueued message, and the consumer keeps running; AND WHEN `'p2'` then also returns `{ type: 'STOP' }` THEN the run ends and `start()` resolves.
   4.12. GIVEN a started `QueueConsumer` on an injected `scheduler` whose `claim` throws a transient error (`EmmettError` with `ServiceUnavailable`) twice and then succeeds WHEN the scheduler is advanced THEN two `warn` logs `emmett.consumer.read.retry` are written, the third claim delivers the waiting message, and the run keeps going; AND GIVEN `claim` throws a non-transient error THEN the run ends, `start()` rejects with that error, an `error` log `emmett.queue.claim.exception` is written, and `hooks.onStop` runs once and reads `status` `'stopped'`; AND GIVEN `resilience: { retryOptions: NoRetries }` and a transient claim error THEN the run ends and `start()` rejects.

5. `MessageQueue` and `QueueConsumer` enforce lease timeouts, fencing tokens, optional automatic lease renewal, and partial batch settlement on `type: 'queue'`.
   5.1. GIVEN Worker 1 claims message at position `'0000000000000000001'` with `leaseTimeoutInMs: 30_000` at clock time `T` (receiving `{ message, leaseToken: 'tok-1' }`) and never calls `ack` WHEN Worker 2 claims at `T + 10_000 ms` THEN Worker 2 receives 0 messages, AND WHEN Worker 2 claims at `T + 30_001 ms` THEN Worker 2 claims the message at position `'0000000000000000001'` with `receive_count = 2` and a new `leaseToken: 'tok-2'`.
   5.2. GIVEN Worker 1 held `'tok-1'`, its lease expired, and Worker 2 reclaimed position `'0000000000000000001'` with `'tok-2'` WHEN Worker 1 late-calls `queue.ack('orders-outbox', [{ position: '0000000000000000001', leaseToken: 'tok-1' }])`, `queue.nack('orders-outbox', [{ position: '0000000000000000001', leaseToken: 'tok-1' }])`, or `queue.renewLease('orders-outbox', [{ position: '0000000000000000001', leaseToken: 'tok-1' }])` THEN 0 rows are affected and the row remains owned by Worker 2 with `'tok-2'`.
   5.3. GIVEN Worker 1 holds a low-level claim from `queue.claim` on position `'0000000000000000001'` with `leaseToken: 'tok-1'` and `leaseTimeoutInMs: 30_000` at clock time `T` WHEN Worker 1 calls `queue.renewLease('orders-outbox', [{ position: '0000000000000000001', leaseToken: 'tok-1', leaseTimeoutInMs: 30_000 }])` at `T + 20_000 ms` THEN `renewLease` returns `1`, `visible_at` advances to `T + 50_000 ms`, and Worker 2 cannot reclaim the message at `T + 35_000 ms`.
   5.4. GIVEN a `QueueConsumer` configured with `leaseTimeoutInMs: 30_000`, `autoRenewLease: true`, and `maxLeaseDurationInMs: 75_000` handling a slow batch on an injectable `clock` WHEN the handler remains running from `T` to `T + 80_000 ms` THEN `QueueConsumer` automatically renews the batch's leases every `10_000 ms` (`Math.floor(30_000 / 3)`) so Worker 2 cannot reclaim at `T + 35_000 ms`, stops renewing once elapsed time reaches `75_000 ms` so a hung handler cannot hold the lease indefinitely, AND if a background `renewLease` call throws a transient error it retries it with `renewRetry` (default 3 retries), writing a `warn` log `emmett.queue.lease.renew.retry` per retry and, when the retries run out, an `error` log `emmett.queue.lease.renew.exception`, without crashing the in-flight handler; AND if it throws a non-transient error it writes the `error` log and stops renewing that batch while the handler keeps running; AND if it renews 0 rows (`'expired'`) it stops renewing those rows and logs nothing; AND GIVEN `stop()` is called at `T + 20_000 ms` while the handler still runs WHEN the handler finishes at `T + 50_000 ms` THEN the leases are renewed until the batch is settled, Worker 2 cannot reclaim the rows in between, and the rows are deleted.
   5.5. GIVEN a `QueueConsumer` with default `autoRenewLease: false` handling a batch WHEN `eachMessage` or `eachBatch` executes THEN handler `context` has no `lease` property (`'lease' in context === false`), `QueueConsumer` issues 0 background `renewLease` calls, and settlement is determined strictly by the handler's return value or thrown error.
   5.6. GIVEN a `reactor` with `eachBatch` on a `type: 'queue'` consumer processing 3 messages `[m1, m2, m3]` at clock time `T` (with `nackBackoff: { initialDelayInMs: 1_000, factor: 2, maxDelayInMs: 60_000, randomize: false }`) where the handler returns `{ type: 'PARTIAL', failedMessages: [{ message: m2, error: transientError }] }` WHEN the batch settles THEN `m1` and `m3` are deleted from `emt_queue_messages` and `m2` remains in `emt_queue_messages` with `visible_at = T + 1_000 ms`.
   5.7. GIVEN a `QueueConsumer` on an injected `scheduler` whose handlers succeed on `m1` and whose `ack` throws a transient error twice and then succeeds WHEN the scheduler is advanced THEN two `warn` logs `emmett.queue.ack.retry` are written, the row of `m1` is deleted, and the handlers ran once; AND GIVEN `ack` throws a non-transient error THEN the run ends, `start()` rejects, an `error` log `emmett.queue.ack.exception` is written, and `m1` is redelivered after its lease expires; AND GIVEN `stop()` is called while the `ack` retry waits THEN the wait ends at once, `stop()` resolves, and `m1` is redelivered after its lease expires; AND GIVEN the same consumer with `autoRenewLease: true` and `leaseTimeoutInMs: 30_000` WHEN `stop()` resolves while the `ack` of `m1` is unsettled THEN the lease of `m1` is not renewed again, and another worker claims `m1` once `30_000 ms` have passed since its last renewal; AND GIVEN another worker reclaimed `m1` after its lease expired WHEN the late `ack` changes 0 rows THEN no error is logged and the run continues.

6. Workers consume a `type: 'queue'` with `ordering: 'fifo'` in per-`stream_id` order while different streams run in parallel.
   6.1. GIVEN a `'fifo'` queue containing `[order-1 #1, order-1 #2, order-2 #1, order-2 #2]` WHEN Worker 1 and Worker 2 claim concurrently with `batchSize: 1` THEN Worker 1 claims `order-1 #1` and Worker 2 claims `order-2 #1` (neither claims `#2` while `#1` of the same stream is in-flight).
   6.2. GIVEN `order-1 #1` is currently in-flight (`visible_at > now`) OR nacked with a 10-second backoff delay WHEN Worker 2 claims from the `'fifo'` queue THEN `order-1 #2` is NOT claimed until `order-1 #1` is acknowledged or dead-lettered, while `order-2 #1` is claimed normally.
   6.3. GIVEN a `'fifo'` queue consumer with `deadLetter: true` where `order-1 #1` fails with a dead-letterable error and moves to `'dlq:orders-outbox'` WHEN the next claim runs on the `'fifo'` queue THEN `order-1 #2` is unblocked and immediately becomes claimable.
   6.4. GIVEN `order-1 #1` fails with an error that does NOT match `DeadLetterPolicy` (transient retry) or runs without `deadLetter` enabled WHEN `order-1 #1` is nacked with backoff THEN `order-1 #2` remains blocked behind `order-1 #1` until `order-1 #1` succeeds or is dead-lettered.

7. Operator configures PostgreSQL queue `claimMode`, dedicated per-queue partitions, and DML-only database roles.
   7.1. GIVEN a PostgreSQL queue with `claimMode: 'exclusive'` WHEN Worker 1 holds the claim transaction for `'orders-outbox'` and Worker 2 attempts to claim simultaneously THEN Worker 2 acquires `pg_try_advisory_xact_lock` = `false` and returns 0 rows without waiting or blocking.
   7.2. GIVEN a PostgreSQL queue with `claimMode: 'none'` WHEN a single worker claims rows THEN the claim SQL executes without `FOR UPDATE SKIP LOCKED` or advisory lock calls and claims eligible rows.
   7.3. GIVEN a PostgreSQL queue `'orders-outbox'` created without dedicated partition provisioning WHEN messages are enqueued and drained THEN rows are stored in `emt_queue_messages_default` and claim/stream queries use the default partition's indexes rather than a Sequential Scan.
   7.4. GIVEN PostgreSQL queue migration configured with `queues: [{ name: 'orders-outbox', type: 'queue', ordering: 'fifo' }]` OR imperative `queue.ensureQueuePartition('orders-outbox', { type: 'queue', ordering: 'fifo' })` called before enqueueing rows for `'orders-outbox'` WHEN inspected via PostgreSQL catalog and `EXPLAIN` THEN a dedicated leaf partition for `'orders-outbox'` is attached with only its policy-specific indexes (`(queue_name, visible_at, seq) WHERE visible_at IS NOT NULL` and `(queue_name, stream_id, seq) INCLUDE (visible_at) WHERE visible_at IS NOT NULL`), and the claim query plan uses an Index Scan or Index Only Scan.
   7.5. GIVEN `emt_queue_messages_default` already contains 1 row for `'orders-outbox'` WHEN `queue.ensureQueuePartition('orders-outbox', { type: 'queue' })` (or a migration listing `'orders-outbox'` in `queues`) runs THEN it rejects with a clear Emmett error without locking or moving rows out of `emt_queue_messages_default`.
   7.6. GIVEN a PostgreSQL database role with DML-only privileges (`SELECT`, `INSERT`, `UPDATE`, `DELETE`, no `CREATE`) and `autoMigration: 'None'` WHEN `getPostgreSQLMessageQueue` and `postgreSQLQueueConsumer` run against pre-migrated tables (including `emt_queue_messages_default` and `emt_processors_default`) THEN enqueue, claim, ack, nack, dead-letter, and `type: 'stream'` consumption succeed with zero DDL calls.
   7.7. GIVEN `queue.ensureQueuePartition('orders-outbox', { type: 'queue', ordering: 'fifo' })` already ran WHEN it runs again with the same policy THEN it resolves and the partition and its indexes are unchanged; AND WHEN it runs with `{ type: 'queue', ordering: 'standard' }` or `{ type: 'stream' }` THEN it throws `EmmettError` and the partition is unchanged.

8. Developer consumes a `type: 'stream'` queue through Emmett's offset consumer and rewinds checkpoints via `Checkpointer.reset`. The `Checkpointer.reset` parts of criteria 8.3–8.5 are already on `main` (PR `#480`) and must keep passing; their `type: 'stream'` parts are new.
   8.1. GIVEN 3 messages enqueued into `'audit-stream'` with `type: 'stream'` (with no `emt_messages` table created) WHEN rows are inspected in `emt_queue_messages` THEN `visible_at`, `receive_count`, and `lease_token` are all `NULL` and all 3 rows remain in `emt_queue_messages` after being processed by a `reactor` or `projector`.
   8.2. GIVEN two independent processors (`'p1'` and `'p2'`) consuming `'audit-stream'` (`type: 'stream'`) WHEN `'p1'` processes all 3 messages and `'p2'` starts later from the beginning THEN `'p2'` reads and processes all 3 messages in `(transaction_id, seq)` order (PG) or `seq` order (SQLite), each storing its checkpoint in `emt_processors` with `processor_id = 'p1'` / `'p2'` and `partition = 'emt:queue:audit-stream'` (stored in `emt_processors_default` on PG).
   8.3. GIVEN `'p1'` has checkpointed all 3 messages on `'audit-stream'` (with message 1 at `positionOfMessage1`) WHEN `consumer.resetCheckpoint('p1')`, `queue.resetCheckpoint('audit-stream', 'p1', positionOfMessage1)`, or `checkpointer.reset({ processorId: 'p1', toPosition: positionOfMessage1 })` is called and the consumer runs again THEN `'p1'` reprocesses all 3 messages (when reset to `'BEGINNING'` / omitted) or messages 2 and 3 (when reset to `positionOfMessage1`).
   8.4. GIVEN an offset processor (`eventStoreConsumer` or `type: 'stream'` `QueueConsumer`) is actively handling batch `[m4, m5]` while `resetCheckpoint` resets its stored checkpoint in `emt_processors` to `positionOfMessage1` WHEN the running processor attempts `Checkpointer.store` at the end of `[m4, m5]` THEN `Checkpointer.store` returns `{ success: false, reason: 'MISMATCH' }`, the processor rolls back its batch transaction on transactional stores (PostgreSQL, `sqlite3`, and Cloudflare `durableObject`, undoing any projection writes from `[m4, m5]`) and returns `STOP` without advancing the checkpoint (including on Cloudflare `d1`), AND when the consumer is restarted it reads `positionOfMessage1` and replays from message 2 onward.
   8.5. GIVEN `inMemoryCheckpointer`, `postgreSQLCheckpointer`, `sqliteCheckpointer`, `mongoDBCheckpointer`, and `eventStoreDBCheckpointer` storing checkpoint `pos3` WHEN `checkpointer.reset(...)` is called with a mismatched `expectedCheckpoint` (`pos1` or `null`) THEN it returns `{ success: false, reason: 'MISMATCH' }` leaving `pos3` intact, AND WHEN called with matching `expectedCheckpoint` (or omitted) THEN subsequent `checkpointer.read(...)` returns the reset position (or `null` when reset to `'BEGINNING'`).
   8.6. GIVEN a PostgreSQL `'audit-stream'` partition with `type: 'stream'` WHEN inspected via `EXPLAIN` THEN the offset poll query uses the `(queue_name, transaction_id, seq)` index with Emmett's direct scalar predicate `(transaction_id, seq) > ($1, $2)` and `transaction_id < pg_snapshot_xmin(pg_current_snapshot())`.

9. Processors receive typed `metadata.channel` metadata and perform opt-in dead-lettering into DLQ queues inside `emt_queue_messages` with zero `SAVEPOINT`s.
   9.1. GIVEN a message originally appended to `emt_messages` on stream `'order-123'` at position `4` and forwarded to `'orders-outbox'` at `seq = 1` WHEN a `reactor` handles that message from `'orders-outbox'` (`type: 'queue'`) THEN `message.metadata.messageId`, `message.metadata.streamName === 'order-123'`, `message.metadata.streamPosition === 4n`, `message.metadata.channel.name === 'orders-outbox'`, `message.metadata.channel.position === '0000000000000000001'` (19-digit padded `bigIntProcessorCheckpoint`, or `'000...txId:000...001'` on PG `type: 'stream'`), `message.metadata.channel.attempt === 1`, and `message.metadata.channel.enqueuedAt` are populated, while `leaseToken` is NOT on `message.metadata` and NOT on handler `context`.
   9.2. GIVEN a command enqueued directly into `'emails'` without `emt_messages` WHEN a `reactor` handles it THEN `message.metadata.streamName` is present, `message.metadata.streamPosition` and `message.metadata.globalPosition` are `undefined`, and `message.metadata.channel.name === 'emails'` is populated.
   9.3. GIVEN a `reactor` on a `type: 'queue'` consumer with default retries (`retries: 3`, `100 ms`, `factor: 1.5`) and `nackBackoff: { initialDelayInMs: 1_000, factor: 2, maxDelayInMs: 60_000, randomize: false }` WHEN the handler throws a transient error (`isTransientError === true`) on all attempts at clock time `T` THEN the reactor runs 3 fast in-process retries, then nacks the row with `visible_at = T + 1_000 ms` on `receive_count = 1` (and `T + 2_000 ms` on `receive_count = 2`), and 0 rows are inserted into `'dlq:orders-outbox'`.
   9.4. GIVEN a `reactor` on a `type: 'queue'` consumer with NO `deadLetter` configured WHEN the handler throws a non-transient error (`isTransientError === false`) at clock time `T` THEN in-process retries are skipped, the row is nacked with `nackBackoff` (remaining in `'orders-outbox'` for retry), and 0 rows are inserted into `'dlq:orders-outbox'`.
   9.5. GIVEN a `reactor` on a `type: 'queue'` consumer opted into `deadLetter: true` (default `DeadLetterPolicy`: `afterAttempts: 1`, `shouldDeadLetter: (err) => !isTransientError(err)`) WHEN the handler throws a non-transient error (`isTransientError === false`) THEN in-process retries are skipped and the row is atomically moved from `'orders-outbox'` to `'dlq:orders-outbox'` in `emt_queue_messages` with `message.metadata.deadLetter` containing `{ sourceType: 'queue', sourceName: 'orders-outbox', processorId, reason: 'dead_letter_policy_matched', errorDetails, originalPosition: '0000000000000000001', deadLetteredAt }`.
   9.6. GIVEN `deadLetter` configured with `policy: { shouldDeadLetter: (err) => !isTransientError(err), afterAttempts: 2 }` WHEN a non-transient error is thrown on a `type: 'queue'` consumer THEN delivery 1 (`receive_count = 1 < 2`) nacks the row with `nackBackoff` and leaves 0 rows in `'dlq:orders-outbox'`, and delivery 2 (`receive_count = 2 >= 2`) moves the row to `'dlq:orders-outbox'`; AND WHEN the same policy runs on an `eventStoreConsumer` or `type: 'stream'` consumer THEN in-process attempt `1` retries in-process and attempt `2` dead-letters the message atomically with checkpoint advancement.
   9.7. GIVEN a `reactor`, `projector`, or `workflowProcessor` on a regular `eventStoreConsumer` (`emt_messages`, partition `'emt:default'`) or `type: 'stream'` queue consumer (`'audit-stream'`) opted into `deadLetter: { queue, deadLetterQueue: 'dlq:my-processor' }` WHEN the handler performs a SQL write on `#2` of batch `[#1, #2, #3]` and then throws a dead-letterable error THEN on transactional stores (PostgreSQL, `sqlite3`, and Cloudflare `durableObject`) the failed batch transaction rolls back (undoing `#2`'s partial SQL write with 0 `SAVEPOINT`s), `#1` is committed, `#2` is enqueued into `'dlq:my-processor'` atomically with advancing `emt_processors` past `#2` (via transaction or D1 session + `execute.batchCommand`) with `message.metadata.deadLetter` carrying `{ sourceType: 'event_store', sourceName: 'emt:default' }` (for Event Store) or `{ sourceType: 'stream', sourceName: 'audit-stream' }` (for stream queue), `#2` remains untouched in `emt_messages` / `'audit-stream'`, and the processor continues and processes `#3`.
   9.8. GIVEN a regular `eventStoreConsumer` or `type: 'stream'` processor with NO `deadLetter` option configured WHEN its handler throws a non-transient error THEN existing Emmett stop-on-error behavior is preserved unchanged and 0 DLQ messages are written.
   9.9. GIVEN a `type: 'queue'` configured with `maxReceiveCount: 3` WHEN a worker crashes 3 times without calling `ack` or `nack` so `receive_count` reaches `3` and its lease expires THEN the next `claim` moves that message into `'dlq:orders-outbox'` (or the configured `deadLetterQueue`) with `message.metadata.deadLetter` carrying `{ sourceType: 'queue', sourceName: 'orders-outbox', reason: 'max_receive_count_exceeded', originalPosition, deadLetteredAt }` and `processorId === undefined`, and does not deliver it to the handler a 4th time.
   9.10. GIVEN 3 rows in `'dlq:orders-outbox'` at positions `'0000000000000000010'`, `'0000000000000000011'`, and `'0000000000000000012'` (where `'0000000000000000011'` is currently leased) WHEN `queue.move('dlq:orders-outbox', 'orders-outbox', { positions: ['0000000000000000010'] })` and `queue.move('dlq:orders-outbox', 'orders-outbox', { limit: 1 })` are called THEN `'0000000000000000010'` and `'0000000000000000012'` are atomically deleted from `'dlq:orders-outbox'` and re-inserted into `'orders-outbox'` with `receive_count = 0`, `lease_token = NULL`, and `visible_at = now`, while the leased row `'0000000000000000011'` is skipped and remains in `'dlq:orders-outbox'`.
   9.11. GIVEN a PostgreSQL or SQLite processor whose `deadLetter.queue` was created with another pool and other connection options than the pool its checkpoints use WHEN the processor starts THEN its start fails with an `EmmettError` naming the processor; AND GIVEN a `deadLetter.queue` created on the consumer's pool WHEN the processor starts THEN it starts.
   9.12. GIVEN a MongoDB or EventStoreDB processor configured with `deadLetter` WHEN it starts THEN its start fails with an `EmmettError` naming the processor; AND GIVEN an in-memory processor whose `deadLetter.queue` uses another `InMemoryDatabase` than its checkpoints WHEN it starts THEN its start fails with an `EmmettError` naming the processor; AND GIVEN its `deadLetter.queue` created with `getInMemoryMessageQueue({ database: eventStore.database })` WHEN it starts THEN it starts.

10. Singleton offset processors on PostgreSQL (default lock) and SQLite (opt-in `sqliteProcessorLock`) renew leases and fence checkpoint writes (`#474`). These criteria describe behaviour already on `main` (PR `#480`) and must keep passing.
    10.1. GIVEN Replica A acquires `postgreSQLProcessorLock` (default on PostgreSQL processors) or opt-in `sqliteProcessorLock` (enabled via `lock: { timeoutSeconds: 30 }` on SQLite processors) with `lockTimeoutSeconds: 30` (exposing `renewIntervalInMs = 10_000`) and runs idle while the consumer polls every `250 ms` for `45_000 ms` WHEN `45_000 ms` elapses THEN the processor's own `unref`'d renewal timer executes `renew` at most 4 times (once per `10_000 ms`, never driven by the consumer's `250 ms` poll loop), `last_updated` stays fresh, and Replica B calling `tryAcquire` at `t = 40_000 ms` gets `acquired = false`.
    10.2. GIVEN Replica A acquired ownership, stopped renewing (simulated stall), and Replica B legally took over the row in `emt_processors` after `lockTimeoutSeconds` WHEN Replica A subsequently calls `renew` THEN `renew` returns `false` (recording `'taken_over'` strictly on span attribute `emmett.processor.lock.renew.result` with 0 logs emitted) and Replica A stops cleanly.
    10.3. GIVEN Replica A acquired ownership and Replica B has taken over `emt_processors` with a different `processor_instance_id` WHEN Replica A attempts to store a checkpoint (`store_processor_checkpoint`) after handling a batch THEN `Checkpointer.store` returns `{ success: false, reason: 'TAKEN_OVER' }`, Replica A's processing transaction rolls back on transactional stores (PostgreSQL, `sqlite3`, and Cloudflare `durableObject`, undoing any projection writes), and Replica A stops without overwriting Replica B's checkpoint (including on Cloudflare `d1`).
    10.4. GIVEN two PostgreSQL event store processors with the same `processorId`, `partition`, and `version` running in two different PostgreSQL schemas (`schema_a` and `schema_b`) WHEN both call `tryAcquire` concurrently THEN their computed lock keys append `:${databaseSchemaName}` (`${partition}:${id}:${version}:schema_a` vs `...:schema_b`, while omitted `databaseSchemaName` stays `${partition}:${id}:${version}`) and both succeed without false lock contention.
    10.5. GIVEN a PostgreSQL processor releases its lock via `release` WHEN SQL execution is inspected THEN no session-level `pg_advisory_unlock` call is issued.
    10.6. GIVEN a SQLite `storeProcessorCheckpoint` call with two versions (`version = 1` and `version = 2`) for the same `processor_id` and `partition` WHEN `version = 2` stores a checkpoint THEN only the `version = 2` row is matched and updated, comparing string checkpoints consistently without `BigInt`-to-`string` type mismatches.
    10.7. GIVEN a `sqliteReactor`, `sqliteProjector`, or `sqliteWorkflowProcessor` configured with no `lock` option or `lock: false` WHEN it starts, polls while idle, processes events, and stops THEN 0 `sqliteProcessorLock` acquire, renew, or release queries are executed; AND WHEN configured with `lock: true` or `lock: { timeoutSeconds: 30 }` THEN the processor constructs `sqliteProcessorLock` internally sharing its own `processorId`, `processorInstanceId`, `version`, and `partition` (while still accepting a custom `lock: { lock: customLock }` override).
    10.8. GIVEN a consumer running two locked processors (`'p1'` and `'p2'`) WHEN `'p1'`'s `ProcessorLock.renew` throws transient errors it retries via `renewRetry` (logging `warn` `emmett.processor.lock.renew.retry`), stays active and waits one `renewIntervalInMs` if retries exhaust (logging `error` `emmett.processor.lock.renew.exception`), resets its renewal timer on successful checkpoint writes, stops only `'p1'` on a non-transient renewal error while `'p2'` keeps receiving messages, and stops the consumer once every processor is inactive.

11. Queue, dead-letter, and processor lock operations emit OpenTelemetry spans, conventional messaging attributes, and metrics following Emmett's telemetry naming rules.
    11.1. GIVEN a `QueueConsumer` and `MessageQueue` instrumented with `ObservabilitySpec.for({ naming: EmmettTelemetryNaming })` WHEN 2 messages are enqueued into `'orders-outbox'`, claimed in 1 batch, handled, 1 of 2 is acked (the other lease expired, `rowCount = 1`), 1 is nacked, `renewLease` runs on full (`2/2` → `'renewed'`), partial (`1/2` → `'partial'`), and expired (`0/1` → `'expired'`) batches, 1 message is dead-lettered and moved back, `resetCheckpoint` runs on a `'stream'` queue, and `ProcessorLock.renew` returns `'taken_over'` THEN every span, kind (`PRODUCER`/`CLIENT`/`CONSUMER`/`INTERNAL`), metric, unit, attribute, and log passes `EmmettTelemetryNaming`, the consumer preserves `poll`/`claim` → `deliver` → `processor.handle` → `processor.message.handle` → `ack`/`nack`/`dead_letter` hierarchy with creation trace links preserved across storage, messaging spans carry conventional `messaging.*` attributes while `INTERNAL` spans carry 0 `messaging.*` attributes, `emmett.queue.enqueue.message.count` records `2`, `emmett.queue.claim.message.count` records `2`, partial `ack` records `rowCount = 1` on both `emmett.queue.ack.messages` and `messaging.batch.message_count` / `emmett.queue.ack.message.count`, `emmett.queue.lease.renew` records `emmett.queue.lease.renew.message.count = rowCount` (`2`, `1`, `0`) with `emmett.queue.lease.renew.result`, and `'taken_over'` on `ProcessorLock.renew` emits 0 logs.
    11.2. GIVEN a started `type: 'queue'` `QueueConsumer` for `'orders-outbox'` when the queue contains 2 ready messages (`visible_at <= now`, oldest `visible_at` is `12 s` before `clock.now()`), 1 in-flight leased message (`visible_at > now AND lease_token IS NOT NULL`), and 1 delayed or nacked message (`visible_at > now AND lease_token IS NULL`) WHEN observable queue metrics are collected THEN `QueueConsumer` invokes `queue.getStats('orders-outbox')` once per collection cycle, `emmett.queue.pending.count` reports `2` (`{message}`), `emmett.queue.in_flight.count` reports `1` (`{message}`), and `emmett.queue.lag.duration` reports `12` (`s`, measured as `now - MIN(visible_at)` over ready rows, or `0` when `pending.count === 0`), each labelled with `emmett.queue.name = 'orders-outbox'`, with 0 extra depth/lag queries executed during hot `enqueue`, `claim`, `ack`, or `nack` calls, and the gauges are unregistered when `stop()` or `close()` completes; AND GIVEN a started `type: 'stream'` `QueueConsumer` for `'audit-stream'` WHEN metrics are collected THEN 0 `queue.getStats` calls occur and `MessageConsumer` emits `emmett.processor.lag.count` (`{message}`) and `emmett.processor.lag.duration` (`s`) per processor via `countMessagesBetween`.

12. Stopping, closing, and restarting a consumer follows a fixed order, so every processor releases its lock before any pool it uses closes, and a stopped consumer can start again (`#485`). The shared lifecycle suite runs 12.2–12.8, 12.13, 12.17, 12.21, 12.22, 12.23, 12.30 (except its takeover part), 12.31 and 12.33 against the in-memory, PostgreSQL, SQLite, MongoDB and EventStoreDB consumers, except that 12.4 and the `stopWhen` parts of 12.30, 12.31 and 12.33 need `stopWhen` and skip MongoDB and EventStoreDB, and 12.13 needs an unlocked processor and skips PostgreSQL. `QueueConsumer` joins the suite when it is built, `type: 'queue'` and `type: 'stream'` alike; where its outcome differs, the scenario says so. 12.7 and 12.13 store and reset checkpoints, so a `type: 'queue'` `QueueConsumer` skips them (12.20 covers its batch in progress), and a `type: 'stream'` `QueueConsumer` runs them like an Event Store consumer. The lock scenarios 12.9–12.12, 12.16, 12.18, 12.24–12.29, the takeover part of 12.30 and 12.32 run in the suite against PostgreSQL and SQLite with `sqliteProcessorLock`, on the Event Store consumers and on `type: 'stream'` `QueueConsumer` (Q103). 12.1, 12.14 and 12.15 are PostgreSQL integration tests. 12.19 and 12.20 cover `QueueConsumer`.
    12.1. GIVEN a PostgreSQL event store and a started consumer it created whose projector `'p0'` has processed an event WHEN `Promise.all([consumer.stop(), store.close()])` runs THEN both resolve, the promise from the earlier `consumer.start()` resolves without error, the `emt_processors` row of `'p0'` is `stopped`, and a consumer for `'p0'` on a new store starts at once and processes a newly appended event.
    12.2. GIVEN a started consumer whose handler is still processing a batch WHEN `stop()` is called twice and `close()` once, concurrently THEN none of them resolves before the batch has stored its checkpoint (is settled, on `QueueConsumer`) and the processor has released its lock where it holds one, and all three resolve after that.
    12.3. GIVEN a started consumer whose handler is still processing a batch after `stop()` was called WHEN `start()` is called before that stop resolves THEN the new run starts only after the stop has resolved, it handles a newly appended event (a newly enqueued message on `QueueConsumer`), and a later `stop()` resolves.
    12.4. GIVEN a consumer with `stopWhen: { noMessagesLeft: true }` whose run is ending on its own while its last batch is still being handled WHEN `close()` is called THEN `close()` resolves only after that batch has stored its checkpoint (is settled, on `QueueConsumer`) and every processor that holds a lock has released it.
    12.5. GIVEN a closed consumer WHEN `start()` is called THEN it rejects with `EmmettError`; AND GIVEN a stopped processor WHEN `start()` is called THEN it starts again; AND GIVEN a closed processor WHEN `start()` is called THEN it rejects with `EmmettError`.
    12.6. GIVEN a started consumer whose processor has an `onClose` hook and whose handler is processing a batch WHEN the process receives `SIGTERM` THEN the batch finishes and stores its checkpoint (is settled, on `QueueConsumer`) before the processor's `onClose` runs, and `onClose` runs exactly once.
    12.7. GIVEN a started Event Store consumer whose handler is processing a batch of 3 messages WHEN `stop()` is called THEN the handler's `context.signal` is aborted, the handler finishes all 3 messages, their checkpoint is stored, no new batch is read, and `stop()` resolves after that.
    12.8. GIVEN a processor waiting between batch retries on an injected `scheduler` WHEN the consumer's `stop()` is called THEN the wait ends at once, no further attempt runs, the checkpoint stays before the batch, `stop()` resolves without advancing the scheduler, and the next `start()` handles the batch again (on `QueueConsumer`, the batch is not settled and is redelivered after its lease expires).
    12.9. GIVEN a processor started with `postgreSQLProcessorLock` or `sqliteProcessorLock` default options WHEN its lock's `timeoutInMs` and `renewIntervalInMs` are read THEN they are `30_000` and `10_000`.
    12.10. GIVEN the `emt_processors` row of `'p0'` left `running` by a crashed instance at clock time `T` with the default 30-second lock timeout WHEN a consumer with a new random instance id starts at `T + 5_000 ms` THEN its start keeps trying and acquires the lock once it expires at `T + 30_000 ms`; AND GIVEN the row held by a live instance that keeps renewing WHEN a consumer starts THEN its start rejects with an `EmmettError` naming `'p0'` after `40_000 ms`; AND GIVEN `rebuildPostgreSQLProjections` without `acquisitionPolicy` and the crashed-instance row WHEN it starts at `T + 5_000 ms` THEN it acquires the lock once it expires at `T + 30_000 ms`.
    12.11. GIVEN a processor configured with a stable `processorInstanceId` whose previous process crashed while holding the lock WHEN a new process starts with the same `processorInstanceId` before the lock timeout THEN it acquires the lock at once; AND GIVEN no configured `processorInstanceId` WHEN two processes start THEN their instance ids differ.
    12.12. GIVEN a processor `'p0'` configured with `processorInstanceId: 'worker-1'` WHEN it acquires its lock THEN the `emt_processors` row of `'p0'` has `processor_instance_id = 'worker-1'`.
    12.13. GIVEN an unlocked processor `'p1'` that has handled 3 messages and a consumer stopped with `stop()` WHEN `checkpointer.reset({ processorId: 'p1' })` is called and the same consumer starts again THEN `'p1'` handles all 3 messages again.
    12.14. GIVEN a PostgreSQL consumer that owns its pool and a processor sharing that pool whose `onClose` hook runs `SELECT 1` WHEN `consumer.close()` runs, once after a run and once on a consumer that never started THEN the hook runs once each time and succeeds before the pool closes.
    12.15. GIVEN a PostgreSQL pool limited to 1 connection and a consumer start waiting for the lock of `'p0'` held by a live instance WHEN another query runs on that pool during the wait THEN it succeeds.
    12.16. GIVEN a consumer with processors `'p0'` and `'p1'` whose `start()` acquired the lock of `'p1'` and is waiting for the lock of `'p0'` held by a live instance WHEN `stop()` is called 5 s into the wait THEN `stop()` resolves without the scheduler being advanced further, the `emt_processors` row of `'p1'` is `stopped`, `start()` resolves, and `whenStarted()` rejects with `EmmettError`.
    12.17. GIVEN a consumer whose `stop()` is waiting for its in-flight batch and a `start()` called during that stop WHEN `close()` is called before the stop ends THEN the waiting `start()` resolves without starting a run, `whenStarted()` rejects with `EmmettError`, and a `start()` called after `close()` rejects with `EmmettError`.
    12.18. GIVEN a consumer with locked processors `'p0'` and `'p1'` whose lock release fails for `'p0'` WHEN `close()` is called THEN an `error` log `emmett.processor.lock.release.exception` names `'p0'`, the `onClose` hooks of `'p0'` and `'p1'` both run, the lock of `'p1'` is released, `status` is `'closed'`, and `close()` then rejects with the release error of `'p0'`; AND GIVEN the lock release of `'p0'` fails and the consumer's `hooks.onStop` throws `E` WHEN `close()` is called THEN every step still runs, an `error` log `emmett.consumer.hooks.on_stop.exception` is written, and `close()` rejects with an `AggregateError` holding both errors.
    12.19. GIVEN a `QueueConsumer` on a queue the caller created WHEN `consumer.close()` resolves THEN `queue.enqueue` on that queue still succeeds; AND GIVEN a PostgreSQL or SQLite queue created from a pool the caller passed WHEN `queue.close()` resolves THEN that pool still runs queries; AND GIVEN a queue that created its own pool, a started `QueueConsumer` on it whose handler is processing a batch, and `onClose` hooks on both WHEN the process receives `SIGTERM` THEN the batch is settled and the consumer's `onClose` runs before the queue closes its pool, and the queue's `onClose` runs after that; AND GIVEN a PostgreSQL or SQLite queue that created its own pool WHEN `queue.close()` resolves THEN `queue.enqueue` rejects with the pool's error; AND GIVEN `getInMemoryMessageQueue()` WHEN `close()` resolves THEN `enqueue` and `claim` still work.
    12.20. GIVEN a `QueueConsumer` created with `signal: controller.signal` whose handler is processing a batch WHEN `controller.abort()` is called THEN the batch finishes and is settled, no new batch is claimed, and `start()` resolves; AND GIVEN a `QueueConsumer` whose `signal` is already aborted WHEN `start()` is called THEN it resolves without claiming, `whenStarted()` rejects with `EmmettError`, and `hooks.onStop` runs once and reads `status` `'stopped'`.
    12.21. GIVEN a started consumer with processor `'p0'` WHEN `stop()` is called THEN an `emmett.processor.stop` span is recorded for `'p0'`; AND GIVEN a consumer whose `start()` waits for an earlier stop WHEN `close()` cancels that start THEN its `emmett.consumer.start` span has `emmett.consumer.start.result = 'cancelled'`.
    12.22. GIVEN a new consumer WHEN its `status` is read THEN it is `'stopped'` and `isRunning` is `false`; AND WHEN `start()` is called THEN `status` is `'starting'` and `isRunning` is `true` until the start positions are resolved, then `'running'`; AND WHEN `stop()` is called while a batch is being handled THEN `status` is `'stopping'` and `isRunning` is `true` until the batch has stored its checkpoint (is settled, on `QueueConsumer`), then `status` is `'stopped'` and `isRunning` is `false`; AND GIVEN a started consumer whose handler is processing a batch WHEN `close()` is called THEN `status` read right after the call is `'stopping'`, read inside `hooks.onStop` is `'stopped'`, read inside `hooks.onClose` is `'closing'`, and is `'closed'` once `close()` resolves, `isRunning` is `true` only while `'stopping'`, and a `start()` called while `status` is `'closing'` rejects with `EmmettError`.
    12.23. GIVEN a consumer whose `stop()` is waiting for its in-flight batch WHEN `start()` is called twice before the stop ends THEN `status` is `'stopping'` and `isRunning` is `true` until the stop ends, then `status` read inside `hooks.onStop` is `'stopped'`, read inside the processor's `onStart` hook is `'starting'`, and is `'running'` once `whenStarted()` resolves, both calls return the same promise, and exactly one new run starts: one `emmett.consumer.start` span has `emmett.consumer.start.result = 'started'` and the other has `'already_running'`.
    12.24. GIVEN a consumer start waiting for the lock of `'p0'` held by a live instance WHEN its `status` is read THEN it is `'starting'`, AND WHEN `close()` cancels that start THEN `status` read right after the call is `'stopping'`, read inside `hooks.onStop` is `'stopped'`, read inside `hooks.onClose` is `'closing'`, and is `'closed'` once `close()` resolves; AND GIVEN a processor with the deprecated `acquisitionPolicy: { type: 'retry', retries: 3 }` and a lock that is always held WHEN it starts THEN it tries 3 times; AND GIVEN `acquisitionPolicy: { type: 'retry', retry: { retries: 3 } }` WHEN it starts THEN it tries 4 times; AND GIVEN `{ type: 'retry', retry: { retries: 3 }, retries: 10 }` WHEN it starts THEN it tries 4 times.
    12.25. GIVEN a consumer start waiting for the lock of `'p0'` held by a live instance WHEN the first two tries find it held THEN two `warn` logs `emmett.processor.lock.acquire.retry` are written; AND GIVEN that start cancelled by `stop()` THEN its `emmett.consumer.start` span has `emmett.consumer.start.result = 'cancelled'` and the `emmett.processor.start` span of `'p0'` has `emmett.processor.start.result = 'cancelled'`; AND GIVEN a start whose 40-second wait ran out, a processor with `acquisitionPolicy: { type: 'fail' }` that finds the lock held, or a retry policy whose tries ran out THEN `processor.start()` throws an `EmmettError` naming `'p0'` and its `emmett.processor.start` span records that error.
    12.26. GIVEN a consumer start whose lock of `'p0'` throws a transient error (`EmmettError` with `ServiceUnavailable`) on its first two tries and is then free WHEN the scheduler is advanced THEN two `warn` logs `emmett.processor.lock.acquire.retry` are written and the start acquires the lock within the 40-second window; AND GIVEN the lock throws a non-transient `Error` THEN the wait ends at once and `processor.start()` throws an `EmmettError` with that error's message; AND GIVEN the lock throws a Dumbo `ConnectionError` on every try THEN the wait ends 40 seconds after the first try and `processor.start()` throws an `EmmettError` with `ServiceUnavailable`, which `isTransientError` accepts; AND GIVEN `acquisitionPolicy: { type: 'retry', retry: { retries: 5, shouldRetryError: () => false } }` and a lock that is held on the first two tries and then free THEN it acquires the lock on the third try.
    12.27. GIVEN a consumer with processor `'p0'` waiting for its lock held by a live instance and processor `'p1'` whose lock throws a non-transient error WHEN `'p1'` fails THEN the lock wait of `'p0'` ends at once without the scheduler being advanced, `'p0'` holds no lock, and the consumer's `start()` rejects with the error of `'p1'`, and `hooks.onStop` runs once and reads `status` `'stopped'` and `isRunning` `false`.
    12.28. GIVEN a consumer with processors `'p0'` and `'p1'` whose first start attempt acquired the lock of `'p0'` while `'p1'`, with `acquisitionPolicy: { type: 'fail' }`, got a transient error from its lock WHEN the consumer's `resilience` policy retries the start THEN `'p0'` released its lock before the retry, the retry acquires both locks, and the run handles a newly appended event.
    12.29. GIVEN a processor whose `start()` waits for its lock under the default policy, or under `acquisitionPolicy: { type: 'retry', retry: { retries: 99 } }` WHEN `processor.stop()` is called THEN the wait ends at once without the scheduler being advanced, `start()` resolves to `undefined` without starting, `stop()` resolves after that, and the processor holds no lock.
    12.30. GIVEN a running consumer whose only processor returns `{ type: 'STOP' }` when it handles event `e1` WHEN `e1` is appended THEN `hooks.onStop` runs once and reads `status` `'stopped'` and `isRunning` `false`, and the processor has released its lock where it holds one; AND GIVEN a consumer with `stopWhen: { noMessagesLeft: true }` and events `e1` and `e2` WHEN `start()` resolves THEN both events were handled, `hooks.onStop` ran once and reads `status` `'stopped'` and `isRunning` `false`, and the processor has released its lock where it holds one; AND GIVEN a running consumer whose only processor `'p0'` has a `ProcessorLock` written in the test WHEN its lock renewal returns `false` (taken over) THEN `hooks.onStop` runs once and reads `status` `'stopped'` and `isRunning` `false`.
    12.31. GIVEN a started consumer with processor `'p0'` whose `hooks.onStop` throws error `E` WHEN `close()` is called THEN the `onClose` hooks of `'p0'` and of the consumer run, `status` is `'closed'`, and `close()` rejects with `E`; AND GIVEN a consumer with `stopWhen: { noMessagesLeft: true }` whose `hooks.onStop` throws `E` WHEN it has handled every event THEN `start()` rejects with `E` and `status` is `'stopped'`; AND GIVEN processor `'p1'` whose `onStart` hook throws a non-transient error `E` and a consumer whose `hooks.onStop` throws `F` WHEN `start()` is called THEN it rejects with an `AggregateError` holding `E` and `F`, and `status` is `'stopped'`.
    12.32. GIVEN a consumer with processor `'p0'` whose `ProcessorLock`, written in the test, throws on its first release, and whose `stop()` is waiting for its in-flight batch WHEN `start()` is called before the stop ends THEN `stop()` rejects with the release error, `whenStarted()` resolves, `status` is `'running'`, and the new run handles a newly appended event.
    12.33. GIVEN a consumer with processor `'p0'` whose `hooks.onStop` awaits `consumer.stop()` WHEN `stop()` is called THEN both calls resolve, `onStop` runs once, and `status` is `'stopped'`; AND GIVEN `hooks.onStop` awaits `consumer.close()` WHEN `stop()` is called THEN the nested call resolves before `onStop` returns, the `onClose` hooks of `'p0'` and of the consumer run once, and `stop()` resolves with `status` `'closed'`; AND GIVEN also an `onClose` hook of `'p0'` that throws `E` THEN `stop()` rejects with `E` and `status` is `'closed'`; AND GIVEN `hooks.onClose` awaits `consumer.close()` and then `consumer.stop()` WHEN `close()` is called THEN both nested calls resolve, `onClose` runs once, and `close()` resolves with `status` `'closed'`; AND GIVEN `hooks.onStop` awaits `consumer.start()` the first time it runs WHEN `stop()` is called THEN the nested call resolves before `onStop` returns, `stop()` resolves, `whenStarted()` resolves, `status` is `'running'`, and the new run handles a newly appended event; AND GIVEN `hooks.onStop` awaits `consumer.start()` and keeps its error WHEN `close()` is called THEN that error is an `EmmettError` and `close()` resolves with `status` `'closed'`; AND GIVEN that hook and a `stop()` waiting for its in-flight batch WHEN `close()` is called before the stop ends THEN the kept error is an `EmmettError`, no new run starts, and `close()` resolves with `status` `'closed'`; AND GIVEN `hooks.onClose` awaits `consumer.start()` and keeps its error WHEN `close()` is called THEN that error is an `EmmettError` and `close()` resolves with `status` `'closed'`; AND GIVEN an `onClose` hook of `'p0'` that awaits `consumer.close()` WHEN `close()` is called THEN the nested call resolves, the hook runs once, and `close()` resolves with `status` `'closed'`; AND GIVEN a consumer with `stopWhen: { noMessagesLeft: true }`, events `e1` and `e2`, and `hooks.onStop` that awaits `consumer.close()` WHEN `start()` is called THEN both events are handled, the `onClose` hooks of `'p0'` and of the consumer run once, and `start()` resolves with `status` `'closed'`; AND GIVEN a running consumer whose processor `'p0'` returns `{ type: 'STOP' }` when it handles event `e1`, and `hooks.onStop` that awaits `consumer.start()` the first time it runs WHEN `e1` is appended THEN the first `start()` resolves, `whenStarted()` resolves, `status` is `'running'`, and a newly appended event `e2` is handled; AND GIVEN processor `'p1'` whose `onStart` hook throws a non-transient error `E` the first time it runs, and `hooks.onStop` that awaits `consumer.start()` the first time it runs WHEN `start()` is called THEN it rejects with `E`, `whenStarted()` then resolves, and `status` is `'running'`; AND GIVEN `hooks.onStop` that, the first time it runs, chains `consumer.start()` after an `asyncAwaiter` the test resolves WHEN the test resolves it after `stop()` has resolved THEN `whenStarted()` resolves, `status` is `'running'`, and a newly appended event is handled.

## Implementation Decisions

### 1. Core Public API & Processor Rules (`emmett`)

#### Public TypeScript contracts

`CommonRecordedMessageMetadata` keeps `streamName: string` required and makes `streamPosition?: StreamPosition` and `globalPosition?: GlobalPosition` optional so standalone queue messages satisfy `AnyRecordedMessageMetadata`. Event Store `CommonReadEventMetadata` (decoupled from `CommonRecordedMessageMetadata` as `CommonRecordedMessageMetadata & { streamPosition: StreamPosition }`) and `ReadEvent` keep `streamPosition: StreamPosition` (`bigint`) strictly required so existing Event Store code does not break. Generic metadata constraints on `MessageProcessor`, `MessageSource`, `Checkpointer`, `ReactorOptions`, `ProjectorOptions`, `WorkflowProcessorOptions`, `processorCollector`, and `consumer` widen from `AnyReadEventMetadata` to `AnyRecordedMessageMetadata` so `RecordedQueueMessage` compiles cleanly across both `type: 'queue'` and `type: 'stream'`.

```ts
export type CommonChannelMetadata = {
  name: string;
  routingKey?: string;
  attempt?: number;
  enqueuedAt?: Date;
};

export type SQLChannelMetadata = CommonChannelMetadata & {
  position: string;
};

export type DeadLetterMetadata = {
  sourceType: 'event_store' | 'queue' | 'stream';
  sourceName: string;
  processorId?: string;
  reason: string;
  errorDetails?: { name: string; message: string; code?: string };
  originalPosition?: string;
  deadLetteredAt: Date;
};

export type QueueMessageMetadata<
  ChannelMetadata extends CommonChannelMetadata = SQLChannelMetadata,
> = Omit<CommonRecordedMessageMetadata, 'streamPosition' | 'globalPosition'> & {
  streamPosition?: StreamPosition;
  globalPosition?: GlobalPosition;
  channel: ChannelMetadata;
  deadLetter?: DeadLetterMetadata;
};

export type RecordedQueueMessage<
  MessageType extends AnyMessage = AnyMessage,
  ChannelMetadata extends CommonChannelMetadata = SQLChannelMetadata,
> = RecordedMessage<MessageType, QueueMessageMetadata<ChannelMetadata>>;

export type ClaimedQueueMessage<
  MessageType extends AnyMessage = AnyMessage,
  ChannelMetadata extends CommonChannelMetadata = SQLChannelMetadata,
> = {
  message: RecordedQueueMessage<MessageType, ChannelMetadata>;
  leaseToken: string;
};

export type QueueType = 'queue' | 'stream';
export type QueueOrdering = 'standard' | 'fifo';
export type PostgreSQLQueueClaimMode = 'competing' | 'exclusive' | 'none';

export type QueueStats = {
  pendingCount: number;
  inFlightCount: number;
  lagDurationInSeconds: number;
};

export type NackBackoffOptions = {
  initialDelayInMs?: number; // default: 1_000
  factor?: number; // default: 2
  maxDelayInMs?: number; // default: 60_000
  randomize?: boolean; // default: true
};

export type QueueBatchMessageHandlerResult =
  | BatchMessageHandlerResult
  | {
      type: 'PARTIAL';
      failedMessages: Array<{ message: AnyRecordedMessage; error: unknown }>;
    };

export type DeadLetterPolicy = {
  shouldDeadLetter: (error: unknown, message: AnyRecordedMessage, attempt: number) => boolean;
  afterAttempts?: number; // default: 1
};

export type DeadLetterOptions = {
  queue: MessageQueue;
  deadLetterQueue?: string;
  policy?: DeadLetterPolicy;
};

export type QueueDeadLetterOptions =
  | boolean
  | {
      queue?: MessageQueue;
      deadLetterQueue?: string;
      policy?: DeadLetterPolicy;
    };

export type EnqueueQueueMessagesOptions<Transaction = unknown> =
  | {
      type?: 'queue';
      streamId?: string; // fallback: message.metadata.streamName, then queueName
      delayInMs?: number;
      deliverAt?: never;
      transaction?: Transaction;
    }
  | {
      type?: 'queue';
      streamId?: string;
      delayInMs?: never;
      deliverAt?: Date;
      transaction?: Transaction;
    }
  | {
      type: 'stream';
      streamId?: string;
      delayInMs?: never;
      deliverAt?: never;
      transaction?: Transaction;
    };

export type MoveQueueMessagesOptions<Transaction = unknown> =
  | { positions: string[]; limit?: never; transaction?: Transaction }
  | { positions?: never; limit?: number; transaction?: Transaction }; // default limit: 100

export type QueueObservabilityConfig = ObservabilityConfig & {
  spanPerAppendedMessage?: boolean; // default: true (matching eventStoreCollector)
};

export type ClaimQueueMessagesOptions<Transaction = unknown> = {
  batchSize?: number; // default: 100
  leaseTimeoutInMs?: number; // default: 30_000
  ordering?: QueueOrdering; // default: 'standard'
  maxReceiveCount?: number;
  deadLetterQueue?: string; // default: `dlq:${queueName}`
  consumerId?: string;
  transaction?: Transaction;
};

export type MessageQueue<Transaction = unknown> = {
  enqueue: (
    queueName: string,
    messages: AnyMessage[],
    options?: EnqueueQueueMessagesOptions<Transaction>,
  ) => Promise<{ positions: string[] }>;
  claim: (
    queueName: string,
    options?: ClaimQueueMessagesOptions<Transaction>,
  ) => Promise<ClaimedQueueMessage[]>;
  ack: (
    queueName: string,
    items: Array<{ position: string; leaseToken: string }>,
    options?: { consumerId?: string; transaction?: Transaction },
  ) => Promise<number>;
  nack: (
    queueName: string,
    items: Array<{ position: string; leaseToken: string; delayInMs?: number }>,
    options?: { consumerId?: string; transaction?: Transaction },
  ) => Promise<number>;
  renewLease: (
    queueName: string,
    items: Array<{
      position: string;
      leaseToken: string;
      leaseTimeoutInMs?: number; // default: 30_000
    }>,
    options?: { transaction?: Transaction },
  ) => Promise<number>;
  peek: (
    queueName: string,
    options?: {
      afterPosition?: string;
      limit?: number; // default: 100
      transaction?: Transaction;
    },
  ) => Promise<RecordedQueueMessage[]>;
  delete: (
    queueName: string,
    positions: string[],
    options?: { transaction?: Transaction },
  ) => Promise<number>;
  move: (
    fromQueue: string,
    toQueue: string,
    options?: MoveQueueMessagesOptions<Transaction>,
  ) => Promise<{ movedCount: number; positions: string[] }>;
  resetCheckpoint: (
    queueName: string,
    processorId: string,
    toPosition?: ProcessorCheckpoint | 'BEGINNING',
  ) => Promise<ResetProcessorCheckpointResult>;
  getStats: (queueName: string) => Promise<QueueStats>;
  close: () => Promise<void>; // releases only what the queue owns (Q89, Q102)
  createStreamMessageSource: (
    queueName: string,
    options?: { batchSize?: number },
  ) => MessageSource;
};

export type QueueConsumerOptions<
  Queue extends MessageQueue = MessageQueue,
  Type extends QueueType = 'queue',
> = {
  queue: Queue;
  queueName: string;
  type?: Type; // default: 'queue'
  ordering?: QueueOrdering; // default: 'standard'
  stopWhen?: { noMessagesLeft?: boolean };
  signal?: AbortSignal; // aborting it is the same as stop(); handlers get the run's signal as context.signal
  batchSize?: number; // default: 100
  leaseTimeoutInMs?: number; // default: 30_000
  autoRenewLease?: boolean; // default: false
  maxLeaseDurationInMs?: number;
  maxReceiveCount?: number;
  deadLetterQueue?: string;
  nackBackoff?: NackBackoffOptions;
  pullingFrequencyInMs?: number; // default: 50 (2x idle backoff up to 250)
  messageStore?: EventStore;
  processorDefaults?: {
    retry?: AsyncRetryOptions;
    deadLetter?: QueueDeadLetterOptions;
  };
  resilience?: MessageConsumerResilienceOptions; // claim and settle retry; same as MessageConsumerOptions
  renewRetry?: AsyncRetryOptions; // lease renewal retry; default: DefaultProcessorLockRenewRetryOptions
  consumerId?: string; // same as MessageConsumerOptions
  clock?: Clock;
  scheduler?: Scheduler; // same as MessageConsumerOptions
  hooks?: ConsumerHooks; // same as MessageConsumerOptions
  observability?: ConsumerObservabilityConfig;
};

export type QueueConsumerHandlerContext<
  Queue extends MessageQueue = MessageQueue,
> = MessageHandlerContext<
  {
    signal?: AbortSignal;
  },
  {
    queue: Queue;
    messageStore?: EventStore;
  }
>;

export type QueueBatchResultFor<Type extends QueueType> = Type extends 'queue'
  ? QueueBatchMessageHandlerResult
  : BatchMessageHandlerResult;

export type QueueConsumer<
  Type extends QueueType = 'queue',
  Queue extends MessageQueue = MessageQueue,
> = {
  readonly consumerId: string;
  readonly status: ConsumerStatus;
  readonly isRunning: boolean;
  readonly processors: MessageProcessor[];
  reactor: <MessageType extends AnyMessage = AnyMessage>(
    options: QueueReactorOptions<MessageType, Queue, Type>,
  ) => MessageProcessor;
  projector: <EventType extends AnyEvent = AnyEvent>(
    options: QueueProjectorOptions<EventType, Queue, Type>,
  ) => MessageProcessor;
  workflowProcessor: <...>(
    options: QueueWorkflowProcessorOptions<..., Queue, Type>,
  ) => MessageProcessor; // throws EmmettError if messageStore is omitted
  init: () => Promise<void>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  close: () => Promise<void>;
  whenStarted: () => Promise<void>;
  whenProcessed: (position: ProcessorCheckpoint, options?: WaitOptions) => Promise<void>;
  whenCaughtUp: (options?: WaitOptions) => Promise<void>;
  resetCheckpoint: Type extends 'stream'
    ? (
        processorId: string,
        toPosition?: ProcessorCheckpoint | 'BEGINNING',
      ) => Promise<ResetProcessorCheckpointResult>
    : never;
} & AsyncDisposable; // the MessageConsumer lifecycle; [Symbol.asyncDispose] calls close()

type ForwardToQueueOptionsBase<MessageType extends AnyMessage = AnyMessage> = {
  queue: string;
  filter?: (message: RecordedMessage<MessageType>) => boolean;
  map?: (message: RecordedMessage<MessageType>) => AnyMessage;
};

export type ForwardToQueueOptions<
  MessageType extends AnyMessage = AnyMessage,
> =
  | (ForwardToQueueOptionsBase<MessageType> & {
      type?: 'queue';
      publishAfterCommit?: (
        messages: RecordedQueueMessage[],
      ) => Promise<void | QueueBatchMessageHandlerResult>;
      gracePeriodInMs?: number; // default: 60_000
    })
  | (ForwardToQueueOptionsBase<MessageType> & {
      type: 'stream';
      publishAfterCommit?: never;
      gracePeriodInMs?: never;
    });

export type ProcessorLock<HandlerContext extends DefaultRecord = DefaultRecord> = {
  processorInstanceId?: string;
  tryAcquire: (context: HandlerContext) => Promise<boolean>;
  release: (context: HandlerContext) => Promise<void>;
  renew?: (context: HandlerContext) => Promise<boolean>;
  timeoutInMs?: number; // the lock timeout: lockTimeoutSeconds * 1000, default 30_000 for postgreSQLProcessorLock and sqliteProcessorLock
  renewIntervalInMs?: number; // default: Math.floor((lockTimeoutSeconds * 1000) / 3), fallback 100_000
};

export type ProcessorLockOptions<
  HandlerContext extends DefaultRecord = DefaultRecord,
> = {
  lock?: ProcessorLock<HandlerContext>;
  acquisitionPolicy?: LockAcquisitionPolicy;
  renewRetry?: AsyncRetryOptions; // default: DefaultProcessorLockRenewRetryOptions
};

export type LockAcquisitionPolicy =
  | { type: 'fail' }
  | { type: 'skip' }
  | {
      type: 'retry';
      retry?: AsyncRetryOptions; // `retries` counts retries after the first try; wins over the flat fields
      /** @deprecated Use `retry.retries`. Counts all tries, the first one included. */
      retries?: number;
      /** @deprecated Use `retry.minTimeout`. */
      minTimeout?: number;
      /** @deprecated Use `retry.maxTimeout`. */
      maxTimeout?: number;
    };

export const DefaultProcessorLockRenewRetryOptions: AsyncRetryOptions = {
  retries: 3,
  minTimeout: 100,
  factor: 1.5,
  maxTimeout: 2_000,
  shouldRetryError: isTransientError,
};

export type ResetProcessorCheckpointResult =
  | {
      success: true;
      newCheckpoint: ProcessorCheckpoint | null;
    }
  | {
      success: false;
      reason: 'MISMATCH';
    };

export type Checkpointer<...> = {
  read: ReadProcessorCheckpoint<HandlerContext>;
  store: StoreProcessorCheckpoint<...>; // accepts processorInstanceId?; reason adds 'TAKEN_OVER'
  reset: (
    options: {
      processorId: string;
      partition?: string;
      version?: number;
      toPosition?: ProcessorCheckpoint | 'BEGINNING';
      expectedCheckpoint?: ProcessorCheckpoint | null;
    },
    context: HandlerContext,
  ) => Promise<ResetProcessorCheckpointResult>;
};
```

#### Behavioral rules and defaults

- **Factory exports and lifecycle conventions:** `emmett` exports `getInMemoryMessageQueue(options?: { clock?: Clock; observability?: QueueObservabilityConfig; database?: InMemoryDatabase })`, `inMemoryQueueConsumer`, and `forwardToQueue` (`inMemoryCheckpointer` scopes checkpoints by `(processorId, partition, version)`, as on `main`, so multiple `type: 'stream'` queues in memory do not overwrite each other). `emmett-postgresql` exports `getPostgreSQLMessageQueue(options)` (following `getPostgreSQLEventStore`'s non-deprecated `{ driver, ...PoolOrConnectionOptions<Driver> }` convention — no deprecated `(connectionString, options?)` overload — with `schema?: { autoMigration?, databaseSchemaName?, migrationTable?, queues? }`, `claimMode?`, `clock?`, `observability?: QueueObservabilityConfig`, `hooks?: { onClose? }`, `ensureQueuePartition`, `close()`, and `schema: { component, migrations, sql(), ensureMigrated(), migrate() }`) and `postgreSQLQueueConsumer`. `emmett-sqlite` exports `getSQLiteMessageQueue(options)` (following `getSQLiteEventStore`'s `{ driver, ...PoolOrConnectionOptions<Driver> }` convention with `schema?: { autoMigration?, databaseSchemaName?, migrationTable? }`, `onScheduleAlarm?`, `clock?`, `observability?: QueueObservabilityConfig`, `hooks?: { onClose? }`, `close()`, and `schema: { component, migrations, sql(), ensureMigrated(), migrate() }`) and `sqliteQueueConsumer` (with `onScheduleAlarm?`). Queues follow the close conventions PR `#484` set for event stores (Q46): `getPostgreSQLMessageQueue` and `getSQLiteMessageQueue` return a queue with `close()` and `[Symbol.asyncDispose]`, registered through `closeable(..., { stage: 'resources' })`, so on shutdown a queue closes only after the consumers using it have closed in the `work` step; `close()` runs once, closes only a pool the queue created, and then runs `hooks.onClose`. `getInMemoryMessageQueue` returns a queue with `close()` and `[Symbol.asyncDispose]` that registers no shutdown listener, like `getInMemoryEventStore`. `close()` releases only what the queue owns (Q89): a queue that created its pool closes it, and later calls fail with the pool's error; a queue given a pool, and the in-memory queue, which owns nothing to release, keep working after `close()`, as event stores do. The in-memory queue exposes `database: InMemoryDatabase`, like `InMemoryEventStore.database`, and uses `options.database` or a new `InMemoryDatabase` when it is omitted, as `getInMemoryEventStore` does; a dead-letter queue for in-memory processors is created with `database: eventStore.database`. A `QueueConsumer` never closes the queue it was given. The core `MessageQueue` type and the core `EventStore` type both declare `close: () => Promise<void>` (Q102); every event store already implements it, so adding it to `EventStore` changes only code that builds an `EventStore` by hand. `BaseMessageProcessorOptions` and `MessageConsumerOptions['processorDefaults']` add `deadLetter?: DeadLetterOptions` (overridden by `QueueDeadLetterOptions` on `QueueConsumer`). SQLite queue modules follow `emmett-sqlite`'s driver-isolation and runtime rules (no `node:*` imports — use Web-standard `crypto.randomUUID()` — and no direct value imports of `sqlite3` or `cloudflare` Dumbo drivers outside driver folders).
- **Consumer vs. processor scopes on `QueueConsumer`:** `QueueConsumer` is parameterized by `Type extends QueueType = 'queue'` so `eachBatch` handlers on `type: 'queue'` accept `QueueBatchMessageHandlerResult` (`PARTIAL`) while `type: 'stream'` handlers accept only `BatchMessageHandlerResult` at compile time. On `type: 'queue'`, `QueueConsumer` commits its short `claim` tx before delivering to processors, runs `reactor` with no DB transaction (`QueueConsumerHandlerContext`), and lets PG/SQLite `projector` run inside its own short `postgreSQLProcessingScope` / `sqliteProcessingScope` (providing `execute`/`connection`/`transaction`/`pool` without a checkpointer). On `type: 'stream'`, PG/SQLite processors use their standard transactional `processingScope` with `Checkpointer`.
- **Position format:** Every `MessageQueue` method identifies messages by `position: string` matching `message.metadata.channel.position`. InMemory, SQLite, and PG `type: 'queue'` use 19-digit zero-padded `bigIntProcessorCheckpoint(seq)` (`'0000000000000000001'`). PG `type: 'stream'` uses Emmett's existing compound format `${txId.toString().padStart(20, '0')}:${bigIntProcessorCheckpoint(seq)}` (`PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint`).
- **Identifiers & defaults on `enqueue`, `claim`, `peek`, `renewLease`, `move`:** `stream_id` resolves in order: `options.streamId` → `message.metadata?.streamName` → `queueName` (never `NULL`). If a standalone message has no `metadata.messageId`, generate a UUID v4. `claim` generates a UUID v4 `leaseToken` per batch claim. `peek` defaults `limit` to `100`; `renewLease` defaults `leaseTimeoutInMs` to `30_000`. `EnqueueQueueMessagesOptions` forbids passing both `delayInMs` and `deliverAt` (and forbids both on `type: 'stream'`) at compile time and runtime. `MoveQueueMessagesOptions` forbids passing both `positions` and `limit` at compile time and runtime; `move` defaults `limit` to `100`, skips actively leased rows (`visible_at > now AND lease_token IS NOT NULL`, `FOR UPDATE SKIP LOCKED` on PG), treats `fromQueue === toQueue` as a no-op returning `{ movedCount: 0, positions: [] }`, and throws `EmmettError` if `toQueue` is a `type: 'stream'` queue.
- **No lease controls on handlers:** `leaseToken` never appears on `message.metadata` and `lease` never appears on `QueueConsumer` handler `context`. A failed background `autoRenewLease` call never crashes the in-flight handler; its handling is described under `QueueConsumer` claim, settle and lease renewal failures.
- **`QueueConsumer` claim, settle and lease renewal failures:** `claim` is the queue consumer's read, so it goes through the core consumer read retry with `resilience.retryOptions`, default `DefaultConsumerReadRetryOptions` (transient errors retried forever, 100 ms growing 1.5 times up to 10 s, with jitter); each retry logs `warn` `emmett.consumer.read.retry`, and an error that ends the run logs `error` `emmett.queue.claim.exception`, ends the run, and makes `start()` reject. The settle after delivery (`ack`, `nack`, and the dead-letter move with its fenced source-row delete) uses the same `resilience.retryOptions`; each retry logs `warn` `emmett.queue.ack.retry`, `emmett.queue.nack.retry` or `emmett.queue.dead_letter.move.retry`, and an error that ends the run logs the matching `.exception` at `error`. A stop or close ends a claim or settle retry wait at once; an unsettled row is redelivered when its lease expires. A settle that changes 0 rows is not an error and is not retried. Lease renewal (`autoRenewLease`) follows processor lock renewal: a transient error is retried with `renewRetry ?? DefaultProcessorLockRenewRetryOptions`, logging `warn` `emmett.queue.lease.renew.retry` per retry; when the retries run out it logs `error` `emmett.queue.lease.renew.exception` and renews again at the next interval; a non-transient error logs the same `error` and stops renewing that batch while its handler keeps running; a renewal that renews 0 rows (`'expired'`) is not an error, and those rows are not renewed again. Lease renewal and its retries go on while a stop lets the in-flight batch finish, and end once that batch is settled, `maxLeaseDurationInMs` is reached, or the run has ended, as a processor clears its lock renewal timer when its stop has ended; aborting the handlers' `context.signal` does not end them (Q88). A run ends with its batch unsettled when a stop or close ends a settle retry wait, or when a settle error ends the run. Claim and settle retry waits run on the consumer `scheduler` (Q83). The lease renewal interval runs on the consumer `scheduler`, and its retries use `asyncRetry` with `renewRetry`, as processor lock renewal does (Q86).
- **`nackBackoff` calculation:** `delay = Math.min(maxDelayInMs, initialDelayInMs * factor ** (receiveCount - 1))`, multiplied by uniform `[0.5, 1.0]` when `randomize: true` (exact value when `randomize: false`).
- **Event Store hooks & `forwardToQueue`:** Keep `DefaultEventStoreOptions['hooks']` backward-compatible so `emmett-mongodb` compiles untouched; extend `InMemoryEventStore`, `PostgresEventStore`, and `SQLiteEventStore` to support `hooks` arrays, `onBeforeCommit`, and `onAfterCommit` (each `onAfterCommit` hook runs in order via `tryPublishMessagesAfterCommit`, isolating errors per hook so committed appends never reject). `EventStore` commit context carries per-commit hook state cleanly between `onBeforeCommit` and `onAfterCommit` (so concurrent `appendToStream` / `withSession` calls sharing one `forwardToQueue` instance never rely on shared closure state or forbidden `WeakMap`). When `forwardToQueue` is configured with `publishAfterCommit` on non-caller-managed commits, `onBeforeCommit` enqueues mapped messages with `delayInMs = gracePeriodInMs` and records their mapped payloads + `positions` in the commit state, and `onAfterCommit` passes those mapped `RecordedQueueMessage[]` (carrying `metadata.channel.position` and `metadata.messageId`) to `publishAfterCommit`, matches `PARTIAL.failedMessages` by `metadata.channel.position` / `metadata.messageId`, deletes accepted `positions` in one batch `queue.delete(...)`, and swallows errors or partial failures so committed appends never reject. `ForwardToQueueOptions` forbids `publishAfterCommit` / `gracePeriodInMs` when `type: 'stream'` at compile time and runtime.
- **Dead-letter naming, fencing, and metadata:** Default DLQ name is `dlq:<queueName>` for `'queue'` and `'stream'` queues, and `dlq:<processorId>` for Event Store processors. `DeadLetterMetadata.sourceName` is `queue_name` for `'queue'` / `'stream'` and processor `partition` (such as `'emt:default'`) for `'event_store'`. `reason` is `'dead_letter_policy_matched'` for policy dead-letters and `'max_receive_count_exceeded'` (with `processorId: undefined`) for queue crash-loop caps. Default `DeadLetterPolicy` is `{ shouldDeadLetter: (error) => !isTransientError(error), afterAttempts: 1 }`. On `type: 'queue'`, `deadLetterMove` (and multi-processor DLQ + `nack` settlement) filters source rows by `AND lease_token = $tok` so expired workers cannot delete a reclaimed row or insert phantom DLQ rows. On offset consumers (`eventStoreConsumer` and `type: 'stream'`), `processors.ts` retries dead-letterable errors in-process while `attempt < afterAttempts` regardless of `isTransientError`, and falls back to single-message isolation when an `eachBatch` handler (such as `projector`) throws without identifying the failing message. `queue.move(from, to, ...)` copies `message_data` and `message_metadata` unchanged (resetting `receive_count = 0`, `lease_token = NULL`, `visible_at = now`); dead-letter moves merge `deadLetter: DeadLetterMetadata` into `message_metadata`.
- **Dead-letter queue connection check:** `getPostgreSQLMessageQueue` and `getSQLiteMessageQueue` expose the `pool` and `connectionOptions` they were created with. PostgreSQL and SQLite processors compare them with the pool and connection options their checkpoints use, by the same rule as `sameConnectionAsConsumer`: they match when the pools are the same object or the connection options are deep-equal. The comparison runs in the processor's `processingScope` at `start()`, where `sameConnectionAsConsumer` runs, because a processor that shares the consumer's pool knows it only from the consumer's session. A mismatch fails the start with an `EmmettError` naming the processor (criterion 9.11). An in-memory processor's `deadLetter.queue` must use the same `InMemoryDatabase` as its checkpoints, checked the same way at `start()`. MongoDB and EventStoreDB have no queue in this work, so a MongoDB or EventStoreDB processor configured with `deadLetter` fails its start with an `EmmettError` naming the processor (criterion 9.12, Q78). `type: 'queue'` consumers need no check, as their DLQ rows live in the same `emt_queue_messages` table.
- **Processor lock renewal ownership and error handling:** The processor owns 100% of lock renewal via a single `unref`'d timer firing every `renewIntervalInMs` (started after lock acquisition in `start()`, reset after successful checkpoint writes so active processors do not issue redundant renewals, and cleared on `stop()`, takeover, or non-transient error). `MessageProcessor` adds no `renewLock` method and `MessageConsumer` stays blind to locks (on empty polls it only checks whether any processor remains active so the consumer stops cleanly when all processors become inactive). When `lock.renew` returns `false` (takeover), never retry — stop only that processor (`isActive = false`). When `lock.renew` throws a transient error (`shouldRetryError(err) === true`), retry via `asyncRetry` using `renewRetry ?? DefaultProcessorLockRenewRetryOptions` (logging `warn` `emmett.processor.lock.renew.retry` per retry); if retries still fail, log `error` `emmett.processor.lock.renew.exception`, keep that processor active, and wait one `renewIntervalInMs` before trying again. When `lock.renew` throws a non-transient error (`shouldRetryError(err) === false`), do not retry — log `error` `emmett.processor.lock.renew.exception` and stop only that processor (`isActive = false`), leaving sibling processors running.
- **Consumer lifecycle (`#485`):** Every consumer (the Event Store consumers and `QueueConsumer`) uses one lifecycle in core `consumers.ts`; only the delivery loop differs (read from processor positions and store checkpoints, or claim, settle, and renew leases). A run owns one `AbortController` and one promise that resolves when the run has ended; `stop()` and `close()` abort the run and await that promise, and the run ends in the order of Solution section 5. `stop()` and a run that ends on its own share one set of stop steps: abort the signal, let the batch in progress finish, stop the processors and release their locks, set `'stopped'`, call `onStop`. A `stop()` called from outside aborts the run and waits for those steps; a run that ends on its own, and a start that fails, run them itself, because the run cannot wait for the public `stop()`, which waits for the run (Q90, Q92). `ConsumerHooks` gets `onStop?: () => Promise<void>`, called and awaited each time a stop has ended, as section 5 says, inside the span `emmett.consumer.hooks.on_stop`, like `onClose` inside `emmett.consumer.hooks.on_close`. An error from `onStop`, like any failed stop or close step, does not undo the stop or skip the steps after it: `status` stays `'stopped'`, a `close()` that is running still closes the processors, the source and the pools and reaches `'closed'`, the failure is recorded in telemetry, and the call that waited rejects at the end, as section 5 describes (Q93, Q94). Each step of `stop()` and `close()` runs in its own guard that records a failure and goes on; the errors are thrown together after the last step. A driver that closes a pool or client it created in the consumer's `onClose` (PostgreSQL, SQLite, MongoDB, EventStoreDB) still closes it when the application's `onClose` throws, and then throws by the same rule, so a pool error never replaces the application's error (Q101). `MessageConsumerSetup`, which drivers fill in around the user's options, gets an optional `reentrancyContext?: ConsumerReentrancyContext`, shaped like Dumbo's `SQLiteConnectionContext`: `current()` returns the consumer and the sequence (`'stop'` or `'close'`) whose steps are running, and `run()` runs the steps with them. The stored value also says whether that sequence is still running; the consumer sets it to ended when the sequence ends, and `close()`, `stop()` and `start()` treat a call as nested only while it is running. Once `close()` has been called, the running sequence reports `'close'`. Core exports `createConsumerReentrancyContext()`, which, as Dumbo's `createSQLiteConnectionContext()` does, returns `undefined` when `process.getBuiltinModule?.('node:async_hooks')` gives nothing, and otherwise a context backed by `AsyncLocalStorage`. The core consumer uses `options.reentrancyContext ?? createConsumerReentrancyContext()`, as Dumbo's `sqlite3SingletonPool` uses `options.connectionContext ?? createSQLiteConnectionContext()`, so every consumer, the in-memory ones included, gets it where the runtime allows; a driver can pass its own (Q99). `close()`, `stop()` and `start()` check `current()` first and handle a call from the consumer's own steps as section 5 describes (Q96, Q97). The JSDoc of `onStop` and `onClose` says not to await `close()`, `stop()` or `start()` of the same consumer inside them. The public `MessageConsumer` type keeps `start`, `stop`, `close`, `whenStarted` and `isRunning`; only their behaviour changes, as section 5 describes. It adds `readonly status: ConsumerStatus`, with `export type ConsumerStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'closing' | 'closed';`. `status` moves as Solution section 5 shows: `close()` stops the run first, so `'closing'` starts only after the stop has ended, and `'closed'` is set when the close has ended. `isRunning` is `true` while `status` is `'starting'`, `'running'` or `'stopping'` (Q75, Q77, Q87). A `start()` called while another `start()` waits returns the waiting start's promise and records `emmett.consumer.start.result = 'already_running'`, as a `start()` during a run does today. The consumer registers its shutdown listener (`onShutdown(close)`, `work` step) in `start()` and removes it in `close()`. The run's abort signal reaches handlers through an optional field on the core handler context, so every driver context gets it:

  ```ts
  export type MessageHandlerContext<...> = WithObservabilityScope<
    HandlerContext & {
      session: Session;
      messageSource?: Pick<MessageSource, 'name' | 'partition'>;
      signal?: AbortSignal; // aborted when the run stops
    }
  >;
  ```

  On `QueueConsumer`, the run's signal is also aborted when the `signal` option is aborted, and aborting that option is the same as calling `stop()`.

- **Processor lifecycle (`#485`):** `MessageProcessor` adds a required `stop()` with the same signature as `close()`:

  ```ts
  export type MessageProcessor<...> = {
    // existing members unchanged
    start: (options?: PartialHandlerContext<HandlerContext>) => Promise<CurrentMessageProcessorPosition | undefined>;
    stop: (options?: PartialHandlerContext<HandlerContext>) => Promise<void>; // new
    close: (options?: PartialHandlerContext<HandlerContext>) => Promise<void>;
    [Symbol.asyncDispose]: () => Promise<void>; // calls close()
  };
  ```

  `start()` acquires the lock and resolves the start position; it rejects with an `EmmettError` after `close()`, and when `stop()`, `close()`, or an aborted caller signal cancels its start, it resolves to `undefined` without starting (releasing any lock it acquired and recording `emmett.processor.start.result = 'cancelled'`, not an error). `stop()` during the processor's own `start()` aborts that wait and resolves after the start has settled, releasing the lock if the start got it. Before the consumer's resilience policy retries a failed start, the processors started in the failed attempt are stopped. `stop()` clears the lock renewal timer, rejects pending `whenProcessed` waits, drops the cached checkpoint so the next `start()` reads the stored one, and releases the lock; a processor without a lock (`type: 'queue'`, unlocked SQLite) has nothing to release. Concurrent `stop()` calls share one promise, and `stop()` on a processor that is already stopped or closed resolves at once. `close()` calls `stop()`, then runs `onClose` and closes the pool the processor created itself, and runs once; the PostgreSQL processor therefore closes its own pool in `close()`, not when a run ends. The consumer calls `processor.stop()` when a run ends and `processor.close()` when it closes, and it stays blind to locks. Processors register no shutdown listener. A failed `lock.release` does not skip the processor's other steps: the processor records it in telemetry (`error` `emmett.processor.lock.release.exception`), counts the lock as no longer held, still runs `onClose` and closes its own pool, and then its `stop()` or `close()` rejects with the release error, as section 5 says for any failed step (Q94). The release is not retried. Like the required `[Symbol.asyncDispose]` from PR `#484`, the required `stop` is a breaking change for processors written by hand; processors made with `reactor`, `projector` or `workflowProcessor` have it.

- **Lock timeout and acquisition defaults:** `postgreSQLProcessorLock` and `sqliteProcessorLock` default `lockTimeoutSeconds` to `30` (was `300`), so they renew every `10_000` ms, and they expose `timeoutInMs`. Research: [Lock Renewal Error Handling](lock-renewal-error-handling/findings.md). The retry kind of `LockAcquisitionPolicy` takes `AsyncRetryOptions` in a nested `retry` field, like every other retry setting in Emmett (processor `retry`, `processorDefaults.retry`, `renewRetry`, the `handleCommand` `retry`, the consumer read retry), and `retry.retries` counts retries after the first try, as `async-retry` does. The flat `retries`, `minTimeout` and `maxTimeout` stay for backward compatibility, marked `@deprecated` and removed in the next major; they keep their meaning (`retries` counts all tries), and `retry` wins when both are set.
  - **Drivers pass only a given policy.** On `main`, `postgreSQLProcessor` passes `lock.acquisitionPolicy ?? DefaultPostgreSQLProcessorLockPolicy` and the SQLite processors pass `DefaultProcessorLockPolicy`, both `{ type: 'fail' }`, so the core never sees a missing policy. They now pass `lock.acquisitionPolicy` only when it is given. `DefaultPostgreSQLProcessorLockPolicy` stays exported, marked `@deprecated`, and is no longer applied. The deprecated `lockAcquisitionPolicy` option of `postgreSQLProcessorLock`, which no code reads, stays as it is.
  - **Default at processor start.** When a processor has no `acquisitionPolicy` and its lock has `timeoutInMs`, `processor.start()` uses `{ type: 'retry', retry: { forever: true, minTimeout: 100, factor: 1.5, maxTimeout: 5_000, randomize: true, maxRetryTime: timeoutInMs + renewIntervalInMs, shouldRetryError: isTransientError } }`, 40 s with the defaults. A held lock is always retried. Each retry, after a held lock or after a transient error, logs `warn` `emmett.processor.lock.acquire.retry`. `shouldRetryError` decides only for an error the lock query throws: a transient error is retried within the same `maxRetryTime`, and any other error ends the wait (Q82). Every acquisition policy runs through `asyncRetry`, which takes the processor's `clock` and `scheduler` and the run's `AbortSignal`. A held lock is a retried result, and `asyncRetry` never passes a retried result to `shouldRetryError`. This is the `asyncRetry` of the retry work on `processor-lock-outside-transaction` (`#488`), which also replaces `withRetry`, and this work builds on it (Q98). The `utils/retry.ts` wrapper on `main` takes no `clock`, `scheduler` or signal and passes a retried result to `shouldRetryError`, so with `isTransientError` it would end the wait on the first held lock. When the wait ends on a held lock, `processor.start()` throws an `EmmettError` naming the processor (Q85). When it ends on a thrown error, transient or not, `processor.start()` throws `EmmettError.mapFrom(error)`, as the consumer does for processor failures: an `EmmettError` as it is, and any other error as an `EmmettError` with its message, stack, `code` and status taken from its `status` or `errorCode`, so Dumbo's transient errors (`503`) stay transient and the consumer's start retry starts the processor again once the database is back (Q105). A lock without `timeoutInMs` falls back to the exported `DefaultProcessorLockPolicy` (`{ type: 'fail' }`).
  - **Waits.** Each try runs in its own short `processingScope`. The default's waits are computed like `async-retry` computes them, with jitter, run on the processor's `scheduler`, and measure `maxRetryTime` on the processor's `clock`; for processors registered on a consumer both default to the consumer's, as for the processor's batch retries. Every wait ends at once when the run is aborted, so no lock wait can hold up a stop or a shutdown.
  - **Explicit policies.** An explicit `acquisitionPolicy`, in either form, works as today (Q67): its waits are computed like `async-retry` computes them (`minTimeout` 1000, `factor` 2, and jitter unless `randomize: false` is set), the deprecated flat form retries every thrown error as it sets no `shouldRetryError`, and a nested `retry` uses its own `shouldRetryError` for thrown errors while a held lock is always retried. Like the default, it runs on the processor's `scheduler` and ends at once when the run is aborted. `{ type: 'skip' }` works as today: one try, no wait, and on a held lock `processor.start()` resolves without the lock and the processor runs unlocked: it is active and handles messages.
  - **Rebuilds.** `rebuildPostgreSQLProjections` keeps its 100 tries, written as `{ type: 'retry', retry: { retries: 99, minTimeout: 100, maxTimeout: 5_000 } }`, about 8 minutes with waits computed like `async-retry`. `rebuildSQLiteProjections` has no `lock` option and gets no acquisition default (Q79).
  - Consumer start on SQLite with `sqliteProcessorLock` follows the same rules as on PostgreSQL.
- **Processor instance identity:** `processorInstanceId` stays the existing per-processor option, used exactly as given, and is both the lock owner identity and the checkpoint fencing token. Without it, Emmett keeps generating `${processorId}:${uuid}` per process start; `rebuildPostgreSQLProjections` keeps a random id per rebuild. No consumer-level option is added.
- **Resilience guide (`#485`):** A new framework-independent guide in `src/docs/guides` covers graceful shutdown (the `entryPoints`, `work` and `resources` steps, what registers itself, `onShutdown`, `exitOnShutdown`, `await using`), the stop, close and restart behaviour of Solution section 5 (with the rule not to await `close()`, `stop()` or `start()` of the same consumer inside `onStop` or `onClose`, and `resilience` for retrying a failed start), the lock timeout with an upgrade note (set `lockTimeoutSeconds: 300` while instances of a version without lock renewal still run), `processorInstanceId` as the production setup, and the serverless `QueueConsumer` example. The Fastify guide's "Graceful Shutdown" section moves there; the Fastify page keeps only its entry-points part and links to the guide, and the Express and Hono pages, which have no shutdown section, get a link to it.
- **Live `'MISMATCH'` and `'TAKEN_OVER'`:** Both reasons are excluded from `attemptBatchWithRetries` (never retried), roll back the batch transaction on transactional stores (PostgreSQL, `sqlite3`, `durableObject`), leave stored checkpoints untouched on all stores including Cloudflare `d1`, and return `STOP`.
- **Work added to existing operations:**
  - `eventStore.appendToStream`: zero extra queries unless `forwardToQueue` is configured and at least one message passes `filter`; when configured, adds one batched `INSERT` into `emt_queue_messages` inside the append transaction (or D1 batch), plus optional post-commit `publishAfterCommit` and batch `DELETE`.
  - Offset processors: idle PostgreSQL processors (and SQLite processors that explicitly opt into `lock: true` or `lock: { ... }`) run at most one single-row `UPDATE emt_processors` per `renewIntervalInMs`. With the 30-second default lock timeout and renewal every third of it, that is one `UPDATE` every 10 seconds per locked processor per instance, instead of one every 100 seconds with the old 300-second default. Active checkpoint writes check `processor_instance_id` inside the existing `store_processor_checkpoint` query (zero extra round-trips). Unlocked SQLite processors execute zero lock queries.

### 2. PostgreSQL Storage, Performance & SQL (`emmett-postgresql`)

#### Why PostgreSQL stays fast and transaction-pooler safe

- **One partitioned table (`emt_queue_messages`):** Partitioning `BY LIST (queue_name)` with `PRIMARY KEY (queue_name, seq)` isolates hot queues from each other and lets operators sub-partition dedicated queues `BY RANGE (seq)` (for example via `pg_partman` or future retention sweepers) without changing the primary key.
- **Physical row layout:** Columns are ordered from largest fixed size (`BIGINT`, `XID8`, `TIMESTAMPTZ`) to 4-byte (`INT`) to variable-length (`TEXT`, `JSONB`) to minimize tuple padding. Mutable `'queue'` partitions use `fillfactor = 80` to leave heap headroom for updates; immutable `'stream'` partitions use `fillfactor = 100`. JSONB columns use `COMPRESSION lz4` on PostgreSQL 14+ to cut TOAST CPU and disk overhead. Hot queue tables have zero foreign keys and zero per-row triggers.
- **Lock-free index creation:** Every `CREATE INDEX` runs inside an `IF to_regclass(...) IS NULL` check so startup migrations never take unnecessary `SHARE` locks.
- **Real B-tree `stream_id` index for FIFO:** Indexing `stream_id` with `INCLUDE (visible_at)` gives fast index-only scans for per-stream head lookups instead of slow JSONB GIN scans.
- **Safe `claim` query plans:** Wrapping candidate selection in `AS MATERIALIZED` stops PostgreSQL from inlining the CTE and locking rows in the wrong order. For FIFO, sorting ready heads in `ordered_heads AS MATERIALIZED` _before_ calling `pg_try_advisory_xact_lock` ensures `LIMIT $2` stops acquiring advisory locks after `$2` rows instead of locking every stream in the queue. Checking `m.visible_at IS NOT NULL AND m.visible_at <= $now` on the locked table `m` (and in the `UPDATE` `WHERE`) ensures PostgreSQL `READ COMMITTED` recheck rejects rows claimed concurrently by another worker.
- **Consistent timestamps & rolling-upgrade safe `_v2` procedures:** Lease, grace-period, and processor lock timestamps capture a single `v_current_time := COALESCE(p_now, clock_timestamp())` per procedure invocation (`COALESCE(p_now, now())` on release) so long transactions do not freeze timestamps at transaction start while keeping `created_at` and `last_updated` consistent within a call. When a caller explicitly injects a custom `clock`, PostgreSQL binds `new Date(clock.now())` to `p_now` (`NULL` otherwise so production uses PostgreSQL's server clock without cross-replica skew). Processor lock and checkpoint procedure changes ship as additive `_v2` functions (`emt_try_acquire_processor_lock_v2`, `emt_release_processor_lock_v2`, `store_processor_checkpoint_v2`), leaving the v1 functions untouched for zero-downtime rolling upgrades.
- **Transaction-pooler safety (AWS RDS Proxy / PgBouncer):** Every hot-path operation runs as plain parameterized single-CTE SQL (no `PREPARE`, no `SAVEPOINT`, no session `pg_advisory_lock*`/`pg_advisory_unlock`, no `LISTEN`, no `SET`, no temp tables). PL/pgSQL is used strictly for dynamic partition DDL (`emt_add_queue_partition`) and the additive `_v2` `emt_processors` functions (`emt_try_acquire_processor_lock_v2`, `emt_release_processor_lock_v2`, `store_processor_checkpoint_v2`). Batch operations use `unnest(...)` to stay at one round-trip per batch.

#### Exact PostgreSQL DDL

All schema-qualified references follow Emmett's `tableReference(databaseSchemaName, ...)` and `postgreSQLFunctionName(databaseSchemaName, ...)` helpers. Register `emt_queue_messages` (with `emt_queue_messages_default` and any declarative `queues` partitions) as Dumbo `schemaComponent` `emt:postgresql:queues` (`1.1.0`), honoring `autoMigration: 'CreateOrUpdate' | 'EnsureMigrated' | 'None'`. The `emt:postgresql:queues` migration also creates, with no condition, `emt_processors`, `emt_processors_default` and `emt_projections` when they do not exist, plus `store_processor_checkpoint_v2`, `emt_try_acquire_processor_lock_v2`, and `emt_release_processor_lock_v2`, at startup like the event store's tables, so a database with only queues works without `emt_messages`. The change is additive. The `_v2` functions are the ones released in `1.0.0-rc.2` (PR `#480`) and stay unchanged; no `_v3` is added. `emt_try_acquire_processor_lock_v2` always references `emt_projections` and inserts a row only when `p_projection_name IS NOT NULL`, so `type: 'stream'` queue projectors pass `p_projection_name = NULL` (Q81). Event Store migrations use `semver:kebab-case` IDs: the processor lock fencing migration already on `main` is `emt:postgresql:eventstore:1.0.0:processor-lock-fencing`, and the `processors-default-partition` migration, not built yet, is `emt:postgresql:eventstore:1.1.0:processors-default-partition` (guarded with `IF to_regclass('<schema>.emt_processors') IS NOT NULL` for fresh DB upgrades, alongside adding `emt_processors_default` to `processorsTableSQLFor`), leaving the staged `0.44.0` cleanup migrations untouched in `1_1_0/`.

```sql
CREATE TABLE IF NOT EXISTS emt_queue_messages (
    seq                    BIGINT      GENERATED ALWAYS AS IDENTITY,
    transaction_id         XID8        NOT NULL DEFAULT pg_current_xact_id(),
    created_at             TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    visible_at             TIMESTAMPTZ NULL,
    message_schema_version INT         NOT NULL DEFAULT 1,
    receive_count          INT         NULL,
    lease_token            UUID        NULL,
    queue_name             TEXT        NOT NULL,
    stream_id              TEXT        NOT NULL,
    message_id             TEXT        NOT NULL,
    message_kind           TEXT        NOT NULL DEFAULT 'E',
    message_type           TEXT        NOT NULL,
    message_data           JSONB       NOT NULL,
    message_metadata       JSONB       NOT NULL DEFAULT '{}'::jsonb,
    PRIMARY KEY (queue_name, seq)
) PARTITION BY LIST (queue_name);

-- Applied on PostgreSQL 14+ (guarded if server lacks lz4):
ALTER TABLE emt_queue_messages ALTER COLUMN message_data SET COMPRESSION lz4;
ALTER TABLE emt_queue_messages ALTER COLUMN message_metadata SET COMPRESSION lz4;

CREATE TABLE IF NOT EXISTS emt_queue_messages_default
    PARTITION OF emt_queue_messages DEFAULT WITH (fillfactor = 80);

-- Each index guarded by IF to_regclass('<schema>.<index_name>') IS NULL THEN ...
CREATE INDEX idx_emt_queue_messages_default_ready
    ON emt_queue_messages_default (queue_name, visible_at, seq)
    WHERE visible_at IS NOT NULL;
CREATE INDEX idx_emt_queue_messages_default_fifo
    ON emt_queue_messages_default (queue_name, stream_id, seq)
    INCLUDE (visible_at)
    WHERE visible_at IS NOT NULL;
CREATE INDEX idx_emt_queue_messages_default_stream
    ON emt_queue_messages_default (queue_name, transaction_id, seq);

-- Extended existing table (also added to event store emt_processors migrations for both default and custom schemas):
CREATE TABLE IF NOT EXISTS emt_processors_default
    PARTITION OF emt_processors DEFAULT;
```

#### PL/pgSQL vs. Plain SQL operation table

| Operation                                                   | Mechanism                                                | Exact SQL contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| :---------------------------------------------------------- | :------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `emt_add_queue_partition(p_queue_name, p_type, p_ordering)` | **PL/pgSQL** (DDL)                                       | Self-contained partition-name sanitization (no dependency on Event Store's `emt_sanitize_name`). First checks if the dedicated leaf partition already exists: if it exists with matching policy indexes for `(p_type, p_ordering)`, returns as an idempotent no-op; if `p_type` or `p_ordering` conflicts, raises an exception (mapped to `EmmettError`). Otherwise checks `IF EXISTS (SELECT 1 FROM emt_queue_messages_default WHERE queue_name = p_queue_name LIMIT 1) THEN RAISE EXCEPTION ...` (mapped to `EmmettError`, never moves or locks rows), creates leaf partition `FOR VALUES IN (p_queue_name)` with `fillfactor = 80` (`'queue'`) or `100` (`'stream'`), and creates only policy indexes guarded by `to_regclass(...) IS NULL`: `'queue'+'standard'` → ready index; `'queue'+'fifo'` → ready + FIFO index; `'stream'` → stream index. |
| `emt_try_acquire_processor_lock_v2`                         | **PL/pgSQL** (additive `_v2`)                            | Keeps v1 `emt_try_acquire_processor_lock` untouched for rolling upgrades. Adds optional `p_now TIMESTAMPTZ DEFAULT NULL` and captures `v_current_time := COALESCE(p_now, clock_timestamp())` once so `created_at`, `last_updated`, and expiry comparisons stay consistent within the call.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `emt_release_processor_lock_v2`                             | **PL/pgSQL** (additive `_v2`)                            | Keeps v1 `emt_release_processor_lock` untouched for rolling upgrades. Removes `PERFORM pg_advisory_unlock(p_lock_key)`, adds optional `p_now TIMESTAMPTZ DEFAULT NULL`, and captures `v_current_time := COALESCE(p_now, now())` once.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `store_processor_checkpoint_v2`                             | **PL/pgSQL** (additive `_v2`)                            | Keeps v1 `store_processor_checkpoint` untouched for rolling upgrades. Adds optional `p_now TIMESTAMPTZ DEFAULT NULL` capturing `v_current_time := COALESCE(p_now, clock_timestamp())` once; adds `"processor_instance_id"` (`p_processor_instance_id`) to `INSERT`; adds `AND (p_processor_instance_id = 'emt:unknown' OR "processor_instance_id" = p_processor_instance_id)` to every `UPDATE`; in fallback `SELECT "last_processed_checkpoint", "processor_instance_id"`, checks owner mismatch first (`IF FOUND AND p_processor_instance_id <> 'emt:unknown' AND current_instance_id IS DISTINCT FROM p_processor_instance_id THEN RETURN 4;`) before checking `current_position`. Return codes: `0 = IGNORED`, `1 = OK`, `2 = MISMATCH`, `3 = CURRENT_AHEAD`, `4 = TAKEN_OVER`.                                                                    |
| `enqueue`                                                   | **Plain SQL** (`unnest`)                                 | `INSERT INTO emt_queue_messages (...) SELECT ... FROM unnest(...) RETURNING transaction_id, seq`. Binds `visible_at = NULL, receive_count = NULL, lease_token = NULL` for `type: 'stream'`, and `visible_at = $now + delay, receive_count = 0, lease_token = NULL` for `type: 'queue'`. Formats positions as 19-digit `seq` (`'queue'`) or compound `'txId:seq'` (`'stream'`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `claim` (`standard`, `fifo`, `exclusive`, `none`)           | **Plain SQL**                                            | See exact SQL templates below. When `maxReceiveCount` is set, runs a separate bounded (`LIMIT $batchSize`) `FOR UPDATE SKIP LOCKED` statement moving expired rows with `receive_count >= maxReceiveCount` into `deadLetterQueue` (`reason: 'max_receive_count_exceeded'`, `processorId: undefined`) **first** inside the same claim transaction before the claim CTE (avoiding PostgreSQL single-statement CTE MVCC visibility of deleted rows and returning `movedCount` so `queueCollector` emits `emmett.queue.dead_letter.move` only when `movedCount > 0`).                                                                                                                                                                                                                                                                                      |
| `ack`                                                       | **Plain SQL** (`unnest`)                                 | `DELETE FROM emt_queue_messages m USING unnest($2::bigint[], $3::uuid[]) AS v(seq, tok) WHERE m.queue_name = $1 AND m.seq = v.seq AND m.lease_token = v.tok` (returns `rowCount`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `nack`                                                      | **Plain SQL** (`unnest`)                                 | `UPDATE emt_queue_messages m SET visible_at = $now + (v.delay_ms * interval '1 millisecond'), lease_token = NULL FROM unnest($2::bigint[], $3::uuid[], $4::bigint[]) AS v(seq, tok, delay_ms) WHERE m.queue_name = $1 AND m.seq = v.seq AND m.lease_token = v.tok` (returns `rowCount`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `renewLease`                                                | **Plain SQL** (`unnest`)                                 | `UPDATE emt_queue_messages m SET visible_at = $now + (v.timeout_ms * interval '1 millisecond') FROM unnest($2::bigint[], $3::uuid[], $4::bigint[]) AS v(seq, tok, timeout_ms) WHERE m.queue_name = $1 AND m.seq = v.seq AND m.lease_token = v.tok` (returns `rowCount`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `peek` / `delete`                                           | **Plain SQL**                                            | `peek`: `SELECT * FROM emt_queue_messages WHERE queue_name = $1 AND ($2::bigint IS NULL OR seq > $2) ORDER BY seq ASC LIMIT $3` (default `$3 = 100`). `delete`: `DELETE FROM emt_queue_messages WHERE queue_name = $1 AND seq = ANY($2::bigint[])` (returns `rowCount`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `move` / `deadLetterMove`                                   | **Plain SQL** (single CTE)                               | `move`: selects non-leased target rows (`WHERE queue_name = $1 AND (visible_at IS NULL OR visible_at <= $now OR lease_token IS NULL) ... FOR UPDATE SKIP LOCKED`, bounded by `positions` or `LIMIT` default `100`), deletes them, and inserts into `$2` with `($now, $now, 0, NULL)` (rejecting `type: 'stream'` targets with `EmmettError`). `deadLetterMove`: fences source rows by `AND lease_token = v.tok` (matching `ack`/`nack`), deletes matched rows, and inserts into DLQ merging `deadLetter: DeadLetterMetadata` (with 0 DLQ rows written when lease expired).                                                                                                                                                                                                                                                                            |
| `readStreamBatch`                                           | **Plain SQL**                                            | `SELECT * FROM emt_queue_messages WHERE queue_name = $1 AND transaction_id < pg_snapshot_xmin(pg_current_snapshot()) AND (transaction_id, seq) > ($2::xid8, $3::bigint) ORDER BY transaction_id ASC, seq ASC LIMIT $4`. Populates `message.metadata.timestamp` from `created_at` (so `MessageConsumer` emits `emmett.processor.lag.duration`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `readLastMessageCheckpoint`                                 | **Plain SQL**                                            | `SELECT transaction_id, seq FROM emt_queue_messages WHERE queue_name = $1 AND transaction_id < pg_snapshot_xmin(pg_current_snapshot()) ORDER BY transaction_id DESC, seq DESC LIMIT 1` (formatted via `PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint`, or `null` when empty).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `countMessagesBetween`                                      | **Plain SQL**                                            | `SELECT COUNT(*)::int AS count FROM emt_queue_messages WHERE queue_name = $1 AND transaction_id < pg_snapshot_xmin(pg_current_snapshot()) AND (transaction_id, seq) > ($2::xid8, $3::bigint) AND (transaction_id, seq) <= ($4::xid8, $5::bigint)` (returns `number`, keeping Index Only Scan on `(queue_name, transaction_id, seq)`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `getStats`                                                  | **Plain SQL**                                            | `SELECT COUNT(*) FILTER (WHERE visible_at IS NOT NULL AND visible_at <= $now) AS pending_count, COUNT(*) FILTER (WHERE visible_at > $now AND lease_token IS NOT NULL) AS in_flight_count, COALESCE(EXTRACT(EPOCH FROM ($now - MIN(visible_at) FILTER (WHERE visible_at IS NOT NULL AND visible_at <= $now))), 0) AS lag_duration_seconds FROM emt_queue_messages WHERE queue_name = $1`.                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `renewProcessorLock`                                        | **Plain SQL**                                            | `UPDATE emt_processors SET last_updated = COALESCE($now::timestamptz, clock_timestamp()) WHERE processor_id = $1 AND partition = $2 AND version = $3 AND processor_instance_id = $4 AND status = 'running'` (returns `rowCount > 0`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `postgreSQLCheckpointer.reset`                              | **Existing SQL** (`read` + `store_processor_checkpoint_v2`) | Reads the current checkpoint when `expectedCheckpoint` is omitted, then delegates directly to `store_processor_checkpoint_v2` with `processorInstanceId = 'emt:unknown'` and `lastProcessedCheckpoint = expectedCheckpoint` (mapping omitted/`'BEGINNING'` to `'0000000000000000000'`). Preserves `processor_instance_id` and `status` on existing rows and enforces optimistic concurrency (`{ success: false, reason: 'MISMATCH' }` on conflict).                                                                                                                                                                                                                                                                                                                                                                                                      |

#### Exact PostgreSQL `claim` SQL templates

`$now` is `clock_timestamp()` by default, or bound `new Date(clock.now())` when a custom `clock` is injected in tests. Queue advisory lock keys put optional `databaseSchemaName` at the end only when explicitly configured (`databaseSchemaName ? `${queueName}:${databaseSchemaName}` : queueName`, never assuming `'public'` or using `current_schema()`). For `claimMode: 'exclusive'`, run `SELECT pg_try_advisory_xact_lock(hashtext($queue_lock_key)) AS acquired` inside the transaction first and return `[]` immediately if `false`; for `claimMode: 'none'`, omit `FOR UPDATE OF m SKIP LOCKED` and advisory locks.

```sql
-- Standard competing claim (claimMode: 'competing')
WITH claimable AS MATERIALIZED (
    SELECT seq
    FROM emt_queue_messages m
    WHERE m.queue_name = $1
      AND m.visible_at IS NOT NULL
      AND m.visible_at <= $now
    ORDER BY m.visible_at ASC, m.seq ASC
    LIMIT $2
    FOR UPDATE OF m SKIP LOCKED
),
claimed AS (
    UPDATE emt_queue_messages m
    SET visible_at = $now + ($3 * interval '1 millisecond'),
        receive_count = COALESCE(m.receive_count, 0) + 1,
        lease_token = $4::uuid
    FROM claimable c
    WHERE m.queue_name = $1
      AND m.seq = c.seq
      AND m.visible_at IS NOT NULL
      AND m.visible_at <= $now
    RETURNING m.*
)
SELECT * FROM claimed ORDER BY seq ASC;

-- Per-stream FIFO claim (ordered_heads sorts ready heads BEFORE locking; checks m.visible_at for EPQ recheck)
WITH heads AS (
    SELECT DISTINCT ON (stream_id) seq, stream_id, visible_at
    FROM emt_queue_messages
    WHERE queue_name = $1
      AND visible_at IS NOT NULL
    ORDER BY stream_id ASC, seq ASC
),
ordered_heads AS MATERIALIZED (
    SELECT seq, stream_id
    FROM heads
    WHERE visible_at <= $now
    ORDER BY visible_at ASC, seq ASC
),
claimable AS MATERIALIZED (
    SELECT m.seq
    FROM ordered_heads h
    JOIN emt_queue_messages m ON m.queue_name = $1 AND m.seq = h.seq
    WHERE m.visible_at IS NOT NULL
      AND m.visible_at <= $now
      AND pg_try_advisory_xact_lock(hashtext($queue_lock_key), hashtext(h.stream_id))
    LIMIT $2
    FOR UPDATE OF m SKIP LOCKED
),
claimed AS (
    UPDATE emt_queue_messages m
    SET visible_at = $now + ($3 * interval '1 millisecond'),
        receive_count = COALESCE(m.receive_count, 0) + 1,
        lease_token = $4::uuid
    FROM claimable c
    WHERE m.queue_name = $1
      AND m.seq = c.seq
      AND m.visible_at IS NOT NULL
      AND m.visible_at <= $now
    RETURNING m.*
)
SELECT * FROM claimed ORDER BY seq ASC;
```

- **PostgreSQL `#474` lock keys & fencing:** Append `:${databaseSchemaName}` at the end of `toProcessorLockKey` (`${partition}:${processorId}:${version}` or `${partition}:${processorId}:${version}:${databaseSchemaName}`) and `toProjectionLockKey` (`${partition}:${projectionName}:${version}` or `${partition}:${projectionName}:${version}:${databaseSchemaName}`) only when `databaseSchemaName` is explicitly provided (`!== undefined`, never checking `!== 'public'`). Forward `processorInstanceId` to `store_processor_checkpoint` whenever `postgreSQLProcessorLock` is active; pass `unknownTag` when a custom external `lock.lock` override is provided.

### 3. SQLite, Cloudflare D1 & Durable Objects (`emmett-sqlite`)

#### Why SQLite, D1, and Durable Objects stay fast and safe

- **`INTEGER PRIMARY KEY AUTOINCREMENT`:** Prevents SQLite from reusing deleted `seq` numbers after draining a queue to zero rows.
- **Integer Unix millisecond timestamps:** Avoids 1-second timestamp ties from `datetime('now')`, always tie-broken by `seq`.
- **Single JSON parameter batching (`FROM json_each(?)`):** Packs batched rows for `enqueue`, `ack`, `nack`, `renewLease`, `delete`, `move`, and `appendToStream` (`emt_messages`) into one bound JSON parameter, staying well under Cloudflare D1 and Durable Objects' 100-bound-parameter ceiling with zero SQL injection risk.
- **Single-statement claims:** Uses one atomic `UPDATE ... WHERE seq IN (...) RETURNING *` (`ROW_NUMBER()` for FIFO) with zero `SKIP LOCKED`, zero writable CTEs, and zero `SAVEPOINT`s.
- **`sqlite3` WAL idle probe (`wasEmpty`):** On consecutive empty polls, runs a read-only `SELECT 1 ... LIMIT 1` before opening `BEGIN IMMEDIATE` so idle pollers never contend with writers.
- **Cloudflare D1 session + `execute.batchCommand` atomicity:** Because D1 has `supportsTransactions = false`, multi-statement Emmett writes run inside one atomic `execute.batchCommand([...])` call via D1's session + batch combination.
- **Cloudflare Durable Objects alarms:** Optional `onScheduleAlarm?: (at: Date) => Promise<void>` fires on `enqueue`, `nack`, and end of `start()` with `stopWhen: { noMessagesLeft: true }` whenever pending work has an earliest `visible_at`, letting actors wake via `ctx.storage.setAlarm()` without idle polling.

#### Exact SQLite DDL and `emt_processors` migration

```sql
CREATE TABLE IF NOT EXISTS emt_queue_messages (
    seq                    INTEGER PRIMARY KEY AUTOINCREMENT,
    queue_name             TEXT    NOT NULL,
    stream_id              TEXT    NOT NULL,
    message_id             TEXT    NOT NULL,
    message_kind           TEXT    NOT NULL DEFAULT 'E',
    message_type           TEXT    NOT NULL,
    message_schema_version INTEGER NOT NULL DEFAULT 1,
    message_data           TEXT    NOT NULL,
    message_metadata       TEXT    NOT NULL DEFAULT '{}',
    created_at             INTEGER NOT NULL,
    visible_at             INTEGER NULL,
    receive_count          INTEGER NULL,
    lease_token            TEXT    NULL
);

CREATE INDEX IF NOT EXISTS idx_emt_queue_messages_ready
    ON emt_queue_messages (queue_name, visible_at, seq)
    WHERE visible_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_emt_queue_messages_fifo
    ON emt_queue_messages (queue_name, stream_id, seq)
    WHERE visible_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_emt_queue_messages_stream
    ON emt_queue_messages (queue_name, seq);
```

- **Idempotent `emt_processors` migration (`emt:sqlite:eventstore:1.0.0:processor-lock-timestamps`, `created_at INTEGER`, `last_updated INTEGER`):** Because SQLite has no `ADD COLUMN IF NOT EXISTS` and migration tests run both fresh schemas and pre-migration `schemaSQL` upgrades, add the two Unix ms columns via SQLite's standard idempotent table-rebuild migration (in both default and custom `databaseSchemaName` branches): `CREATE TABLE IF NOT EXISTS emt_processors (<6 legacy columns>)`, create `emt_processors_new` with all 8 columns, copy the 6 legacy columns from `emt_processors` into `emt_processors_new`, drop `emt_processors`, and rename `emt_processors_new` to `emt_processors`. Include idempotent `emt_processors` creation in `emt:sqlite:queues` (`1.1.0`) when `type: 'stream'` is enabled so standalone `type: 'stream'` queues work without `emt_messages`.

#### Opt-in `sqliteProcessorLock` & checkpoint SQL

- `SQLiteReactorOptions`, `SQLiteProjectorOptions`, and `SQLiteWorkflowProcessorOptions` accept `lock?: boolean | { lock?: ProcessorLock<SQLiteProcessorHandlerContext<Driver>>; acquisitionPolicy?: LockAcquisitionPolicy; renewRetry?: AsyncRetryOptions; timeoutSeconds?: number }`. Omitted or `false` runs 0 lock queries and passes `unknownTag` to `storeProcessorCheckpoint`. `true` or an object without `lock.lock` builds `sqliteProcessorLock` internally sharing `processorId`, `processorInstanceId`, `version`, and `partition` (with `toSQLiteProcessorLockKey` appending `:${databaseSchemaName}` at the end only when explicitly configured), and passes `processorInstanceId` to `storeProcessorCheckpoint`. The processors of a `type: 'stream'` `sqliteQueueConsumer` take the same `lock` option.
- `sqliteProcessorLock` single-statement atomic SQL:
  - `tryAcquire`: `INSERT INTO emt_processors (processor_id, partition, version, processor_instance_id, status, last_processed_checkpoint, created_at, last_updated) VALUES (?, ?, ?, ?, 'running', '0000000000000000000', ?, ?) ON CONFLICT (processor_id, partition, version) DO UPDATE SET processor_instance_id = excluded.processor_instance_id, status = 'running', last_updated = excluded.last_updated WHERE emt_processors.processor_instance_id = excluded.processor_instance_id OR emt_processors.processor_instance_id = 'emt:unknown' OR emt_processors.status = 'stopped' OR emt_processors.last_updated IS NULL OR emt_processors.last_updated < ? RETURNING last_processed_checkpoint` (threshold = `nowMs - timeoutSeconds * 1000`).
  - `renew`: `UPDATE emt_processors SET last_updated = ? WHERE processor_id = ? AND partition = ? AND version = ? AND processor_instance_id = ? AND status = 'running'` (returns `rowCount > 0`).
  - `release`: `UPDATE emt_processors SET status = 'stopped', processor_instance_id = 'emt:unknown', last_updated = ? WHERE processor_id = ? AND partition = ? AND version = ? AND processor_instance_id = ?` (uses `rowCount > 0` internally to record `emmett.processor.lock.release.result = 'released' | 'taken_over'`, returns `Promise<void>`).
- `readProcessorCheckpoint` filters by `AND version = ?` (default `1`), and `sqliteCheckpointer.read` normalizes `'0000000000000000000'` to `null`.
- `storeProcessorCheckpoint` filters by `AND version = ?`, sets `created_at = nowMs, last_updated = nowMs` on `INSERT` and `last_updated = nowMs` on `UPDATE`, compares 19-digit string checkpoints directly without `BigInt(...)`, updates the `'0000000000000000000'` lock placeholder row on `UniqueConstraintError` when `checkPosition === null`, and returns `{ success: false, reason: 'TAKEN_OVER' }` on owner mismatch whenever `processorInstanceId !== 'emt:unknown'`.
- `sqliteCheckpointer.reset` delegates to `read` + `storeProcessorCheckpoint` with `processorInstanceId = 'emt:unknown'` and `expectedCheckpoint` OCC (mapping omitted/`'BEGINNING'` to `'0000000000000000000'`), preserving `processor_instance_id` and `status` on existing rows so live processors receive `'MISMATCH'`.

#### SQLite queue SQL templates & Cloudflare D1 `execute.batchCommand` layouts

```sql
-- Batched enqueue (serialize data & metadata via Emmett's JSONSerializer so BigInt values like streamPosition: 4n round-trip cleanly; 1 JSON array param -> <= 100 params even for 150+ messages)
INSERT INTO emt_queue_messages (
    queue_name, stream_id, message_id, message_kind, message_type,
    message_schema_version, message_data, message_metadata,
    created_at, visible_at, receive_count, lease_token
)
SELECT
    ?, json_extract(j.value, '$.streamId'), json_extract(j.value, '$.messageId'),
    json_extract(j.value, '$.messageKind'), json_extract(j.value, '$.messageType'),
    CAST(json_extract(j.value, '$.schemaVersion') AS INTEGER), json_extract(j.value, '$.data'),
    json_extract(j.value, '$.metadata'), ?, json_extract(j.value, '$.visibleAt'),
    json_extract(j.value, '$.receiveCount'), NULL
FROM json_each(?) AS j
RETURNING seq;

-- Standard claim
UPDATE emt_queue_messages
SET visible_at = ?, receive_count = COALESCE(receive_count, 0) + 1, lease_token = ?
WHERE seq IN (
    SELECT seq FROM emt_queue_messages
    WHERE queue_name = ? AND visible_at IS NOT NULL AND visible_at <= ?
    ORDER BY visible_at ASC, seq ASC
    LIMIT ?
)
RETURNING *;

-- FIFO claim (ROW_NUMBER head-of-line evaluated before visible_at <= now)
UPDATE emt_queue_messages
SET visible_at = ?, receive_count = COALESCE(receive_count, 0) + 1, lease_token = ?
WHERE seq IN (
    SELECT seq FROM (
        SELECT seq, visible_at,
               ROW_NUMBER() OVER (PARTITION BY stream_id ORDER BY seq ASC) AS rn
        FROM emt_queue_messages
        WHERE queue_name = ? AND visible_at IS NOT NULL
    )
    WHERE rn = 1 AND visible_at <= ?
    ORDER BY visible_at ASC, seq ASC
    LIMIT ?
)
RETURNING *;

-- ack (CAST seq to INTEGER so SQLite INTEGER PRIMARY KEY comparison always matches)
DELETE FROM emt_queue_messages
WHERE queue_name = ?
  AND EXISTS (
    SELECT 1 FROM json_each(?) AS j
    WHERE emt_queue_messages.seq = CAST(json_extract(j.value, '$.seq') AS INTEGER)
      AND emt_queue_messages.lease_token = json_extract(j.value, '$.leaseToken')
  );

-- nack (per-row delay via UPDATE ... FROM json_each(?))
UPDATE emt_queue_messages
SET visible_at = ? + CAST(json_extract(j.value, '$.delayInMs') AS INTEGER),
    lease_token = NULL
FROM json_each(?) AS j
WHERE emt_queue_messages.queue_name = ?
  AND emt_queue_messages.seq = CAST(json_extract(j.value, '$.seq') AS INTEGER)
  AND emt_queue_messages.lease_token = json_extract(j.value, '$.leaseToken');

-- renewLease (per-row leaseTimeoutInMs via UPDATE ... FROM json_each(?))
UPDATE emt_queue_messages
SET visible_at = ? + CAST(json_extract(j.value, '$.leaseTimeoutInMs') AS INTEGER)
FROM json_each(?) AS j
WHERE emt_queue_messages.queue_name = ?
  AND emt_queue_messages.seq = CAST(json_extract(j.value, '$.seq') AS INTEGER)
  AND emt_queue_messages.lease_token = json_extract(j.value, '$.leaseToken');

-- readStreamBatch (populates message.metadata.timestamp from created_at), readLastMessageCheckpoint & countMessagesBetween (returns number)
SELECT * FROM emt_queue_messages WHERE queue_name = ? AND seq > ? ORDER BY seq ASC LIMIT ?;
SELECT seq FROM emt_queue_messages WHERE queue_name = ? ORDER BY seq DESC LIMIT 1;
SELECT COUNT(*) AS count FROM emt_queue_messages WHERE queue_name = ? AND seq > ? AND seq <= ?;

-- getStats (lagDurationInSeconds = pending_count > 0 ? (nowMs - oldest_visible_at) / 1000 : 0)
SELECT
    SUM(CASE WHEN visible_at IS NOT NULL AND visible_at <= ? THEN 1 ELSE 0 END) AS pending_count,
    SUM(CASE WHEN visible_at > ? AND lease_token IS NOT NULL THEN 1 ELSE 0 END) AS in_flight_count,
    MIN(CASE WHEN visible_at IS NOT NULL AND visible_at <= ? THEN visible_at END) AS oldest_visible_at
FROM emt_queue_messages
WHERE queue_name = ?;

-- sqlite3 WAL idle probe (wasEmpty)
SELECT 1 FROM emt_queue_messages
WHERE queue_name = ? AND visible_at IS NOT NULL AND visible_at <= ?
LIMIT 1;
```

- SQLite `appendToStream` `buildMessageInsertQuery` also uses `INSERT INTO emt_messages (...) SELECT ... FROM json_each(?) RETURNING CAST(global_position AS VARCHAR) AS global_position`, reading pre-computed absolute `message.metadata.streamPosition` without double-adding `expectedStreamVersion`.
- **Exact Cloudflare D1 `execute.batchCommand` atomic layouts (`supportsTransactions = false`):**
  1. **`appendToStream` + `forwardToQueue`:** `[streamSQL, insertEventsJsonEachSQL, ...hookPrepareBatchStatements]` via `execute.batchCommand(..., { assertChanges: true })`, tracking each hook's statement slice `(offset, count)` so hooks whose `filter` excludes all events return `[]` without tripping `assertChanges` or mis-indexing `results.slice(2)` for subsequent hooks' `RETURNING seq` rows. Hooks contributing batch statements skip re-running `onBeforeCommit`.
  2. **`queue.move` / DLQ move / `maxReceiveCount` move:** `[INSERT INTO emt_queue_messages (...) SELECT ... FROM emt_queue_messages WHERE seq IN (<target subquery>) RETURNING seq, DELETE FROM emt_queue_messages WHERE seq IN (<target subquery>)]` where `<target subquery>` excludes actively leased rows (`visible_at IS NULL OR visible_at <= ? OR lease_token IS NULL`) on `move`, filters by `AND lease_token = ?` on `deadLetterMove`, and uses `SELECT seq FROM emt_queue_messages WHERE queue_name = ? ... ORDER BY seq ASC LIMIT ?` for `{ limit }` or `SELECT CAST(value AS INTEGER) FROM json_each(?)` for `{ positions }`.
  3. **Offset DLQ enqueue + `emt_processors` checkpoint advance:** Kept strictly inside `emmett-sqlite` (zero Dumbo `SQL` types leaked into core `emmett`) via a store-level atomic helper invoked when `deadLetter.queue` shares the same SQLite pool/database as `emt_processors` (a processor whose `deadLetter.queue` uses another connection fails to start with an `EmmettError`, so the dead letter and the checkpoint are always one transaction). Executes `[dlqInsertSQL, storeCheckpointSQL]` via `execute.batchCommand(..., { assertChanges: true })` (catching `BatchCommandNoChangesError` so `MISMATCH`/`TAKEN_OVER` rolls back the DLQ insert cleanly with 0 orphan rows). When `checkPosition === null` hits `UniqueConstraintError` on a `'0000000000000000000'` lock placeholder row, D1 rolls back the entire batch, so the placeholder-row `UPDATE` fallback also executes `[dlqInsertSQL, updatePlaceholderSQL]` via `execute.batchCommand(..., { assertChanges: true })`.
  - Interactive multi-statement rollback of prior user-handler SQL statements applies to PostgreSQL, `sqlite3`, and Cloudflare `durableObject`; on D1, `'MISMATCH'` and `'TAKEN_OVER'` still refuse checkpoint updates and stop cleanly.

### 4. Telemetry & Observability

Register all new span, metric, and attribute constants in `EmmettSpans`, `EmmettMetrics`, and `EmmettAttributes` following Emmett's telemetry naming rules (`emmett.` prefix, lowercase `snake_case`, object-before-property, every operation metric starting with its span's operation name, no name-as-namespace collisions, units in the unit field, Almanac's `MessagingAttributes` strictly on messaging-kind spans and repeated in `emmett.` attributes, zero logs on span start, normal completion, or operation outcomes):

- **Consumer trace hierarchy:** `emmett.consumer.poll` / `emmett.queue.claim` → `emmett.consumer.deliver` → `emmett.processor.handle {processor id}` (batch) → `emmett.processor.message.handle {message type}` (message) → `emmett.queue.ack` / `emmett.queue.nack` / `emmett.processor.dead_letter.enqueue`.
- **Spans (`EmmettSpans`) & conventional `MessagingAttributes`:**
  - `emmett.queue.enqueue` (`INTERNAL`, zero `messaging.*`).
  - `emmett.queue.message.enqueue {message type}` (`requiresTarget: true`, `kind: 'producer'`, optional via `spanPerAppendedMessage`): emits `messaging.system.name = 'emmett'`, `messaging.operation.name = 'enqueue'`, `messaging.operation.type = 'create'`, `messaging.destination.name = destinationName` (`queueName`, or `${schema}.${queueName}` when a PostgreSQL schema is configured), `messaging.message.id`, and `messaging.message.conversation_id` (when `correlationId` is present), repeated in `emmett.queue.name`, `emmett.message.id`, `emmett.message.type`, and `emmett.message.correlation_id`. `forwardToQueue` preserves each event's original creation trace context unchanged.
  - `emmett.queue.claim` (`kind: 'client'`): emits `messaging.system.name = 'emmett'`, `messaging.operation.name = 'claim'`, `messaging.operation.type = 'receive'`, `messaging.destination.name`, `messaging.batch.message_count`, and `messaging.client.id` (when invoked by a consumer), alongside `emmett.queue.{name,type,ordering,claim.mode,claim.message.count}`.
  - `emmett.queue.ack` (`kind: 'client'`) and `emmett.queue.nack` (`kind: 'client'`): emit `messaging.system.name = 'emmett'`, `messaging.operation.name = 'ack' | 'nack'`, `messaging.operation.type = 'settle'`, `messaging.destination.name`, `messaging.batch.message_count = rowCount`, and `messaging.client.id` (when invoked by a consumer), alongside `emmett.queue.name` and `emmett.queue.{ack,nack}.message.count = rowCount` (and counters add `rowCount` so expired leases are never double-counted; `emmett.queue.lease.renew` likewise sets `emmett.queue.lease.renew.message.count = rowCount`).
  - `INTERNAL` spans carrying zero `messaging.*` attributes: `emmett.queue.lease.renew`, `emmett.queue.peek`, `emmett.queue.delete`, `emmett.queue.move`, `emmett.queue.dead_letter.move`, `emmett.processor.lock.renew`, `emmett.processor.dead_letter.enqueue`, `emmett.processor.checkpoint.reset`, `emmett.processor.stop` (next to the existing `emmett.processor.close`), `emmett.consumer.hooks.on_stop` (next to the existing `emmett.consumer.hooks.on_close`).
  - Existing `CONSUMER` spans (`emmett.processor.handle`, `emmett.processor.message.handle`): `QueueConsumer` passes `messageSource: { name: destinationName, partition }` (`partition = 'emt:queue:' + queueName` on `type: 'stream'`) so `processorCollector` emits all `messaging.*` consumer attributes and links back to each message's creation trace context (`links` by default, or `propagate` when configured).
- **Metrics (`EmmettMetrics`):**
  - Duration histograms (`s`): `emmett.queue.{enqueue,claim,ack,nack,lease.renew,move}.duration`.
  - Message counters (`{message}`): `emmett.queue.{enqueue,claim,ack,nack,move,dead_letter.move}.messages`, `emmett.processor.dead_letter.enqueue.messages`.
  - Batch-size histograms (`{message}`): `emmett.queue.{enqueue,claim}.message.count`.
  - Observable gauges: `type: 'queue'` `QueueConsumer` registers `emmett.queue.pending.count` (`{message}`), `emmett.queue.in_flight.count` (`{message}`), and `emmett.queue.lag.duration` (`s`) on `start()` and removes them on `stop()`/`close()`, sharing one `queue.getStats(queueName)` query per collection cycle (zero queries on hot `enqueue`/`claim`/`ack`/`nack`), labelled `emmett.queue.name`. `type: 'stream'` `QueueConsumer` skips those 3 gauges (0 `getStats` calls) and lets `MessageConsumer` emit `emmett.processor.lag.count` (`{message}`) and `emmett.processor.lag.duration` (`s`) per processor via `countMessagesBetween` and `message.metadata.timestamp`.
- **Attributes (`EmmettAttributes`):** `emmett.queue.{name,type,ordering,claim.mode,enqueue.message.count,claim.message.count,ack.message.count,nack.message.count,move.message.count,lease.renew.message.count,lease.renew.result}` (`'renewed' | 'partial' | 'expired'`), `emmett.processor.lock.renew.result` (`'renewed' | 'taken_over' | 'not_held'`), the existing `emmett.consumer.start.result` with the new value `'cancelled'`, the existing `emmett.processor.start.result` with the new value `'cancelled'` (a start that gives up on a held lock throws, and its span records the error), `emmett.processor.dead_letter.{reason,queue}`.
- **Logs:** Emit `error` logs on `*.exception` failures (`emmett.processor.lock.renew.exception`, `emmett.processor.lock.release.exception`, `emmett.consumer.hooks.on_stop.exception` and the `.exception` of any other failed stop or close step, `emmett.processor.dead_letter.enqueue.exception`, `emmett.queue.claim.exception`, `emmett.queue.ack.exception`, `emmett.queue.nack.exception`, `emmett.queue.dead_letter.move.exception`, `emmett.queue.lease.renew.exception`) and `warn` on `emmett.processor.lock.renew.retry` during transient lock renewal retries, on `emmett.queue.ack.retry`, `emmett.queue.nack.retry`, `emmett.queue.dead_letter.move.retry` and `emmett.queue.lease.renew.retry` during transient settle and lease renewal retries, on `emmett.consumer.read.retry` during claim retries, and on `emmett.processor.lock.acquire.retry` for each lock acquisition retry, after a held lock or after a transient error. Processor lock renewal logs are emitted exclusively by the core processor (PG/SQLite lock implementations only record span attributes, matching `tryAcquire`/`release`). Never log span start, normal completion, or `'taken_over'`.

## Testing Decisions

- **What makes a good test:** Tests verify observable behavior through public APIs (`enqueue`, `appendToStream`, `start`, `stop`, `close`, `claim`, `ack`, `nack`, `renewLease`, `peek`, `delete`, `move`, `resetCheckpoint`, `Checkpointer.reset`, `ProcessorLock.renew`, `ObservabilitySpec`) with concrete values rather than private helpers, wrapper SQL executors, or internal SQL strings (except targeted PostgreSQL `EXPLAIN` plan checks confirming index usage, matching Emmett's existing poll-index tests, and `EventStoreBehaviour` for controlled failure simulation). Type-level assertions using Vitest's `expectTypeOf` / `// @ts-expect-error` inside `*.unit.spec.ts` verify `PARTIAL` on `QueueBatchMessageHandlerResult` vs. offset `BatchMessageHandlerResult` and `QueueConsumer<'stream'>`, mutually exclusive `MoveQueueMessagesOptions` / `EnqueueQueueMessagesOptions` / `ForwardToQueueOptions`, required `Checkpointer.reset`, and absence of `context.lease` on `QueueConsumer` handlers.
- **Testing seams:**
  1. **`emmett` unit seam:** `getInMemoryMessageQueue`, `inMemoryQueueConsumer`, `reactor` / `projector` / `workflowProcessor`, `EventStore` hooks (`forwardToQueue`), and Almanac `ObservabilitySpec.for({ naming: EmmettTelemetryNaming })`.
  2. **`emmett-postgresql` integration seam (Testcontainers):** `getPostgreSQLMessageQueue`, `postgreSQLQueueConsumer`, `getPostgreSQLEventStore` (`forwardToQueue`), and `postgreSQLEventStoreConsumer` against real PostgreSQL — including concurrent `start()` (`stopWhen: { noMessagesLeft: true }`), `EXPLAIN` index checks, DML-only database role checks (`autoMigration: 'None'`), declarative and imperative partition provisioning, Dumbo migration snapshots, and `#474` multi-replica lock takeover/fencing tests.
  3. **`emmett-sqlite` integration seam (all 3 drivers):** `getSQLiteMessageQueue`, `sqliteQueueConsumer`, `getSQLiteEventStore` (`forwardToQueue`), and `sqliteEventStoreConsumer` across the existing `sqlite3` (WAL), `d1` (Miniflare), and `durableObject` test suites — verifying D1 single-`DB.batch` rollback atomicity and 30-event `json_each` batching against Miniflare's real 100-parameter limit, `AUTOINCREMENT` ID non-reuse, `wasEmpty` idle probes against concurrent `BEGIN IMMEDIATE` locks, DO `onScheduleAlarm`, opt-in `sqliteProcessorLock`, and zero lock writes when `lock` is omitted.
  4. **Checkpointer reset coverage (`emmett-mongodb` & `emmett-esdb`):** Targeted `Checkpointer.reset` integration tests in the existing MongoDB and EventStoreDB checkpointer suites.
  5. **Deterministic clock seam:** Reuse Emmett's `clock?: Clock` (`{ now(): number }`) across InMemory, SQLite, and PostgreSQL queues (PostgreSQL defaults to `clock_timestamp()` and binds `new Date(clock.now())` when a custom `clock` is injected) so lease timeouts, renewals, grace periods, backoff delays, idle polling, lag gauges, and `#474` heartbeats test deterministically without sleeps.
- **Lifecycle tests (`#485`):** Two seams. First, one shared lifecycle suite in `emmett-tests`, built like `reactorErrors.features.ts` (one scenario file, one small spec per driver), drives consumers only through public APIs: `start()`, `stop()`, `close()`, `whenStarted()`, `store.close()`, hooks and `process.emit('SIGTERM')`. A test handler that waits on an `asyncAwaiter` keeps a batch in progress while another call runs, and lock and retry waits run on `Scheduler.fixed`, so no test sleeps. MongoDB and EventStoreDB containers are added to `emmett-tests` for it. Second, the existing PostgreSQL consumer integration specs hold the scenarios that need a PostgreSQL pool or a second store (12.1, 12.14, 12.15). The existing core tests that expect a processor to close itself on SIGTERM or to start again after `close()` are replaced by suite scenarios. Queue claim, settle and lease renewal failures (4.12, 5.4, 5.7) are driven on the in-memory consumer by a `MessageQueue` written in the test whose methods throw on chosen calls. Lock queries that throw (12.26–12.28) are driven in the shared suite by a `ProcessorLock` written in the test, passed as `lock: { lock }` to the PostgreSQL and SQLite processors, as the existing lock tests use their own `ProcessorLock`.
- **Prior art:** Follow Emmett's existing consumer, processor, lock, poll-index `EXPLAIN`, DML-only role, Dumbo migration, Almanac observability, and `sqlite3` / `d1` / `durableObject` test suites.

## Out of Scope

Explicitly deferred to follow-up specifications:

- **MongoDB (`emmett-mongodb`) and EventStoreDB / KurrentDB (`emmett-esdb`)** queue and outbox implementations. Their consumers get the shared start, stop and close lifecycle and their checkpointers get `Checkpointer.reset`; they have no processor locks.
- **Automated retention partition rotation & `DROP PARTITION` sweeper** (including optional `pg_partman` automation and SQLite retention pruning / `VACUUM INTO`).
- **RabbitMQ-style Exchanges, Bindings, and topic routing tables**, plus SQS / RabbitMQ / Kafka API shims.
- **NATS-style expected-offset optimistic concurrency control** (`emt_queue_heads`, `expectedLastSeq` / `expectedLastStreamSeq` / `expectedLastMessageId`).
- **External broker SDK packages** (such as `@event-driven-io/emmett-sqs`, `@event-driven-io/emmett-rabbitmq`, or Kafka drivers).
- **Optional PostgreSQL `LISTEN/NOTIFY` wakeup channel**.
- **Automated bloat/resiliency maintenance** (circuit breakers, `REINDEX INDEX CONCURRENTLY`, `xmin_horizon` watchdog).
- **Standby processors / leader election** (issue `#482`): an instance that finds the lock held by a live owner keeps trying slower instead of failing its start.
- **Strict whole-queue FIFO (`ordering: 'strict_fifo'`)** and **block-stream-on-dead-letter** FIFO mode.

## Further Notes

- Full decision log and architecture synthesis: [Q&A Log](qa.md) and [Architecture Analysis](architecture-analysis.md).
- Emmett codebase, issue, and PR research: [Emmett Internals](research-emmett-internals/findings.md), [Consumers, Processors & Types](research-consumers-processors-types/findings.md), [RDS Proxy, Locks & Rebuilding](research-emmett-rds-proxy-and-rebuilding/findings.md), and [PR #332 Outbox PoC](research-pr332-outbox-poc/findings.md).
- Primary-source database and production engine audits (13 engines, keeping direct GitHub links): [PostgreSQL Design Rules & Column Tetris](research-pg-design-rules/notes.md), [PostgreSQL Queues & Outbox Overview](research-pg-queues-outbox/findings.md), [PG/SQLite Streams & Kafka-on-DB Overview](research-pg-kafka-and-nats-streams/findings.md), [Audit: PG & SQLite Queues (`pgmq`, `pg-boss`, `Graphile Worker`, `River`)](research-source-code-audit/audit-pg-queues/findings.md), [Audit: Outbox & Dual Queues (`Solid Queue`, `Wolverine`, `Watermill SQL`, `Liteque`)](research-source-code-audit/audit-outbox-and-dual-queues/findings.md), [Audit: Kafka-on-DB & Log Engines (`pg_broker`, `Tansu`, `PGQ`, `Kafgres`, `Sequin`)](research-source-code-audit/audit-kafka-on-db-and-logs/findings.md), and [Production Performance Case Studies](research-performance-case-studies/findings.md).
- Earlier review logs: [Spec r1 Review](reviews/20261212T214532_spec_r1_review.md), [Spec r2 Review](reviews/20261212T224806_spec_r2_review.md), [Spec r3 Review](reviews/20261212T233318_spec_r3_review.md), [Spec r4 Review](reviews/20261213T091100_spec_r4_review.md), and [Spec r11 Review](reviews/20261213T225000_spec_r11_review.md).
