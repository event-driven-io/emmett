# Transactional Outbox and Queues

Revision: 8

## Problem Statement

Emmett's existing PostgreSQL and SQLite event store consumers use a singleton checkpoint processor model backed by `emt_processors`. Only one instance of a processor can hold the lock and advance the checkpoint at a time, and each handler batch executes inside the same database transaction as the checkpoint store.

In serverless deployments such as AWS Lambda or Cloudflare Workers, that model creates four problems:

1. Concurrent invocations cannot drain a deep backlog (for example, 50,000 messages) in parallel because the singleton processor lock serializes execution to one active worker at a time.
2. When a reactor calls an external broker such as AWS SQS, holding a database transaction open across external network I/O pins pooled connections under AWS RDS Proxy or PgBouncer, holds back PostgreSQL's `pg_snapshot_xmin` horizon, blocks SQLite WAL writers, and cannot run on Cloudflare D1 where interactive SQL transactions do not exist.
3. If an invocation crashes or times out before releasing ownership, the default 300-second lock timeout freezes progress until expiration; meanwhile, existing `emt_processors` ownership is not refreshed while idle and `store_processor_checkpoint` does not verify `processor_instance_id`, allowing split-brain overwrites after idle expiry (issue `#474`).
4. Applications that need durable competing-consumer queues, delayed commands, or transactional outbox delivery without Event Sourcing have no dedicated durable queue primitive in Emmett, and processors have no shared opt-in dead-letter mechanism for isolating permanently failing messages.

The goal is to add durable transactional outbox and message queue capabilities across `emmett`, `emmett-postgresql`, and `emmett-sqlite` (`sqlite3`, Cloudflare `d1`, and Cloudflare `durableObject`) that fit Emmett's existing Consumer and Processor model, run safely behind AWS RDS Proxy and PgBouncer transaction pooling, deliver serverless parallel draining in v1, fix processor lock ownership (`#474`), add checkpoint rewinding (`Checkpointer.reset`), introduce general opt-in processor-level dead-lettering backed by queues, provide full OpenTelemetry observability, and establish a storage and metadata foundation ready for retained offset streams and future broker integrations.

## Solution

Emmett adds a durable `MessageQueue` and `QueueConsumer` across `emmett` (in-memory), `emmett-postgresql`, and `emmett-sqlite` (`sqlite3`, Cloudflare `d1`, and Cloudflare `durableObject`). They work both as a transactional outbox alongside an Event Store and standalone without Event Sourcing, using plain parameterized SQL and proven PostgreSQL and SQLite queue patterns rather than heavyweight stored procedures or extra tables.

### Producing messages and fast-path outbox

Applications can produce queue messages in two ways:

- **Transactional outbox with an Event Store:** Attach `forwardToQueue` to Emmett's store hooks so domain events and outbox messages commit or roll back together in one atomic unit (a single database transaction on PostgreSQL, `sqlite3`, and Cloudflare `durableObject`, or a single atomic `execute.batchCommand` batch on Cloudflare `d1`). Optionally enable `publishAfterCommit` (inspired by Wolverine `ServerlessWithOutbox` and `EventSourcing.NetCore` PR #332): rows insert with `visible_at = now + gracePeriodInMs`, publish immediately after commit outside any database transaction, and batch-`DELETE` accepted rows on success. Healthy traffic runs **zero `UPDATE`s** and **zero row locks**; any rows left behind by crashes or broker outages become visible automatically after `gracePeriodInMs` and are recovered by queue consumers.
- **Standalone queues without Event Sourcing:** Enqueue events or commands directly into `MessageQueue`, optionally inside an application database transaction and with `delayInMs` or `deliverAt`, with zero dependency on `emt_messages`.

### Storage design: one table, two modes

Emmett adds **one new table (`emt_queue_messages`)** and **extends one existing table (`emt_processors`)**, with zero separate `emt_dead_letters`, `emt_deliveries`, or `emt_outbox` tables. Competing queues, append-only streams, and dead-letter queues all share `emt_queue_messages`, keeping Event Sourcing + outbox to 2 table writes (1 table standalone) and avoiding the extra lookup indexes and extra `DB.batch` statements a 2-table split forces on SQLite and Cloudflare D1.

Each named queue operates in one of two modes (`type: 'queue' | 'stream'`):

- **Competing queue (`type: 'queue'`, default):** Multiple workers claim disjoint batches in parallel under short time-bounded leases (`visible_at` + `lease_token`), run handlers or external broker calls **outside any database transaction**, and hard-`DELETE` completed rows on ack (Graphile Worker / `pgmq` style, keeping the active table tiny and preventing retained-row bloat). Workers support parallel delivery (`ordering: 'standard'`) or head-of-line per-`stream_id` ordering (`ordering: 'fifo'`), either as serverless bursts (`drain()`) or continuous background workers (`start()`).
- **Append-only stream (`type: 'stream'`):** Rows insert with `visible_at`, `receive_count`, and `lease_token` set to `NULL` and are never updated or deleted on consumption (partial queue indexes `WHERE visible_at IS NOT NULL` stay empty for stream partitions). Independent processors read them in commit order and track their own checkpoints in `emt_processors` under `partition = 'emt:queue:<queue_name>'`, supporting multiple consumers and checkpoint rewinding.

### How performance and reliability are built in

The schema and SQL shapes encode the key lessons from our primary-source audits (`Graphile Worker`, `pgmq`, `pg-boss`, `River`, `Wolverine`, `Solid Queue`, `Watermill SQL`, `Liteque`, `pg_broker`, `Tansu`, `PGQ`, and production postmortems from `incident.io`, `GitLab`, and `PgQue`):

- **PostgreSQL physical layout & query plans:** `emt_queue_messages` is partitioned `BY LIST (queue_name)` with `PRIMARY KEY (queue_name, seq)` (so dedicated partitions can later sub-partition `BY RANGE (seq)` without schema changes). Columns follow Column Tetris (`8B -> 4B -> 2B -> 1B -> varlena`) with `BIGINT GENERATED ALWAYS AS IDENTITY`, `TIMESTAMPTZ`, `TEXT` (no `varchar`/`char`), `fillfactor = 80` on mutable queue partitions (`100` on immutable stream partitions), `COMPRESSION lz4` on JSONB columns (`pg_broker` cut p99 by ~54%), zero foreign keys, and zero per-row triggers (`Graphile Worker`). `CREATE INDEX` statements are guarded by `to_regclass(...) IS NULL` (`pgmq`) so startup never takes unnecessary `SHARE` locks. FIFO ordering indexes a real `stream_id` B-tree column with `INCLUDE (visible_at)` (never JSONB GIN, `pg-boss` `job_i10`). Every claim uses `WITH claimable AS MATERIALIZED (... FOR UPDATE OF m SKIP LOCKED)` plus an outer `ORDER BY seq ASC` (preventing planner CTE inlining deadlocks and mis-ordering, Wolverine GH-5073/4334), evaluates `DISTINCT ON (stream_id)` *before* filtering `visible_at <= $now` so an in-flight or retrying head blocks newer rows of that stream, and uses `clock_timestamp()` instead of transaction-frozen `now()` (Wolverine GH-5056, Emmett `#339`). Stream offset reads use Emmett's direct scalar predicate `(transaction_id, seq) > ($1, $2)` with `transaction_id < pg_snapshot_xmin(pg_current_snapshot())`, verified by `EXPLAIN` index tests.
- **Transaction-pooler safety (AWS RDS Proxy / PgBouncer):** Every hot-path operation (`enqueue`, `claim`, `ack`, `nack`, `renewLease`, `peek`, `delete`, `move`, `readStreamBatch`, `getStats`, `renewProcessorLock`, `resetProcessorCheckpoint`) runs as plain parameterized single-CTE SQL (same 1-RTT latency as PL/pgSQL, clean `pg_stat_statements`, SQLite parity). PL/pgSQL is reserved strictly for dynamic partition DDL (`emt_add_queue_partition`) and updating two existing `emt_processors` functions (`emt_release_processor_lock`, `store_processor_checkpoint`). Hot paths use zero `SAVEPOINT`s (avoiding `incident.io` `LWLock:MultiXact` and GitLab 64-subxid `SubtransSLRU` overflow), zero session-level `pg_advisory_lock*` / `pg_advisory_unlock`, zero `LISTEN`, zero `SET`, zero named `PREPARE`, and zero temp tables. Every batch operation uses `unnest(...)` on PostgreSQL and runs one claimer loop per consumer rather than per-message round-trips.
- **SQLite, Cloudflare D1 & Durable Objects:** `emt_queue_messages` uses `seq INTEGER PRIMARY KEY AUTOINCREMENT` (`riversqlite` — preventing deleted ID reuse after empty drains) and integer Unix millisecond timestamps (avoiding 1-second `datetime('now')` ties, tie-broken by `seq`). Multi-row writes (`enqueue`, `ack`, `nack`, `renewLease`, `delete`, and `appendToStream` `emt_messages` inserts) pack rows into one JSON array unpacked via `FROM json_each(?)`, staying under D1 and Durable Objects' 100-bound-parameter ceiling with zero SQL injection risk. Claims run as a single atomic `UPDATE ... WHERE seq IN (...) RETURNING *` (`ROW_NUMBER()` for FIFO). Multi-statement Emmett writes on Cloudflare D1 run atomically via D1 session + `execute.batchCommand`. On `sqlite3` WAL, consecutive empty polls run a read-only `wasEmpty` `SELECT` probe (`Liteque`) before opening `BEGIN IMMEDIATE`, eliminating idle writer contention. On Cloudflare Durable Objects, `onScheduleAlarm` schedules `ctx.storage.setAlarm()` on `enqueue`, `nack`, and end of `drain()` for zero idle polling.

### Consuming, opt-in dead-lettering, rewind, and reliable locks

- **Pure handlers on existing Emmett processors:** `QueueConsumer` plugs directly into `reactor`, `projector`, and `workflowProcessor`. Handlers receive typed channel metadata (`metadata.channel`) and return normal processor results (plus `PARTIAL` on `type: 'queue'` `eachBatch`) or throw, without managing leases directly. `QueueConsumer` owns claiming, lease settlement, optional capped automatic lease renewal (`autoRenewLease` + `maxLeaseDurationInMs`), and graceful `AbortSignal` shutdown.
- **Opt-in processor-owned dead-lettering:** Dead-lettering is off by default across both Event Store and queue consumers so messages are never silently moved. When enabled, messages matching `DeadLetterPolicy` (or exceeding `maxReceiveCount` on `type: 'queue'`) move into a regular queue in `emt_queue_messages` (for example `dlq:orders-outbox` or `dlq:my-processor`) with structured `DeadLetterMetadata`, so operators inspect, delete, or move them back with the same `MessageQueue` API. On offset consumers, mid-batch dead-lettering rolls back the failed batch transaction, commits any clean prefix, and enqueues the poison message atomically with checkpoint advancement using zero `SAVEPOINT`s.
- **Checkpoint rewind and `#474` processor locks:** Required `Checkpointer.reset` across all five stores rewinds checkpoints to `'BEGINNING'` or a specific position while preserving `processor_instance_id` on existing rows so any live running processor gets `'MISMATCH'`, rolls back, and stops cleanly. Offset processors refresh their lease via throttled `ProcessorLock.renew` and verify `processor_instance_id` on checkpoint writes whenever a DB lock (`postgreSQLProcessorLock` or opt-in `sqliteProcessorLock`) is active, preventing split-brain overwrites (`'TAKEN_OVER'`). Full OpenTelemetry spans, Almanac `MessagingAttributes`, queue operation metrics, and observable depth/lag gauges are wired directly into queue and consumer operations.

```mermaid
flowchart LR
  App["App / EventStore.appendToStream"] -->|"Atomic tx (or D1 batch)"| ES["Event Store (optional)"]
  App -->|"forwardToQueue / enqueue"| Q["MessageQueue (emt_queue_messages)"]
  App -.->|"Optional post-commit fast path"| Broker["External Broker / Handler"]
  Broker -.->|"Batch DELETE on success (0 UPDATEs)"| Q
  Q -->|"Competing queue (short lease, SKIP LOCKED / UPDATE RETURNING)"| QC["QueueConsumer + Processors"]
  QC -->|"External I/O outside DB tx"| Broker
  QC -->|"Fenced Ack / Nack / Opt-in DLQ"| Q
  Q -->|"Append-only stream (NULL lease cols, offset)"| SC["Stream Consumer + Processors"]
  SC -->|"Checkpoints, lock renew & rewind"| Proc["emt_processors"]
  SC -->|"Opt-in atomic DLQ + checkpoint (0 SAVEPOINTs)"| Q
```

## Acceptance criteria

Transactional Outbox and Queues

1. Developer atomically enqueues messages alongside `eventStore.appendToStream` using `forwardToQueue`, so domain events and outbox messages commit or roll back together across PostgreSQL and all three SQLite drivers.
   1.1. GIVEN a PostgreSQL, `sqlite3`, or Cloudflare `durableObject` event store configured with `hooks: forwardToQueue(queue, { queue: 'orders-outbox' })` WHEN `eventStore.appendToStream('order-1', [{ type: 'OrderPlaced', data: { total: 42 } }])` commits THEN `emt_messages` contains the `OrderPlaced` event at stream position `1` AND `emt_queue_messages` contains 1 row for `queue_name = 'orders-outbox'` with `stream_id = 'order-1'`, `message_type = 'OrderPlaced'`, and `message_data = { total: 42 }`.
   1.2. GIVEN a PostgreSQL, `sqlite3`, or Cloudflare `durableObject` event store configured with `hooks: [forwardToQueue(queue, { queue: 'orders-outbox' }), { onBeforeCommit: throwingHook }]` WHEN `eventStore.appendToStream('order-1', [event])` fails and rolls back THEN `emt_messages` has 0 rows for `'order-1'` AND `emt_queue_messages` has 0 rows for `'orders-outbox'`.
   1.3. GIVEN a Cloudflare `d1` event store (`supportsTransactions = false`) configured with `hooks: forwardToQueue(queue, { queue: 'orders-outbox' })` WHEN `eventStore.appendToStream('order-1', [event1, event2])` executes THEN `emt_streams`, `emt_messages`, and `emt_queue_messages` are written inside a single `execute.batchCommand` call using `json_each` with at most 100 bound parameters per statement AND if the stream version check fails then 0 rows are inserted into `emt_messages` and 0 rows are inserted into `emt_queue_messages`.
   1.4. GIVEN an event store configured with `hooks: forwardToQueue(queue, { queue: 'orders-outbox', filter: (m) => m.type === 'OrderPlaced', map: (m) => ({ ...m, type: 'OrderPlacedIntegration' }) })` WHEN `appendToStream` appends `OrderCreated` and `OrderPlaced` THEN `emt_queue_messages` contains only 1 row with `message_type = 'OrderPlacedIntegration'`.
   1.5. GIVEN an event store configured with `hooks: [{ onBeforeCommit: userBeforeHook, onAfterCommit: userAfterHook }, forwardToQueue(queue, { queue: 'orders-outbox' })]` WHEN `appendToStream` commits THEN `userBeforeHook` runs before `forwardToQueue`'s `onBeforeCommit`, and `userAfterHook` runs before `forwardToQueue`'s `onAfterCommit`.
   1.6. GIVEN a processor running inside `eventStoreConsumer` that appends a new event via `context.session.messageStore.appendToStream` on an event store with `forwardToQueue(queue, { queue: 'orders-outbox', publishAfterCommit, gracePeriodInMs: 60_000 })` WHEN the processor transaction commits THEN the appended event is atomically inserted into `emt_queue_messages` with `visible_at` equal to commit time `T` (0 grace delay), `publishAfterCommit` is NOT called inside the caller-managed transaction, and `drain()` at time `T` immediately claims and delivers the message.

2. Developer enables optional fast-path inline forwarding on `forwardToQueue` (`publishAfterCommit`), so healthy serverless requests forward messages immediately after commit with zero `UPDATE` statements while leftovers recover after `gracePeriodInMs`.
   2.1. GIVEN `forwardToQueue(queue, { queue: 'orders-outbox', publishAfterCommit, gracePeriodInMs: 60_000 })` WHEN `eventStore.appendToStream('order-1', [event1, event2])` commits and `publishAfterCommit` receives `[event1, event2]` and returns `void` THEN `publishAfterCommit` is invoked once after commit, both rows are deleted from `emt_queue_messages` in a single batch `DELETE`, and 0 rows remain in `emt_queue_messages`.
   2.2. GIVEN `eventStore.withSession({ transaction: true })` running two `appendToStream` calls on a transactional store (PostgreSQL, `sqlite3`, or Cloudflare `durableObject`) where the second call throws and rolls back WHEN the session finishes THEN `onAfterCommit` and `publishAfterCommit` are called 0 times and 0 rows exist in `emt_queue_messages`.
   2.3. GIVEN `eventStore.withSession({ transaction: true })` running two `appendToStream` calls on a transactional store (PostgreSQL, `sqlite3`, or Cloudflare `durableObject`) that both succeed WHEN the outer transaction commits THEN `onAfterCommit` fires once after the outer commit (not between call 1 and call 2) with all committed messages.
   2.4. GIVEN `publishAfterCommit` receives `[event1, event2]` at clock time `T` and returns `{ type: 'PARTIAL', failedMessages: [{ message: event2, error }] }` WHEN `appendToStream` returns THEN `appendToStream` resolves without failing the already-committed write, `event1` is deleted from `emt_queue_messages`, `event2` remains in `emt_queue_messages` with `visible_at = T + 60_000 ms`, a `drain()` at `T + 30_000 ms` claims 0 rows, and a `drain()` at `T + 60_001 ms` claims and delivers `event2`.
   2.5. GIVEN `publishAfterCommit` throws an error on `[event1, event2]` at clock time `T` WHEN `appendToStream` returns THEN `appendToStream` resolves without failing the already-committed write and both `event1` and `event2` remain in `emt_queue_messages` with `visible_at = T + 60_000 ms` until drained at `T + 60_001 ms`.

3. Developer uses `MessageQueue` standalone without `emt_messages`, so non-Event-Sourced applications, workflows, and scheduled commands get durable transactional queues.
   3.1. GIVEN a `PostgreSQLMessageQueue`, `SQLiteMessageQueue`, or `InMemoryMessageQueue` with no `emt_messages` table created WHEN the caller runs a business SQL write and `queue.enqueue('emails', [{ type: 'SendEmail', kind: 'Command', data: { to: 'a@b.com' } }], { transaction, streamId: 'user-7' })` inside one transaction (or via D1 session + `execute.batchCommand` on Cloudflare `d1`) and commits THEN `emt_queue_messages` contains 1 row with `queue_name = 'emails'`, `stream_id = 'user-7'`, `message_kind = 'C'`, `receive_count = 0`, and `lease_token = NULL`.
   3.2. GIVEN `queue.enqueue('emails', [command])` called without an explicit `streamId` WHEN the row is stored THEN `stream_id` defaults to `'emails'` (`queue_name`) and is never `NULL`.
   3.3. GIVEN `queue.enqueue('emails', [command], { delayInMs: 15_000 })` at clock time `T` WHEN a consumer drains at `T + 5_000 ms` THEN 0 messages are claimed, AND WHEN the consumer drains at `T + 15_000 ms` THEN the 1 command is claimed and delivered.
   3.4. GIVEN `queue.enqueue('emails', [command], { deliverAt: new Date(T + 20_000) })` at clock time `T` WHEN a consumer drains at `T + 19_999 ms` THEN 0 messages are claimed, AND WHEN the consumer drains at `T + 20_000 ms` THEN the 1 command is claimed and delivered.
   3.5. GIVEN 3 messages enqueued in `'emails'` at padded positions `'0000000000000000001'`, `'0000000000000000002'`, and `'0000000000000000003'` WHEN `queue.peek('emails', { limit: 2 })` is called THEN the first 2 messages are returned in ascending `seq` order without claiming or modifying leases, AND calling `queue.peek('emails', { afterPosition: '0000000000000000002', limit: 2 })` returns only the 3rd message, AND calling `queue.delete('emails', ['0000000000000000001'])` deletes only the 1st message leaving 2 rows.

4. Workers consume a `type: 'queue'` (`ordering: 'standard'`) backlog via `drain()` or continuous `start()` using `reactor`, `projector`, or `workflowProcessor`, so serverless invocations scale horizontally and long-running workers poll cleanly without holding DB transactions open during external I/O.
   4.1. GIVEN 200 ready messages in PostgreSQL queue `'orders-outbox'` (`type: 'queue'`, `ordering: 'standard'`, `claimMode: 'competing'`) WHEN 4 `postgreSQLQueueConsumer` instances invoke `drain({ batchSize: 50 })` concurrently THEN all 200 messages are processed across the 4 consumers with disjoint batches (each `messageId` processed exactly once when handlers succeed), 0 messages remain in `emt_queue_messages`, and each consumer terminates once no ready messages remain.
   4.2. GIVEN a `postgreSQLQueueConsumer` or `sqliteQueueConsumer` whose `reactor` `eachBatch` handler performs an async external call taking 200 ms WHEN the handler is executing THEN no PostgreSQL transaction or SQLite write lock is held open during the handler call, allowing concurrent `enqueue` and `drain` operations on the same database to complete without waiting for the handler.
   4.3. GIVEN a `queueConsumer` calling `drain({ signal })` with an `AbortController` and 100 messages waiting (`batchSize: 50`) WHEN `signal` aborts while the first batch of 50 is in flight THEN the consumer passes `signal` to handlers, waits for the first batch to finish and settle (deleting all 50 acknowledged rows), claims 0 additional batches (leaving the remaining 50 rows untouched), and resolves cleanly.
   4.4. GIVEN a `queueConsumer` started with `start()` on an empty `type: 'queue'` with default polling (`pullingFrequencyInMs: 50`, backoff `2x` up to `250`) WHEN the consumer polls while empty THEN poll wait intervals back off from `50 ms` to `100 ms` to `200 ms` to `250 ms`, AND WHEN a new message is enqueued it is processed and acked, AND WHEN `stop()` and `close()` are called the polling loop terminates cleanly.
   4.5. GIVEN a `sqlite3` WAL `sqliteQueueConsumer` polling an empty queue WHEN two consecutive empty polls run THEN the second poll executes a read-only `SELECT` probe (`wasEmpty`) without starting a `BEGIN IMMEDIATE` write transaction and returns immediately upon seeing 0 ready rows.
   4.6. GIVEN a Cloudflare `durableObject` `SQLiteMessageQueue` and `sqliteQueueConsumer` configured with `onScheduleAlarm` WHEN `enqueue` inserts a message ready at `T + 10_000 ms`, WHEN `nack` reschedules a message to `T + 15_000 ms`, and WHEN `drain()` finishes with a delayed message remaining at `T + 20_000 ms` THEN `onScheduleAlarm` is invoked with `new Date(T + 10_000)`, `new Date(T + 15_000)`, and `new Date(T + 20_000)` respectively.
   4.7. GIVEN a `sqliteQueueConsumer` draining `'orders-outbox'` from 5 messages down to 0 messages WHEN a 6th message is subsequently enqueued THEN its assigned `seq` is strictly greater than the 5th message's `seq` (never reusing deleted IDs because of `INTEGER PRIMARY KEY AUTOINCREMENT`).
   4.8. GIVEN a `type: 'queue'` `QueueConsumer` with two registered processors (`'p1'` and `'p2'`, with `'p2'` configured with `deadLetter: true`) consuming `[m1, m2, m3]` WHEN both succeed on `m1`, `'p1'` succeeds and `'p2'` dead-letters `m2`, and `'p1'` succeeds while `'p2'` fails transiently on `m3` THEN `m1` is deleted, `m2` is enqueued to `'dlq:orders-outbox'` and deleted from `emt_queue_messages`, and `m3` is nacked with backoff and remains in `emt_queue_messages`.
   4.9. GIVEN a `postgreSQLQueueConsumer`, `sqliteQueueConsumer`, or `inMemoryQueueConsumer` configured with an Event Store as `messageStore` (and `context.session.queue` available) WHEN a registered `workflowProcessor` consumes an `OrderPlaced` command from `'orders-intake'` and emits an `OrderConfirmed` event while a `reactor` enqueues a `SendEmail` command via `context.session.queue.enqueue('emails', ...)` THEN `OrderConfirmed` is appended to `messageStore`, `SendEmail` is enqueued in `'emails'`, and the source message in `'orders-intake'` is acknowledged.
   4.10. GIVEN a standalone `QueueConsumer` created without `messageStore` WHEN `consumer.workflowProcessor(...)` is called THEN registration immediately throws a clear Emmett error stating that `workflowProcessor` requires `messageStore`.

5. Consumer and `MessageQueue` enforce lease timeouts, fencing tokens, optional automatic lease renewal, and partial batch results on `type: 'queue'`, so crashed or slow workers never lose messages or corrupt another worker's active claim while handlers stay pure.
   5.1. GIVEN Worker 1 claims message at position `'0000000000000000001'` with `leaseTimeoutInMs: 30_000` at clock time `T` (receiving `{ message, leaseToken: 'tok-1' }`) and never calls `ack` WHEN Worker 2 claims at `T + 10_000 ms` THEN Worker 2 receives 0 messages, AND WHEN Worker 2 claims at `T + 30_001 ms` THEN Worker 2 claims the message at position `'0000000000000000001'` with `receive_count = 2` and a new `leaseToken: 'tok-2'`.
   5.2. GIVEN Worker 1 held `'tok-1'`, its lease expired, and Worker 2 reclaimed position `'0000000000000000001'` with `'tok-2'` WHEN Worker 1 late-calls `queue.ack('orders-outbox', [{ position: '0000000000000000001', leaseToken: 'tok-1' }])`, `queue.nack('orders-outbox', [{ position: '0000000000000000001', leaseToken: 'tok-1' }])`, or `queue.renewLease('orders-outbox', [{ position: '0000000000000000001', leaseToken: 'tok-1' }])` THEN 0 rows are affected and the row remains owned by Worker 2 with `'tok-2'`.
   5.3. GIVEN Worker 1 holds a low-level claim from `queue.claim` on position `'0000000000000000001'` with `leaseToken: 'tok-1'` and `leaseTimeoutInMs: 30_000` at clock time `T` WHEN Worker 1 calls `queue.renewLease('orders-outbox', [{ position: '0000000000000000001', leaseToken: 'tok-1', leaseTimeoutInMs: 30_000 }])` at `T + 20_000 ms` THEN `renewLease` returns `1`, `visible_at` advances to `T + 50_000 ms`, and Worker 2 cannot reclaim the message at `T + 35_000 ms`.
   5.4. GIVEN a `QueueConsumer` configured with `leaseTimeoutInMs: 30_000`, `autoRenewLease: true`, and `maxLeaseDurationInMs: 75_000` handling a slow batch on an injectable `clock` WHEN the handler remains running from `T` to `T + 80_000 ms` THEN `QueueConsumer` automatically renews the batch's leases every `10_000 ms` (`Math.floor(30_000 / 3)`) so Worker 2 cannot reclaim at `T + 35_000 ms`, AND stops renewing once elapsed time reaches `75_000 ms` so a hung handler cannot hold the lease indefinitely.
   5.5. GIVEN a `QueueConsumer` with default `autoRenewLease: false` handling a batch WHEN `eachMessage` or `eachBatch` executes THEN handler `context` has no `lease` property (`'lease' in context === false`), `QueueConsumer` issues 0 background `renewLease` calls, and settlement is determined strictly by the handler's return value or thrown error.
   5.6. GIVEN a `reactor` with `eachBatch` on a `type: 'queue'` consumer processing 3 messages `[m1, m2, m3]` at clock time `T` (with `nackBackoff: { initialDelayInMs: 1_000, factor: 2, maxDelayInMs: 60_000, randomize: false }`) where the handler returns `{ type: 'PARTIAL', failedMessages: [{ message: m2, error: transientError }] }` WHEN the batch settles THEN `m1` and `m3` are deleted from `emt_queue_messages` and `m2` remains in `emt_queue_messages` with `visible_at = T + 1_000 ms`.

6. Workers consume a `type: 'queue'` with `ordering: 'fifo'`, so messages sharing a `streamId` execute strictly in sequence order while different streams execute in parallel.
   6.1. GIVEN a `'fifo'` queue containing `[order-1 #1, order-1 #2, order-2 #1, order-2 #2]` WHEN Worker 1 and Worker 2 claim concurrently with `batchSize: 1` THEN Worker 1 claims `order-1 #1` and Worker 2 claims `order-2 #1` (neither claims `#2` while `#1` of the same stream is in-flight).
   6.2. GIVEN `order-1 #1` is currently in-flight (`visible_at > now`) OR nacked with a 10-second backoff delay WHEN Worker 2 claims from the `'fifo'` queue THEN `order-1 #2` is NOT claimed until `order-1 #1` is acknowledged or dead-lettered, while `order-2 #1` is claimed normally.
   6.3. GIVEN a `'fifo'` queue consumer with `deadLetter: true` where `order-1 #1` fails with a dead-letterable error and moves to `'dlq:orders-outbox'` WHEN the next claim runs on the `'fifo'` queue THEN `order-1 #2` is unblocked and immediately becomes claimable.
   6.4. GIVEN `order-1 #1` fails with an error that does NOT match `DeadLetterPolicy` (transient retry) or runs without `deadLetter` enabled WHEN `order-1 #1` is nacked with backoff THEN `order-1 #2` remains blocked behind `order-1 #1` until `order-1 #1` succeeds or is dead-lettered.

7. Operator selects PostgreSQL queue `claimMode` (`'competing'`, `'exclusive'`, or `'none'`) and provisions optional dedicated per-queue partitions either through built-in Dumbo migrations or imperatively, so deployments tune isolation and concurrency without breaking AWS RDS Proxy or PgBouncer transaction pooling.
   7.1. GIVEN a PostgreSQL queue with `claimMode: 'exclusive'` WHEN Worker 1 holds the claim transaction for `'orders-outbox'` and Worker 2 attempts to claim simultaneously THEN Worker 2 acquires `pg_try_advisory_xact_lock` = `false` and returns 0 rows without waiting or blocking.
   7.2. GIVEN a PostgreSQL queue with `claimMode: 'none'` WHEN a single worker claims rows THEN the claim SQL executes without `FOR UPDATE SKIP LOCKED` or advisory lock calls and claims eligible rows.
   7.3. GIVEN a PostgreSQL queue `'orders-outbox'` created without dedicated partition provisioning WHEN messages are enqueued and drained THEN rows are stored in `emt_queue_messages_default` and claim/stream queries use the default partition's indexes rather than a Sequential Scan.
   7.4. GIVEN PostgreSQL queue migration configured with `queues: [{ name: 'orders-outbox', type: 'queue', ordering: 'fifo' }]` OR imperative `queue.ensureQueuePartition('orders-outbox', { type: 'queue', ordering: 'fifo' })` called before enqueueing rows for `'orders-outbox'` WHEN inspected via PostgreSQL catalog and `EXPLAIN` THEN a dedicated leaf partition for `'orders-outbox'` is attached with only its policy-specific indexes (`(queue_name, visible_at, seq) WHERE visible_at IS NOT NULL` and `(queue_name, stream_id, seq) INCLUDE (visible_at) WHERE visible_at IS NOT NULL`), and the claim query plan uses an Index Scan or Index Only Scan.
   7.5. GIVEN `emt_queue_messages_default` already contains 1 row for `'orders-outbox'` WHEN `queue.ensureQueuePartition('orders-outbox', { type: 'queue' })` (or a migration listing `'orders-outbox'` in `queues`) runs THEN it rejects with a clear Emmett error without locking or moving rows out of `emt_queue_messages_default`.
   7.6. GIVEN a PostgreSQL database role with DML-only privileges (`SELECT`, `INSERT`, `UPDATE`, `DELETE`, no `CREATE`) and `autoMigration: 'None'` WHEN `getPostgreSQLMessageQueue` and `postgreSQLQueueConsumer` run against pre-migrated tables (including `emt_queue_messages_default` and `emt_processors_default`) THEN enqueue, claim, ack, nack, dead-letter, and `type: 'stream'` consumption succeed with zero DDL calls.

8. Developer consumes a `type: 'stream'` queue through Emmett's offset-based consumer and rewinds checkpoints via `Checkpointer.reset`, so non-deleting queues behave like replayable append-only streams even standalone without `emt_messages`.
   8.1. GIVEN 3 messages enqueued into `'audit-stream'` with `type: 'stream'` (with no `emt_messages` table created) WHEN rows are inspected in `emt_queue_messages` THEN `visible_at`, `receive_count`, and `lease_token` are all `NULL` and all 3 rows remain in `emt_queue_messages` after being processed by a `reactor` or `projector`.
   8.2. GIVEN two independent processors (`'p1'` and `'p2'`) consuming `'audit-stream'` (`type: 'stream'`) WHEN `'p1'` processes all 3 messages and `'p2'` starts later from the beginning THEN `'p2'` reads and processes all 3 messages in `(transaction_id, seq)` order (PG) or `seq` order (SQLite), each storing its checkpoint in `emt_processors` with `processor_id = 'p1'` / `'p2'` and `partition = 'emt:queue:audit-stream'` (stored in `emt_processors_default` on PG).
   8.3. GIVEN `'p1'` has checkpointed all 3 messages on `'audit-stream'` (with message 1 at `positionOfMessage1`) WHEN `consumer.resetCheckpoint('p1')`, `queue.resetCheckpoint('audit-stream', 'p1', positionOfMessage1)`, or `checkpointer.reset({ processorId: 'p1', toPosition: positionOfMessage1 })` is called and the consumer runs again THEN `'p1'` reprocesses all 3 messages (when reset to `'BEGINNING'` / omitted) or messages 2 and 3 (when reset to `positionOfMessage1`).
   8.4. GIVEN an offset processor (`eventStoreConsumer` or `type: 'stream'` `QueueConsumer`) is actively handling batch `[m4, m5]` while `resetCheckpoint` resets its stored checkpoint in `emt_processors` to `positionOfMessage1` WHEN the running processor attempts `Checkpointer.store` at the end of `[m4, m5]` THEN `Checkpointer.store` returns `{ success: false, reason: 'MISMATCH' }`, the processor rolls back its batch transaction on transactional stores (PostgreSQL, `sqlite3`, and Cloudflare `durableObject`, undoing any projection writes from `[m4, m5]`) and returns `STOP` without advancing the checkpoint (including on Cloudflare `d1`), AND when the consumer is restarted it reads `positionOfMessage1` and replays from message 2 onward.
   8.5. GIVEN `inMemoryCheckpointer`, `postgreSQLCheckpointer`, `sqliteCheckpointer`, `mongoDBCheckpointer`, and `eventStoreDBCheckpointer` WHEN `checkpointer.reset(...)` is called after storing a checkpoint THEN subsequent `checkpointer.read(...)` returns the reset position (or `null` when reset to `'BEGINNING'`).
   8.6. GIVEN a PostgreSQL `'audit-stream'` partition with `type: 'stream'` WHEN inspected via `EXPLAIN` THEN the offset poll query uses the `(queue_name, transaction_id, seq)` index with Emmett's direct scalar predicate `(transaction_id, seq) > ($1, $2)` and `transaction_id < pg_snapshot_xmin(pg_current_snapshot())`.

9. Processors across regular Event Store consumers and queue consumers receive typed `metadata.channel` metadata and perform opt-in processor-owned dead-lettering into DLQ queues inside `emt_queue_messages`, isolating poison messages with zero `SAVEPOINT`s.
   9.1. GIVEN a message originally appended to `emt_messages` on stream `'order-123'` at position `4` and forwarded to `'orders-outbox'` at `seq = 1` WHEN a `reactor` handles that message from `'orders-outbox'` (`type: 'queue'`) THEN `message.metadata.messageId`, `message.metadata.streamName === 'order-123'`, `message.metadata.streamPosition === 4n`, `message.metadata.channel.name === 'orders-outbox'`, `message.metadata.channel.position === '0000000000000000001'` (19-digit padded `bigIntProcessorCheckpoint`, or `'000...txId:000...001'` on PG `type: 'stream'`), `message.metadata.channel.attempt === 1`, and `message.metadata.channel.enqueuedAt` are populated, while `leaseToken` is NOT on `message.metadata` and NOT on handler `context`.
   9.2. GIVEN a command enqueued directly into `'emails'` without `emt_messages` WHEN a `reactor` handles it THEN `message.metadata.streamName` is present, `message.metadata.streamPosition` and `message.metadata.globalPosition` are `undefined`, and `message.metadata.channel.name === 'emails'` is populated.
   9.3. GIVEN a `reactor` on a `type: 'queue'` consumer with default retries (`retries: 3`, `100 ms`, `factor: 1.5`) and `nackBackoff: { initialDelayInMs: 1_000, factor: 2, maxDelayInMs: 60_000, randomize: false }` WHEN the handler throws a transient error (`isTransientError === true`) on all attempts at clock time `T` THEN the reactor runs 3 fast in-process retries, then nacks the row with `visible_at = T + 1_000 ms` on `receive_count = 1` (and `T + 2_000 ms` on `receive_count = 2`), and 0 rows are inserted into `'dlq:orders-outbox'`.
   9.4. GIVEN a `reactor` on a `type: 'queue'` consumer with NO `deadLetter` configured WHEN the handler throws a non-transient error (`isTransientError === false`) at clock time `T` THEN in-process retries are skipped, the row is nacked with `nackBackoff` (remaining in `'orders-outbox'` for retry), and 0 rows are inserted into `'dlq:orders-outbox'`.
   9.5. GIVEN a `reactor` on a `type: 'queue'` consumer opted into `deadLetter: true` (default `DeadLetterPolicy`: `afterAttempts: 1`, `shouldDeadLetter: (err) => !isTransientError(err)`) WHEN the handler throws a non-transient error (`isTransientError === false`) THEN in-process retries are skipped and the row is atomically moved from `'orders-outbox'` to `'dlq:orders-outbox'` in `emt_queue_messages` with `message.metadata.deadLetter` containing `{ sourceType: 'queue', sourceName: 'orders-outbox', processorId, reason: 'dead_letter_policy_matched', errorDetails, originalPosition: '0000000000000000001', deadLetteredAt }`.
   9.6. GIVEN `deadLetter` configured with `policy: { shouldDeadLetter: (err) => !isTransientError(err), afterAttempts: 2 }` WHEN a non-transient error is thrown on a `type: 'queue'` consumer THEN delivery 1 (`receive_count = 1 < 2`) nacks the row with `nackBackoff` and leaves 0 rows in `'dlq:orders-outbox'`, and delivery 2 (`receive_count = 2 >= 2`) moves the row to `'dlq:orders-outbox'`; AND WHEN the same policy runs on an `eventStoreConsumer` or `type: 'stream'` consumer THEN in-process attempt `1` retries in-process and attempt `2` dead-letters the message atomically with checkpoint advancement.
   9.7. GIVEN a `reactor`, `projector`, or `workflowProcessor` on a regular `eventStoreConsumer` (`emt_messages`, partition `'emt:default'`) or `type: 'stream'` queue consumer (`'audit-stream'`) opted into `deadLetter: { queue, deadLetterQueue: 'dlq:my-processor' }` WHEN the handler performs a SQL write on `#2` of batch `[#1, #2, #3]` and then throws a dead-letterable error THEN on transactional stores (PostgreSQL, `sqlite3`, and Cloudflare `durableObject`) the failed batch transaction rolls back (undoing `#2`'s partial SQL write with 0 `SAVEPOINT`s), `#1` is committed, `#2` is enqueued into `'dlq:my-processor'` atomically with advancing `emt_processors` past `#2` (via transaction or D1 session + `execute.batchCommand`) with `message.metadata.deadLetter` carrying `{ sourceType: 'event_store', sourceName: 'emt:default' }` (for Event Store) or `{ sourceType: 'stream', sourceName: 'audit-stream' }` (for stream queue), `#2` remains untouched in `emt_messages` / `'audit-stream'`, and the processor continues and processes `#3`.
   9.8. GIVEN a regular `eventStoreConsumer` or `type: 'stream'` processor with NO `deadLetter` option configured WHEN its handler throws a non-transient error THEN existing Emmett stop-on-error behavior is preserved unchanged and 0 DLQ messages are written.
   9.9. GIVEN a `type: 'queue'` configured with `maxReceiveCount: 3` WHEN a worker crashes 3 times without calling `ack` or `nack` so `receive_count` reaches `3` and its lease expires THEN the next `claim` moves that message into `'dlq:orders-outbox'` (or the configured `deadLetterQueue`) with `message.metadata.deadLetter` carrying `{ sourceType: 'queue', sourceName: 'orders-outbox', reason: 'max_receive_count_exceeded', originalPosition, deadLetteredAt }` and `processorId === undefined`, and does not deliver it to the handler a 4th time.
   9.10. GIVEN 2 rows in `'dlq:orders-outbox'` at positions `'0000000000000000010'` and `'0000000000000000011'` WHEN `queue.move('dlq:orders-outbox', 'orders-outbox', { positions: ['0000000000000000010'] })` is called THEN position `'0000000000000000010'` is atomically deleted from `'dlq:orders-outbox'` and re-inserted into `'orders-outbox'` with `receive_count = 0`, `lease_token = NULL`, and `visible_at = now`, while `'0000000000000000011'` remains in `'dlq:orders-outbox'`.

10. Singleton offset processors on PostgreSQL (default lock) and SQLite (opt-in `sqliteProcessorLock`) maintain safe lease ownership via `ProcessorLock.renew` and fenced checkpoint writes (`#474`), so idle processors do not split-brain under AWS RDS Proxy, PgBouncer transaction pooling, or multi-replica deployments.
    10.1. GIVEN Replica A acquires `postgreSQLProcessorLock` (default on PostgreSQL processors) or opt-in `sqliteProcessorLock` (enabled via `lock: { timeoutSeconds: 30 }` on SQLite processors) with `lockTimeoutSeconds: 30` (exposing `renewIntervalInMs = 10_000`) and polls while idle every `250 ms` for `45_000 ms` on an injectable `clock` WHEN clock advances across `0..45_000 ms` THEN `renew` executes at most 4 times (once per `10_000 ms`, not on every `250 ms` poll), `last_updated` stays fresh, and Replica B calling `tryAcquire` at `t = 40_000 ms` gets `acquired = false`.
    10.2. GIVEN Replica A acquired ownership, stopped renewing (simulated stall), and Replica B legally took over the row in `emt_processors` after `lockTimeoutSeconds` WHEN Replica A subsequently calls `renew` THEN `renew` returns `false` (recording `'taken_over'` strictly on span attribute `emmett.processor.lock.renew.result` with 0 logs emitted) and Replica A stops cleanly.
    10.3. GIVEN Replica A acquired ownership and Replica B has taken over `emt_processors` with a different `processor_instance_id` WHEN Replica A attempts to store a checkpoint (`store_processor_checkpoint`) after handling a batch THEN `Checkpointer.store` returns `{ success: false, reason: 'TAKEN_OVER' }`, Replica A's processing transaction rolls back on transactional stores (PostgreSQL, `sqlite3`, and Cloudflare `durableObject`, undoing any projection writes), and Replica A stops without overwriting Replica B's checkpoint (including on Cloudflare `d1`).
    10.4. GIVEN two PostgreSQL event store processors with the same `processorId`, `partition`, and `version` running in two different PostgreSQL schemas (`schema_a` and `schema_b`) WHEN both call `tryAcquire` concurrently THEN their computed lock keys differ (including `databaseSchemaName`) and both succeed without false lock contention.
    10.5. GIVEN a PostgreSQL processor releases its lock via `release` WHEN SQL execution is inspected THEN no session-level `pg_advisory_unlock` call is issued.
    10.6. GIVEN a SQLite `storeProcessorCheckpoint` call with two versions (`version = 1` and `version = 2`) for the same `processor_id` and `partition` WHEN `version = 2` stores a checkpoint THEN only the `version = 2` row is matched and updated, comparing string checkpoints consistently without `BigInt`-to-`string` type mismatches.
    10.7. GIVEN a `sqliteReactor`, `sqliteProjector`, or `sqliteWorkflowProcessor` configured with no `lock` option or `lock: false` WHEN it starts, polls while idle, processes events, and stops THEN 0 `sqliteProcessorLock` acquire, renew, or release queries are executed; AND WHEN configured with `lock: true` or `lock: { timeoutSeconds: 30 }` THEN the processor constructs `sqliteProcessorLock` internally sharing its own `processorId`, `processorInstanceId`, `version`, and `partition` (while still accepting a custom `lock: { lock: customLock }` override).

11. Queue, dead-letter, and processor lock operations emit full OpenTelemetry spans, conventional messaging attributes, and queue metrics compliant with Emmett's telemetry naming rules, so operators can trace and monitor queue throughput, depth, lag, lease outcomes, retries, and dead letters.
    11.1. GIVEN a `queueConsumer` and `MessageQueue` instrumented with an Almanac `ObservabilityScope` WHEN messages are enqueued, claimed, handled, acked, nacked, lease-renewed (full, partial, and expired batches), dead-lettered, moved, checkpoint-reset, and when `ProcessorLock.renew` executes THEN all emitted span names, span kinds (`PRODUCER`/`CLIENT`/`CONSUMER`/`INTERNAL`), metric names, metric units, attribute names, and log names pass `ObservabilitySpec.for({ naming: EmmettTelemetryNaming })`, the consumer preserves Emmett's `poll`/`claim` → `deliver` → `processor.handle` (batch) → `processor.message.handle` (message) → `ack`/`nack`/`dead_letter` span hierarchy, messaging-kind spans carry Almanac's conventional `messaging.*` attributes (`messaging.system.name = 'emmett'`, `messaging.operation.name`, `messaging.operation.type`, `messaging.destination.name`, `messaging.destination.partition.id` when applicable, `messaging.message.id`, `messaging.message.conversation_id`, `messaging.batch.message_count`, `messaging.consumer.group.name`, `messaging.client.id`) while `INTERNAL` spans carry zero `messaging.*` attributes, creation trace context is preserved across queue storage and handler spans (`links` / `propagate`), `emmett.queue.lease.renew` records `emmett.queue.lease.renew.message.count` and `emmett.queue.lease.renew.result` (`'renewed' | 'partial' | 'expired'`), batch-size histograms (`emmett.queue.enqueue.message.count`, `emmett.queue.claim.message.count`) and operation durations/counters record concrete counts, and `'taken_over'` on `ProcessorLock.renew` emits 0 logs.
    11.2. GIVEN a started `type: 'queue'` `QueueConsumer` for `'orders-outbox'` when the queue contains 2 ready messages (`visible_at <= now`, oldest `visible_at` is `12 s` before `clock.now()`), 1 in-flight leased message (`visible_at > now AND lease_token IS NOT NULL`), and 1 delayed or nacked message (`visible_at > now AND lease_token IS NULL`) WHEN observable queue metrics are collected THEN `QueueConsumer` invokes `queue.getStats('orders-outbox')` once per collection cycle, `emmett.queue.pending.count` reports `2` (`{message}`), `emmett.queue.in_flight.count` reports `1` (`{message}`), and `emmett.queue.lag.duration` reports `12` (`s`, measured as `now - MIN(visible_at)` over ready rows, or `0` when `pending.count === 0`), each labelled with `emmett.queue.name = 'orders-outbox'`, with 0 extra depth/lag queries executed during hot `enqueue`, `claim`, `ack`, or `nack` calls, and the gauges are unregistered when `stop()` or `close()` completes; AND GIVEN a started `type: 'stream'` `QueueConsumer` for `'audit-stream'` WHEN metrics are collected THEN 0 `queue.getStats` calls occur and `MessageConsumer` emits `emmett.processor.lag.count` (`{message}`) and `emmett.processor.lag.duration` (`s`) per processor via `countMessagesBetween`.

## Implementation Decisions

### 1. Core Abstractions, Metadata & Processor Extensions (`emmett`)

- **Typed Channel Metadata & Public TypeScript Contracts (Q3–Q6, Q14–Q18, Q20–Q38, Q40–Q45):** Generalize `CommonRecordedMessageMetadata` so `streamName` remains always present (CloudEvents `subject`), while `streamPosition` and `globalPosition` are optional on queue/broker messages that did not originate from an event store (kept strictly required on Event Store `CommonReadEventMetadata` / `ReadEvent` so existing Event Store code does not break). Export these exact public contracts from `emmett` (with driver factories exported from `emmett-postgresql` and `emmett-sqlite`):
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
    streamPosition?: bigint;
    globalPosition?: bigint;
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
    deadLetterQueue?: string; // default: `dlq:${processorId}` (ES) or `dlq:${queueName}` (queue/stream)
    policy?: DeadLetterPolicy;
  };

  export type QueueDeadLetterOptions =
    | boolean
    | {
        queue?: MessageQueue;
        deadLetterQueue?: string;
        policy?: DeadLetterPolicy;
      };

  export type EnqueueQueueMessagesOptions<Transaction = unknown> = {
    type?: QueueType; // default: 'queue'
    streamId?: string; // default: queueName
    delayInMs?: number;
    deliverAt?: Date;
    transaction?: Transaction;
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
      items: Array<{ position: string; leaseToken: string; leaseTimeoutInMs?: number }>,
      options?: { transaction?: Transaction },
    ) => Promise<number>;
    peek: (
      queueName: string,
      options?: { afterPosition?: string; limit?: number; transaction?: Transaction },
    ) => Promise<RecordedQueueMessage[]>;
    delete: (
      queueName: string,
      positions: string[],
      options?: { transaction?: Transaction },
    ) => Promise<number>;
    move: (
      fromQueue: string,
      toQueue: string,
      options?: { positions?: string[]; limit?: number; transaction?: Transaction },
    ) => Promise<{ movedCount: number; positions: string[] }>;
    resetCheckpoint: (
      queueName: string,
      processorId: string,
      toPosition?: ProcessorCheckpoint | 'BEGINNING',
    ) => Promise<ReadProcessorCheckpointResult>;
    getStats: (queueName: string) => Promise<QueueStats>;
    createStreamMessageSource: (
      queueName: string,
      options?: { batchSize?: number },
    ) => MessageSource; // includes countMessagesBetween for MessageConsumer lag gauges
  };

  export type QueueConsumerDrainOptions = {
    batchSize?: number;
    signal?: AbortSignal;
  };

  export type QueueConsumerOptions<Queue extends MessageQueue = MessageQueue> = {
    queue: Queue;
    queueName: string;
    type?: QueueType; // default: 'queue'
    ordering?: QueueOrdering; // default: 'standard'
    batchSize?: number; // default: 100
    leaseTimeoutInMs?: number; // default: 30_000
    autoRenewLease?: boolean; // default: false
    maxLeaseDurationInMs?: number;
    maxReceiveCount?: number;
    deadLetterQueue?: string;
    nackBackoff?: NackBackoffOptions;
    pullingFrequencyInMs?: number; // default: 50 (2x idle backoff up to 250)
    messageStore?: EventStore;
    processorDefaults?: { deadLetter?: QueueDeadLetterOptions };
    clock?: Clock;
    observability?: ObservabilityOptions;
  };

  export type QueueConsumer = {
    reactor: (...) => MessageProcessor;
    projector: (...) => MessageProcessor;
    workflowProcessor: (...) => MessageProcessor; // throws EmmettError if messageStore is omitted
    start: () => Promise<void>;
    stop: () => Promise<void>;
    drain: (options?: QueueConsumerDrainOptions) => Promise<void>;
    close: () => Promise<void>;
    resetCheckpoint: (
      processorId: string,
      toPosition?: ProcessorCheckpoint | 'BEGINNING',
    ) => Promise<ReadProcessorCheckpointResult>;
  };

  export type ForwardToQueueOptions<MessageType extends AnyMessage = AnyMessage> = {
    queue: string;
    type?: QueueType; // default: 'queue'
    filter?: (message: RecordedMessage<MessageType>) => boolean;
    map?: (message: RecordedMessage<MessageType>) => AnyMessage;
    publishAfterCommit?: (
      messages: RecordedMessage[],
    ) => Promise<void | QueueBatchMessageHandlerResult>;
    gracePeriodInMs?: number; // default: 60_000
  };

  // Core ProcessorLock & Checkpointer extensions (#474 & rewind)
  export type ProcessorLock<HandlerContext = DefaultRecord> = {
    tryAcquire: (context: HandlerContext) => Promise<boolean>;
    release: (context: HandlerContext) => Promise<boolean>;
    renew?: (context: HandlerContext) => Promise<boolean>;
    renewIntervalInMs?: number; // default: Math.floor((lockTimeoutSeconds * 1000) / 3), fallback 100_000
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
      },
      context: HandlerContext,
    ) => Promise<ReadProcessorCheckpointResult>;
  };
  ```
  - **Public factory exports:** `emmett` exports `getInMemoryMessageQueue`, `inMemoryQueueConsumer`, `forwardToQueue`; `emmett-postgresql` exports `getPostgreSQLMessageQueue` (with `ensureQueuePartition`, `claimMode?: PostgreSQLQueueClaimMode`, `queues?: Array<{ name: string; type?: QueueType; ordering?: QueueOrdering }>`, `autoMigration?: 'CreateOrUpdate' | 'EnsureMigrated' | 'None'`, `schemaName?: string`, `clock?: Clock`, `observability?`) and `postgreSQLQueueConsumer`; `emmett-sqlite` exports `getSQLiteMessageQueue` (with `onScheduleAlarm?: (at: Date) => Promise<void>`, `autoMigration?`, `clock?: Clock`, `observability?`) and `sqliteQueueConsumer` (with `onScheduleAlarm?`).
  - **Position format:** `SQLChannelMetadata.position` uses Emmett's padded `ProcessorCheckpoint` format: 19-digit zero-padded `bigIntProcessorCheckpoint` (`'0000000000000000001'`) on InMemory, SQLite, and PG `type: 'queue'`, and Emmett's existing compound `${txId.toString().padStart(20, '0')}:${bigIntProcessorCheckpoint(seq)}` (`PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint`) on PG `type: 'stream'`. Future external broker integrations (such as RabbitMQ Classic Queues) extend `CommonChannelMetadata` without a fake `position`. `DeadLetterMetadata.sourceName` is always `queue_name` for `sourceType: 'queue' | 'stream'` and the processor `partition` (for example `'emt:default'`) for `sourceType: 'event_store'`.
- **Pure Handlers & Consumer-Owned Lease Lifecycle (Q15, Q18, Q40 Option A1):** Ephemeral lease controls never appear on `message.metadata` and never appear on `QueueConsumer` handler `context` (`'lease' in context === false`). Both `eachMessage` and `eachBatch` handlers return results (`void` / `ACK` / `SKIP` / `STOP`, plus `PARTIAL` on `type: 'queue'` `eachBatch`) or throw, matching existing Emmett `reactor`, `projector`, and `workflowProcessor` handlers. `QueueConsumer` owns claiming, optional automatic background lease renewal (`autoRenewLease?: boolean`, default `false`, renewing every `Math.floor(leaseTimeoutInMs / 3)` via `clock` while a batch runs and stopping once elapsed batch time reaches optional `maxLeaseDurationInMs?: number`), and post-handler settlement. If a background renewal fails, it logs `emmett.queue.lease.renew.exception` without crashing the in-flight handler (lease-token fencing guards final settlement). Low-level `claim` (returning `{ message, leaseToken }[]`), `ack`, `nack`, and `renewLease` live strictly on `MessageQueue`.
- **Consumer Sessions, Multi-Processor Settlement & Graceful Drain (Q18, Q25, Q26, Q27, Q36):**
  - `QueueConsumer` exposes `queue` (always) plus `messageStore` (when configured) on `context.session`, bound to the active transaction/session so processors and workflows can append events or enqueue messages to queues atomically. Calling `consumer.workflowProcessor(...)` when `messageStore` is not configured throws a clear Emmett error immediately at registration time (Q36 Option B).
  - `nackBackoff` formula: `min(maxDelayInMs, initialDelayInMs * factor^(receive_count - 1))`, multiplied by uniform jitter `[0.5, 1.0]` when `randomize: true` (exact value when `randomize: false`).
  - **Multiple processors on `type: 'queue'` `QueueConsumer` (Q25):** Supported identically to `eventStoreConsumer` (`Promise.allSettled`). Per-message settlement rule: (1) all succeed/skip → `ack` (delete), (2) all succeed/skip or dead-letter → enqueue DLQ row(s) for dead-lettering processor(s) and delete from `emt_queue_messages`, (3) any fails transiently (or fails without `deadLetter` opted in) → `nack` with backoff while recording any DLQ rows for processors that dead-lettered.
  - **Graceful `drain({ signal })` abort (Q26):** Pass `signal` to handlers, stop claiming new batches, finish and settle the currently in-flight batch, and resolve cleanly.
- **Queue-Specific Partial-Batch Result (`QueueBatchMessageHandlerResult`, Q24, Q37 Option A):** Use `QueueBatchMessageHandlerResult` strictly for `type: 'queue'` `eachBatch` handlers and `publishAfterCommit` (unlisted messages in the batch are treated as succeeded; throwing fails the whole batch). Leave core `BatchMessageHandlerResult` unchanged so offset consumers (`eventStoreConsumer` and `type: 'stream'`) cannot return `PARTIAL` at compile time.
- **Event Store Hooks & `forwardToQueue` (Q16, Q22, Q23):**
  - Add `hooks.onAfterCommit` to PostgreSQL and SQLite `EventStoreOptions` (matching `InMemory` and `MongoDB`). Allow `hooks` to accept either a single hooks object or an array of hooks objects executed in registration order (`DefaultEventStoreOptions['hooks']` remains backward-compatible so `emmett-mongodb` is untouched).
  - Inside `withSession({ transaction: true })`, buffer `onAfterCommit` payloads until the outermost transaction commits and discard on rollback. Inside caller-managed transactions (`withSession({ transaction: existingTx })`), suppress `onAfterCommit` / `publishAfterCommit` and insert `forwardToQueue` rows with `visible_at = now` (0 grace delay) so drainers claim them immediately after `existingTx` commits.
  - `forwardToQueue(queue, options)` returns `{ onBeforeCommit, onAfterCommit }` (plus SQLite D1 `prepareBatchStatements` & result callback when targeting a `SQLiteMessageQueue`). When `publishAfterCommit` is configured on non-caller-managed commits, `onBeforeCommit` enqueues rows with `delayInMs = gracePeriodInMs` (default `60_000`) and captures returned `positions`; after commit, `onAfterCommit` invokes `publishAfterCommit`, deletes accepted `positions` in one batch `queue.delete(...)` call, and swallows errors/partial failures so already-committed appends never reject.
  - **Added work on existing `appendToStream` (per Q16, Q23):** Only when `forwardToQueue` is configured in `hooks` does `appendToStream` run one batched `INSERT` into `emt_queue_messages` inside the transaction (or inside `DB.batch` on D1), plus optional post-commit `publishAfterCommit` and batch `DELETE` when fast-path is enabled. Zero extra queries run when no queue hook is configured or when `filter` excludes all appended messages.
- **Opt-In Processor-Owned Dead-Lettering (Q17, Q27, Q28, Q29, Q38):**
  - Dead-lettering is **opt-in everywhere** (both `eventStoreConsumer` and `queueConsumer`). Without `deadLetter` configured: `eventStoreConsumer` and `type: 'stream'` stop the processor on unhandled errors (preserving Emmett's existing fail-loudly behavior), and `type: 'queue'` nacks with `nackBackoff` (keeping messages visible in the source queue for retry rather than silently moving them).
  - Consumers forward optional defaults via `processorDefaults.deadLetter` (overridable per processor). Default `DeadLetterPolicy`: `shouldDeadLetter: (error) => !isTransientError(error)`, `afterAttempts: 1`.
  - **Exact evaluation rule (Q38):** A message dead-letters if and only if `attempt >= (afterAttempts ?? 1) && shouldDeadLetter(error, message, attempt)`:
    - On `type: 'queue'`: `reactor` keeps Emmett's `DefaultMessageHandlerRetryOptions` (`retries: 3`, `100 ms`, `factor: 1.5`, `shouldRetryError: isTransientError`) in-process first (configurable), then falls back to DB `nackBackoff` for transient errors; non-transient errors skip in-process retries and evaluate `DeadLetterPolicy` using DB `receive_count` (`1`, `2`, `3`, ...) as `attempt`. If `shouldDeadLetter` returns `true` while `receive_count < afterAttempts`, the message is nacked with `nackBackoff` so it retries until `receive_count >= afterAttempts`. Dead-lettering moves the row out of the source queue into the DLQ queue, unblocking the `stream_id` on `'fifo'` queues (Q19 Option A).
    - On `eventStoreConsumer` and `type: 'stream'`: `attempt` is the processor's in-process attempt count (`1` on first attempt). If `shouldDeadLetter` returns `true` while `attempt < afterAttempts`, the processor retries in-process up to `afterAttempts` before dead-lettering; if `shouldDeadLetter` returns `false`, existing retry/stop behavior runs unchanged.
  - Default DLQ name: `dlq:<queueName>` for `'queue'` / `'stream'` queues, or `dlq:<processorId>` for Event Store processors. `reason` is `'dead_letter_policy_matched'` for policy-triggered dead letters and `'max_receive_count_exceeded'` for queue crash-loop caps (`maxReceiveCount`, default `undefined`; when configured on a `type: 'queue'` claim/consumer, rows reaching `receive_count >= maxReceiveCount` move atomically on the same `MessageQueue` into `deadLetterQueue ?? 'dlq:' + queueName` with `processorId: undefined`).
  - On `eventStoreConsumer` and `type: 'stream'` consumers, mid-batch dead-lettering stays fully inside `MessageProcessor` with **zero `SAVEPOINT`s** (Q29): roll back the failed batch transaction, commit any clean prefix (`#1`) in a fresh transaction, enqueue `#2` to the DLQ and advance `emt_processors` past `#2` in a fresh transaction (or one D1 `execute.batchCommand`; for `eachBatch` handlers like `projector` that throw without identifying the failing message, isolate by replaying that batch one message at a time), then continue to `#3` and return normal continue (`ACK`) or `STOP` to the consumer.
- **`Checkpointer.reset` & `ProcessorLock.renew` (`#474`, Q14, Q18, Q20, Q31, Q32, Q35, Q39):**
  - Implement required `Checkpointer.reset` across all five stores (InMemory, PostgreSQL, SQLite, MongoDB, EventStoreDB) and expose `resetCheckpoint` on `QueueConsumer` and `MessageQueue`. Resetting with omitted `toPosition` or `'BEGINNING'` resets to start (normalizing to `null` on `read()`); passing a `ProcessorCheckpoint` resets to that position.
  - **Live reset `'MISMATCH'` & takeover `'TAKEN_OVER'` behavior (Q35 Option A, Q44):** Both `'MISMATCH'` and `'TAKEN_OVER'` are excluded from `attemptBatchWithRetries` (never retried), roll back the batch transaction on transactional stores (PostgreSQL, `sqlite3`, Cloudflare `durableObject`), leave the stored checkpoint untouched on all stores including Cloudflare `d1`, and return `STOP` cleanly.
  - Core `MessageProcessor` throttles `lock.renew` via `clock.now()` to at most one call per `renewIntervalInMs` (checked on idle polls and via a timer during long-running batches; fallback `100_000` ms when a custom lock omits `renewIntervalInMs`) and stops cleanly if `renew` returns `false`.
  - **Added work on existing operations (per Q14, Q18, Q20, Q31, Q32, Q39, Q41):** Idle PostgreSQL offset processors (and SQLite processors that explicitly opt into `lock: true` or `lock: { ... }`) execute at most one single-row `UPDATE emt_processors` heartbeat per `renewIntervalInMs`; active checkpoint writes check `processor_instance_id` inside the existing `store_processor_checkpoint` query (zero extra round-trips). SQLite processors with `lock` omitted or `false` execute zero lock queries (Q39 Option B, Q41 Option A). `emmett-mongodb` and `emmett-esdb` receive only the required `Checkpointer.reset` method addition (no queue/outbox implementation).

### 2. PostgreSQL Schema, PL/pgSQL vs. Plain SQL & Locking (`emmett-postgresql`)

- **Table Inventory (1 new table + 1 extended existing table — Q13, Q14, Q20, Q33):** By design, Emmett adds **only 1 new table (`emt_queue_messages`)** and **extends 1 existing table (`emt_processors`)**. Competing queues (`type: 'queue'`), append-only streams (`type: 'stream'`), and dead-letter queues (`dlq:*`) all live as partitions/rows inside `emt_queue_messages`, and `type: 'stream'` checkpoints/locks reuse `emt_processors` under `partition = 'emt:queue:<queue_name>'`. There are **no** separate `emt_dead_letters`, `emt_deliveries`, or `emt_outbox` tables.
- **Exact PostgreSQL DDL (Column Tetris `8B -> 4B -> 2B -> 1B -> varlena`, `fillfactor = 80`, `COMPRESSION lz4`, `to_regclass(...) IS NULL` index guards):**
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

  -- Extended existing table (also included idempotently in queue schemaComponent for standalone usage):
  CREATE TABLE IF NOT EXISTS emt_processors_default
      PARTITION OF emt_processors DEFAULT;
  ```
  - All schema-qualified table/function/index references follow Emmett's existing `tableReference(databaseSchemaName, ...)` and `postgreSQLFunctionName(databaseSchemaName, ...)` conventions. `COMPRESSION lz4` is applied on PG 14+ (guarded if server version lacks lz4).
  - Because `seq` is part of `PRIMARY KEY (queue_name, seq)`, operators can optionally sub-partition dedicated queue partitions `BY RANGE (seq)` (for example via `pg_partman` or future retention sweepers) with zero schema changes.
  - Register `emt_queue_messages` (plus `emt_queue_messages_default` and any configured `queues` partitions) and `emt_processors` (plus `emt_processors_default`) as a Dumbo `schemaComponent` (`emt:postgresql:queues`) honoring `autoMigration: 'CreateOrUpdate' | 'EnsureMigrated' | 'None'`.
- **PostgreSQL PL/pgSQL vs. Plain SQL Operation Matrix (Q9, Q13, Q18, Q20, Q34):** Reserve PL/pgSQL strictly for the 3 DDL / existing `emt_processors` functions below; **every hot-path queue, stream, lock-renewal, reset, and stats operation uses plain parameterized single-CTE SQL** (unnamed extended-protocol statements, zero `PREPARE`, zero `SAVEPOINT`, zero session state):

  | Operation | Implementation | Exact behavior & SQL contract |
  | :--- | :--- | :--- |
  | `emt_add_queue_partition(p_queue_name TEXT, p_type TEXT DEFAULT 'queue', p_ordering TEXT DEFAULT 'standard')` | **PL/pgSQL function** (DDL) | First checks `IF EXISTS (SELECT 1 FROM emt_queue_messages_default WHERE queue_name = p_queue_name LIMIT 1) THEN RAISE EXCEPTION ...` (mapped to clear `EmmettError`, never moves or locks rows). Creates leaf partition `emt_queue_messages_<sanitized_name_hash>` `FOR VALUES IN (p_queue_name)` with `fillfactor = 80` (`'queue'`) or `100` (`'stream'`). Creates only policy indexes guarded by `to_regclass(...) IS NULL`: `'queue'+'standard'` → `(queue_name, visible_at, seq) WHERE visible_at IS NOT NULL`; `'queue'+'fifo'` → adds `(queue_name, stream_id, seq) INCLUDE (visible_at) WHERE visible_at IS NOT NULL`; `'stream'` → `(queue_name, transaction_id, seq)`. Invoked by `ensureQueuePartition` and migration `queues` option. |
  | `emt_release_processor_lock` | **PL/pgSQL function** (existing, updated) | Removes dead session-level `PERFORM pg_advisory_unlock(p_lock_key)` and switches `now()` to `clock_timestamp()`. |
  | `store_processor_checkpoint` | **PL/pgSQL function** (existing, updated) | Adds `"processor_instance_id"` (`p_processor_instance_id`) to `INSERT`; switches `now()` to `clock_timestamp()`; adds `AND (p_processor_instance_id = 'emt:unknown' OR "processor_instance_id" = p_processor_instance_id)` to every `UPDATE`; in fallback `SELECT "last_processed_checkpoint", "processor_instance_id"`, checks owner mismatch first (`IF FOUND AND p_processor_instance_id <> 'emt:unknown' AND current_instance_id IS DISTINCT FROM p_processor_instance_id THEN RETURN 4;`) before checking `current_position`. Return codes: `0 = IGNORED`, `1 = OK`, `2 = MISMATCH`, `3 = CURRENT_AHEAD`, `4 = TAKEN_OVER`. |
  | `enqueue` | **Plain SQL** (`unnest`) | `INSERT INTO emt_queue_messages (queue_name, stream_id, message_id, message_kind, message_type, message_schema_version, message_data, message_metadata, created_at, visible_at, receive_count, lease_token) SELECT ... FROM unnest(...) RETURNING seq`. For `type: 'stream'`, binds `visible_at = NULL, receive_count = NULL, lease_token = NULL`; for `type: 'queue'`, binds `visible_at = $now + delay`, `receive_count = 0`, `lease_token = NULL`. |
  | `claim` (`standard` & `fifo`) | **Plain SQL** (single CTE) | See exact SQL templates below. When `maxReceiveCount` is set, runs an atomic CTE first (or in the same transaction) moving expired rows with `receive_count >= maxReceiveCount` into `deadLetterQueue` with `reason = 'max_receive_count_exceeded'` and `processorId = undefined`. |
  | `ack` | **Plain SQL** (`unnest`) | `DELETE FROM emt_queue_messages m USING unnest($2::bigint[], $3::uuid[]) AS v(seq, tok) WHERE m.queue_name = $1 AND m.seq = v.seq AND m.lease_token = v.tok` (returns `rowCount`). |
  | `nack` | **Plain SQL** (`unnest`) | `UPDATE emt_queue_messages m SET visible_at = $now + (v.delay_ms * interval '1 millisecond'), lease_token = NULL FROM unnest($2::bigint[], $3::uuid[], $4::bigint[]) AS v(seq, tok, delay_ms) WHERE m.queue_name = $1 AND m.seq = v.seq AND m.lease_token = v.tok` (returns `rowCount`). |
  | `renewLease` | **Plain SQL** (`unnest`) | `UPDATE emt_queue_messages m SET visible_at = $now + (v.timeout_ms * interval '1 millisecond') FROM unnest($2::bigint[], $3::uuid[], $4::bigint[]) AS v(seq, tok, timeout_ms) WHERE m.queue_name = $1 AND m.seq = v.seq AND m.lease_token = v.tok` (returns `rowCount`). |
  | `peek` / `delete` | **Plain SQL** | `peek`: `SELECT * FROM emt_queue_messages WHERE queue_name = $1 AND ($2::bigint IS NULL OR seq > $2) ORDER BY seq ASC LIMIT $3`. `delete`: `DELETE FROM emt_queue_messages WHERE queue_name = $1 AND seq = ANY($2::bigint[])` (returns `rowCount`). |
  | `move` / `deadLetterMove` | **Plain SQL** (single CTE) | `WITH deleted AS (DELETE FROM emt_queue_messages WHERE queue_name = $1 AND (...) RETURNING *) INSERT INTO emt_queue_messages (...) SELECT $2, stream_id, message_id, message_kind, message_type, message_schema_version, message_data, <merged_metadata>, $now, $now, 0, NULL FROM deleted ORDER BY seq ASC RETURNING seq`. |
  | `readStreamBatch` / `countMessagesBetween` | **Plain SQL** | `readStreamBatch`: `SELECT * FROM emt_queue_messages WHERE queue_name = $1 AND transaction_id < pg_snapshot_xmin(pg_current_snapshot()) AND (transaction_id, seq) > ($2::xid8, $3::bigint) ORDER BY transaction_id ASC, seq ASC LIMIT $4`. `countMessagesBetween`: same predicate with `COUNT(*)` and optional upper bound `(transaction_id, seq) <= ($4::xid8, $5::bigint)` plus `MIN(created_at)` for lag duration. |
  | `getStats` | **Plain SQL** | Single query: `SELECT COUNT(*) FILTER (WHERE visible_at IS NOT NULL AND visible_at <= $now) AS pending_count, COUNT(*) FILTER (WHERE visible_at > $now AND lease_token IS NOT NULL) AS in_flight_count, COALESCE(EXTRACT(EPOCH FROM ($now - MIN(visible_at) FILTER (WHERE visible_at IS NOT NULL AND visible_at <= $now))), 0) AS lag_duration_seconds FROM emt_queue_messages WHERE queue_name = $1`. |
  | `renewProcessorLock` | **Plain SQL** | `UPDATE emt_processors SET last_updated = clock_timestamp() WHERE processor_id = $1 AND partition = $2 AND version = $3 AND processor_instance_id = $4 AND status = 'running'` (returns `rowCount > 0`; if `rowCount === 0` while previously held, records `'taken_over'`). |
  | `resetProcessorCheckpoint` | **Plain SQL** | If `toPosition` is omitted or `'BEGINNING'`: `UPDATE emt_processors SET last_processed_checkpoint = '0000000000000000000', last_processed_transaction_id = '0'::xid8, last_updated = clock_timestamp() WHERE processor_id = $1 AND partition = $2 AND version = $3` (no-op if no row exists; preserves `processor_instance_id` so any live running processor gets `'MISMATCH'`, not `'TAKEN_OVER'`). If `toPosition` is explicit: `INSERT INTO emt_processors (...) VALUES (..., $toPosition, $parsedTxId, 'stopped', 'emt:unknown', ...) ON CONFLICT (processor_id, partition, version) DO UPDATE SET last_processed_checkpoint = EXCLUDED.last_processed_checkpoint, last_processed_transaction_id = EXCLUDED.last_processed_transaction_id, last_updated = clock_timestamp()` (also preserving `processor_instance_id` & `status` on conflict). |

- **Exact PostgreSQL `claim` SQL Templates (`$now` = `clock_timestamp()` by default, or bound `new Date(clock.now())` when a custom `clock` is injected in tests):**
  ```sql
  -- Standard competing claim (claimMode: 'competing'; omit FOR UPDATE SKIP LOCKED for 'none';
  -- for 'exclusive', check pg_try_advisory_xact_lock(hashtext(schema || ':queue:' || $1)) first inside tx)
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
      WHERE m.queue_name = $1 AND m.seq = c.seq
      RETURNING m.*
  )
  SELECT * FROM claimed ORDER BY seq ASC;

  -- Per-stream FIFO claim (evaluates head-of-line DISTINCT ON before visible_at <= $now)
  WITH heads AS (
      SELECT DISTINCT ON (stream_id) seq, stream_id, visible_at
      FROM emt_queue_messages
      WHERE queue_name = $1
        AND visible_at IS NOT NULL
      ORDER BY stream_id ASC, seq ASC
  ),
  claimable AS MATERIALIZED (
      SELECT m.seq
      FROM heads h
      JOIN emt_queue_messages m ON m.queue_name = $1 AND m.seq = h.seq
      WHERE h.visible_at <= $now
        AND pg_try_advisory_xact_lock(hashtext($schema_and_queue), hashtext(h.stream_id))
      ORDER BY h.visible_at ASC, h.seq ASC
      LIMIT $2
      FOR UPDATE OF m SKIP LOCKED
  ),
  claimed AS (
      UPDATE emt_queue_messages m
      SET visible_at = $now + ($3 * interval '1 millisecond'),
          receive_count = COALESCE(m.receive_count, 0) + 1,
          lease_token = $4::uuid
      FROM claimable c
      WHERE m.queue_name = $1 AND m.seq = c.seq
      RETURNING m.*
  )
  SELECT * FROM claimed ORDER BY seq ASC;
  ```
- **`emt_processors` Scoping & `#474` Lock Key Rule (Q14, Q18, Q20, Q30):** `type: 'stream'` queue consumers store checkpoints in `emt_processors` with `partition = 'emt:queue:<queue_name>'` and unmodified `processor_id` (routing to `emt_processors_default` with zero per-queue DDL). Include `databaseSchemaName` in `toProcessorLockKey` and `toProjectionLockKey` across every caller. Whenever `postgreSQLProcessorLock` is active, pass `processorInstanceId` to `store_processor_checkpoint`; when a custom external `lock.lock` override is provided, pass `unknownTag` to skip instance-ID fencing.

### 3. SQLite, Cloudflare D1 & Durable Objects (`emmett-sqlite`)

- **Table Inventory & Exact SQLite DDL (1 new table + 2 columns on existing `emt_processors` — Q4, Q13, Q14, Q30, Q39):** Same unified single-table design as PostgreSQL (queues, streams, and DLQs share `emt_queue_messages`; `type: 'stream'` checkpoints/locks reuse `emt_processors`). All timestamps are integer Unix milliseconds (`INTEGER`), avoiding 1-second `datetime('now')` ties.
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

  -- Existing emt_processors extended with Unix ms columns (fresh DDL + ALTER TABLE migration):
  ALTER TABLE emt_processors ADD COLUMN created_at INTEGER;
  ALTER TABLE emt_processors ADD COLUMN last_updated INTEGER;
  ```
- **Opt-In `sqliteProcessorLock` & `storeProcessorCheckpoint` Fixes (`#474`, Q30, Q39 Option B, Q41 Option A, Q44):**
  - `SQLiteReactorOptions`, `SQLiteProjectorOptions`, and `SQLiteWorkflowProcessorOptions` accept `lock?: boolean | { lock?: ProcessorLock<SQLiteProcessorHandlerContext<Driver>>; acquisitionPolicy?: LockAcquisitionPolicy; timeoutSeconds?: number }` (via `Omit<..., 'lock'>`). Omitted or `false` executes **0** `sqliteProcessorLock` queries and passes `unknownTag` to `storeProcessorCheckpoint` (skipping instance fencing so restarts never hit false `'TAKEN_OVER'`). `true` or an object without `lock.lock` constructs `sqliteProcessorLock` internally sharing the processor's own `processorId`, `processorInstanceId`, `version`, and `partition`, and passes `processorInstanceId` to `storeProcessorCheckpoint`.
  - `sqliteProcessorLock` single-statement atomic SQL:
    - `tryAcquire`: `INSERT INTO emt_processors (processor_id, partition, version, processor_instance_id, status, last_processed_checkpoint, created_at, last_updated) VALUES (?, ?, ?, ?, 'running', '0000000000000000000', ?, ?) ON CONFLICT (processor_id, partition, version) DO UPDATE SET processor_instance_id = excluded.processor_instance_id, status = 'running', last_updated = excluded.last_updated WHERE emt_processors.processor_instance_id = excluded.processor_instance_id OR emt_processors.processor_instance_id = 'emt:unknown' OR emt_processors.status = 'stopped' OR emt_processors.last_updated IS NULL OR emt_processors.last_updated < ? RETURNING last_processed_checkpoint` (where `?` threshold is `nowMs - timeoutSeconds * 1000`).
    - `renew`: `UPDATE emt_processors SET last_updated = ? WHERE processor_id = ? AND partition = ? AND version = ? AND processor_instance_id = ? AND status = 'running'` (returns `rowCount > 0`).
    - `release`: `UPDATE emt_processors SET status = 'stopped', processor_instance_id = 'emt:unknown', last_updated = ? WHERE processor_id = ? AND partition = ? AND version = ? AND processor_instance_id = ?` (returns `rowCount > 0`).
  - `readProcessorCheckpoint` filters by `AND version = ?` (default `1`), and `sqliteCheckpointer.read` normalizes `'0000000000000000000'` to `null`. `storeProcessorCheckpoint` filters by `AND version = ?`, compares string checkpoints directly without `BigInt(...)`, handles `UniqueConstraintError` when `checkPosition === null` by updating the `'0000000000000000000'` lock placeholder row (fenced by `processor_instance_id` when `!== 'emt:unknown'`), and returns `{ success: false, reason: 'TAKEN_OVER' }` on owner mismatch when `processorInstanceId !== 'emt:unknown'`. `resetProcessorCheckpoint` follows the exact same `'0000000000000000000'` / upsert semantics as PostgreSQL (preserving `processor_instance_id` so live processors get `'MISMATCH'`).
- **SQLite Plain SQL Templates (`FROM json_each(?)` stays <= 100 bound params on D1/DO with zero SQL injection risk):**
  ```sql
  -- Batched enqueue (1 JSON array param -> <= 100 params even for 150+ messages)
  INSERT INTO emt_queue_messages (
      queue_name, stream_id, message_id, message_kind, message_type,
      message_schema_version, message_data, message_metadata,
      created_at, visible_at, receive_count, lease_token
  )
  SELECT
      ?, json_extract(j.value, '$.streamId'), json_extract(j.value, '$.messageId'),
      json_extract(j.value, '$.messageKind'), json_extract(j.value, '$.messageType'),
      json_extract(j.value, '$.schemaVersion'), json_extract(j.value, '$.data'),
      json_extract(j.value, '$.metadata'), ?, json_extract(j.value, '$.visibleAt'),
      json_extract(j.value, '$.receiveCount'), NULL
  FROM json_each(?) AS j
  RETURNING seq;

  -- Standard claim (single atomic statement, no SKIP LOCKED / no writable CTE)
  UPDATE emt_queue_messages
  SET visible_at = ?, receive_count = COALESCE(receive_count, 0) + 1, lease_token = ?
  WHERE seq IN (
      SELECT seq FROM emt_queue_messages
      WHERE queue_name = ? AND visible_at IS NOT NULL AND visible_at <= ?
      ORDER BY visible_at ASC, seq ASC
      LIMIT ?
  )
  RETURNING *;

  -- FIFO claim (ROW_NUMBER() head-of-line evaluated before visible_at <= now)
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

  -- ack / nack / renewLease / delete: pack items into 1 JSON parameter unpacked via json_each(?)
  -- Example ack:
  DELETE FROM emt_queue_messages
  WHERE queue_name = ?
    AND EXISTS (
      SELECT 1 FROM json_each(?) AS j
      WHERE emt_queue_messages.seq = json_extract(j.value, '$.seq')
        AND emt_queue_messages.lease_token = json_extract(j.value, '$.leaseToken')
    );

  -- getStats (single query; lag in seconds = (nowMs - MIN(visible_at)) / 1000.0):
  SELECT
      SUM(CASE WHEN visible_at IS NOT NULL AND visible_at <= ? THEN 1 ELSE 0 END) AS pending_count,
      SUM(CASE WHEN visible_at > ? AND lease_token IS NOT NULL THEN 1 ELSE 0 END) AS in_flight_count,
      MIN(CASE WHEN visible_at IS NOT NULL AND visible_at <= ? THEN visible_at END) AS oldest_visible_at
  FROM emt_queue_messages
  WHERE queue_name = ?;

  -- sqlite3 WAL idle probe (wasEmpty read-only SELECT before BEGIN IMMEDIATE):
  SELECT 1 FROM emt_queue_messages
  WHERE queue_name = ? AND visible_at IS NOT NULL AND visible_at <= ?
  LIMIT 1;
  ```
  - SQLite `appendToStream` `buildMessageInsertQuery` also switches to `INSERT INTO emt_messages (...) SELECT ... FROM json_each(?) RETURNING CAST(global_position AS VARCHAR) AS global_position` (reading pre-computed absolute `streamPosition` without double-adding `expectedStreamVersion`), removing D1's 9-event raw-parameter ceiling with zero SQL injection risk.
- **Exact Cloudflare D1 Session + `execute.batchCommand` Atomic Layouts (`supportsTransactions = false`, Q16, Q22, Q44, Q45):** On D1, Dumbo uses D1's session + `execute.batchCommand` so every multi-statement Emmett write executes atomically in one SQLite transaction inside D1:
  1. **`appendToStream` + `forwardToQueue`:** `[streamSQL, insertEventsJsonEachSQL, ...hookPrepareBatchStatements]` executed via `execute.batchCommand(..., { assertChanges: true })` (computing absolute `streamPosition` before calling `prepareBatchStatements`, omitting any hook whose `filter` excludes all events so `assertChanges` never sees a 0-row insert, skipping re-running `onBeforeCommit` for hooks that contributed batch statements, and passing `RETURNING seq` result slices back to `forwardToQueue` for `publishAfterCommit` batch deletion).
  2. **`queue.move` / DLQ move / `maxReceiveCount` move:** `[INSERT INTO emt_queue_messages (...) SELECT ... FROM emt_queue_messages WHERE queue_name = ? AND ... RETURNING seq, DELETE FROM emt_queue_messages WHERE queue_name = ? AND ...]` in one `execute.batchCommand` call.
  3. **Offset DLQ enqueue + `emt_processors` checkpoint advance:** `[...extraStatements (DLQ INSERT via json_each(?)), storeCheckpointSQL]` in one `execute.batchCommand` call (exposed via optional `extraStatements?: SQL[]` on SQLite `storeProcessorCheckpoint` / `sqliteCheckpointer.store`).
  - Interactive multi-statement rollback of prior user-handler SQL statements applies to PostgreSQL, `sqlite3`, and Cloudflare `durableObject`; on D1, `'MISMATCH'` and `'TAKEN_OVER'` still refuse checkpoint updates and stop the processor.
- **`sqlite3` WAL & Cloudflare Durable Objects:** On `sqlite3` WAL, all writes execute via `BEGIN IMMEDIATE` on Dumbo's serialized writer pool, and `sqliteQueueConsumer` runs the read-only `wasEmpty` probe above before opening a write transaction on consecutive empty polls. On Cloudflare `durableObject`, `onScheduleAlarm?: (at: Date) => Promise<void>` is invoked on `enqueue`, `nack`, and at the end of `drain()` whenever pending work has an earliest `visible_at`.

### 4. Telemetry & Observability (Q20, Q38, Q42)

- Register all new span, metric, and attribute constants in `EmmettSpans`, `EmmettMetrics`, and `EmmettAttributes`, strictly following Emmett's telemetry naming rules (`emmett.` prefix, lowercase `snake_case`, object-before-property, every operation metric starting with its span's operation name, no name-as-namespace collisions, units in the unit field, Almanac's `MessagingAttributes` strictly on messaging-kind spans and repeated in `emmett.` attributes, never logging span start, normal completion, or operation outcomes):
  - **Consumer trace hierarchy (matching existing `MessageConsumer`):** `emmett.consumer.poll` / `emmett.queue.claim` → `emmett.consumer.deliver` → `emmett.processor.handle {processor id}` (batch) → `emmett.processor.message.handle {message type}` (message) → `emmett.queue.ack` / `emmett.queue.nack` / `emmett.processor.dead_letter.enqueue`.
  - **Spans (`EmmettSpans`) & conventional `MessagingAttributes`:**
    - `emmett.queue.enqueue` (`INTERNAL`, zero `messaging.*` attributes; mirrors `emmett.stream.append`).
    - `emmett.queue.message.enqueue {message type}` (`requiresTarget: true`, `kind: 'producer'`, optional via `spanPerAppendedMessage`, mirrors `emmett.stream.message.append`): emits `messaging.system.name = 'emmett'`, `messaging.operation.name = 'enqueue'`, `messaging.operation.type = 'create'`, `messaging.destination.name = destinationName` (`queueName`, or `${schema}.${queueName}` when a PostgreSQL schema is configured), `messaging.message.id`, and `messaging.message.conversation_id` (when `correlationId` is present), repeating values in `emmett.queue.name`, `emmett.message.id`, `emmett.message.type`, and `emmett.message.correlation_id`. When forwarding from `emt_messages` via `forwardToQueue`, preserves each message's existing creation trace context unchanged.
    - `emmett.queue.claim` (`kind: 'client'`): emits `messaging.system.name = 'emmett'`, `messaging.operation.name = 'claim'`, `messaging.operation.type = 'receive'`, `messaging.destination.name = destinationName`, `messaging.batch.message_count`, and `messaging.client.id` (when invoked by a consumer, matching `emmett.consumer.id`), alongside `emmett.queue.name`, `emmett.queue.type`, `emmett.queue.ordering`, `emmett.queue.claim.mode`, and `emmett.queue.claim.message.count`.
    - `emmett.queue.ack` (`kind: 'client'`) and `emmett.queue.nack` (`kind: 'client'`): emit `messaging.system.name = 'emmett'`, `messaging.operation.name = 'ack' | 'nack'`, `messaging.operation.type = 'settle'`, `messaging.destination.name = destinationName`, `messaging.batch.message_count`, and `messaging.client.id` (when invoked by a consumer, matching `emmett.consumer.id`), alongside `emmett.queue.name` and `emmett.queue.ack.message.count` / `emmett.queue.nack.message.count`.
    - `emmett.queue.lease.renew` (`INTERNAL`), `emmett.queue.peek` (`INTERNAL`), `emmett.queue.delete` (`INTERNAL`), `emmett.queue.move` (`INTERNAL`), `emmett.queue.dead_letter.move` (`INTERNAL`), `emmett.processor.lock.renew` (`INTERNAL`), `emmett.processor.dead_letter.enqueue` (`INTERNAL`), and `emmett.processor.checkpoint.reset` (`INTERNAL`) carry zero `messaging.*` attributes.
    - Existing `CONSUMER` spans (`emmett.processor.handle {processor id}`, `emmett.processor.message.handle {message type}`): `QueueConsumer` passes `messageSource: { name: destinationName, partition }` (setting `partition = 'emt:queue:' + queueName` on `type: 'stream'` queues) so `processorCollector` automatically emits `messaging.system.name = 'emmett'`, `messaging.operation.name = 'handle'`, `messaging.operation.type = 'process'`, `messaging.destination.name`, `messaging.destination.partition.id` (when set), `messaging.consumer.group.name` (`processorId`), `messaging.batch.message_count`, `messaging.message.id`, and `messaging.message.conversation_id`, linking back to each message's creation context.
  - **Metrics (`EmmettMetrics`):**
    - Duration histograms (unit `s`): `emmett.queue.enqueue.duration`, `emmett.queue.claim.duration`, `emmett.queue.ack.duration`, `emmett.queue.nack.duration`, `emmett.queue.lease.renew.duration`, `emmett.queue.move.duration`.
    - Message counters (unit `{message}`): `emmett.queue.enqueue.messages`, `emmett.queue.claim.messages`, `emmett.queue.ack.messages`, `emmett.queue.nack.messages`, `emmett.queue.move.messages`, `emmett.queue.dead_letter.move.messages`, `emmett.processor.dead_letter.enqueue.messages`.
    - Batch-size histograms (unit `{message}`, matching `emmett.stream.append.message.count`): `emmett.queue.enqueue.message.count`, `emmett.queue.claim.message.count`.
    - Observable queue depth and lag gauges (`emmett.queue.pending.count` (`{message}`), `emmett.queue.in_flight.count` (`{message}`), `emmett.queue.lag.duration` (`s`)): owned and registered strictly by `type: 'queue'` `QueueConsumer` on `start()` and removed on `stop()`/`close()` for its single `queueName`, sharing one `queue.getStats(queueName)` query per metric collection cycle (matching `MessageConsumer.observeLag()`, with zero hot-path queries on `enqueue`/`claim`/`ack`/`nack`), labelled `emmett.queue.name`. Exact row predicates: `pending.count` counts ready rows (`visible_at IS NOT NULL AND visible_at <= now`); `in_flight.count` counts actively leased rows only (`visible_at > now AND lease_token IS NOT NULL`, excluding future-delayed and nacked rows); `lag.duration` reports `now - MIN(visible_at)` in seconds over ready rows (`0` when `pending.count === 0`). `type: 'stream'` `QueueConsumer` does not register these three `emmett.queue.*` gauges (0 `getStats` calls); instead `createStreamMessageSource` provides `countMessagesBetween` so `MessageConsumer` emits `emmett.processor.lag.count` (`{message}`) and `emmett.processor.lag.duration` (`s`) labelled `emmett.processor.id`.
  - **Attributes (`EmmettAttributes`):** `emmett.queue.name`, `emmett.queue.type`, `emmett.queue.ordering`, `emmett.queue.claim.mode`, `emmett.queue.enqueue.message.count`, `emmett.queue.claim.message.count`, `emmett.queue.ack.message.count`, `emmett.queue.nack.message.count`, `emmett.queue.move.message.count`, `emmett.queue.lease.renew.message.count`, `emmett.queue.lease.renew.result` (`'renewed' | 'partial' | 'expired'`), `emmett.processor.lock.renew.result` (`'renewed' | 'taken_over' | 'not_held'`), `emmett.processor.dead_letter.reason`, `emmett.processor.dead_letter.queue`.
  - **Logs:** Emit `error` logs strictly for `*.exception` failures (`emmett.processor.lock.renew.exception`, `emmett.processor.dead_letter.enqueue.exception`, `emmett.queue.claim.exception`, `emmett.queue.lease.renew.exception`). Never emit a log for span start, normal completion, or operation outcomes (such as `'taken_over'` on `ProcessorLock.renew`, which is recorded solely on `emmett.processor.lock.renew.result`).
  - **Trace propagation:** Preserve each message's creation trace context in `message_metadata` across queue storage so consumer and forwarder spans link cleanly to creation context (`links` by default, or `propagate` when configured).

## Testing Decisions

- **What makes a good test:** Tests assert observable behavior through public APIs (`enqueue`, `appendToStream`, `drain`, `start`, `stop`, `close`, `claim`, `ack`, `nack`, `renewLease`, `peek`, `delete`, `move`, `resetCheckpoint`, `Checkpointer.reset`, `ProcessorLock.renew`, `ObservabilitySpec`) with concrete values rather than testing private helpers or internal SQL strings (except targeted PostgreSQL `EXPLAIN` plan checks confirming index usage, matching Emmett's existing poll-index tests). Type-level assertions using Vitest's `expectTypeOf` / `// @ts-expect-error` inside `*.unit.spec.ts` verify that `PARTIAL` is accepted on `QueueBatchMessageHandlerResult` and rejected on offset `BatchMessageHandlerResult`, and that `context.lease` does not exist on `QueueConsumer` handlers.
- **Testing seams (Q20):**
  1. **`emmett` unit seam:** `getInMemoryMessageQueue`, `inMemoryQueueConsumer`, `reactor` / `projector` / `workflowProcessor` (including opt-in dead-lettering with `afterAttempts`, `Checkpointer.reset` with live `'MISMATCH'` stop, `autoRenewLease` with `maxLeaseDurationInMs`, and `ProcessorLock.renew`), `EventStore` hooks (`onBeforeCommit`, `onAfterCommit`, hook arrays, `forwardToQueue`), and Almanac's `ObservabilitySpec.for({ naming: EmmettTelemetryNaming })` including observable queue gauge collection.
  2. **`emmett-postgresql` integration seam (Testcontainers):** Public `getPostgreSQLMessageQueue`, `postgreSQLQueueConsumer`, `getPostgreSQLEventStore` (`forwardToQueue`), and `postgreSQLEventStoreConsumer` against real PostgreSQL — including parallel `drain()`, `EXPLAIN` index checks, DML-only database role checks (`autoMigration: 'None'`), declarative migration `queues` and imperative `ensureQueuePartition` fail-fast checks, Dumbo migration snapshot tests, and `#474` multi-replica lock takeover/fencing tests.
  3. **`emmett-sqlite` integration seam (all 3 drivers):** Public `getSQLiteMessageQueue`, `sqliteQueueConsumer`, `getSQLiteEventStore` (`forwardToQueue`), and `sqliteEventStoreConsumer` running across the existing `sqlite3` (WAL), `d1`, and `durableObject` test suites — explicitly verifying D1 single-`DB.batch` atomicity and 100-parameter `json_each` batching, `AUTOINCREMENT` ID non-reuse after empty drains, `wasEmpty` idle read probes, DO `onScheduleAlarm` callbacks on `enqueue`/`nack`/`drain`, opt-in `sqliteProcessorLock` fencing, and zero lock writes when `lock` is omitted.
  4. **Checkpointer reset coverage (`emmett-mongodb` & `emmett-esdb`):** Add targeted `Checkpointer.reset` integration tests to the existing MongoDB and EventStoreDB checkpointer suites to verify the required `Checkpointer.reset` contract across all stores.
  5. **Deterministic clock seam:** Reuse Emmett's existing `clock?: Clock` (`{ now(): number }`) across InMemory, SQLite, and PostgreSQL queues (PostgreSQL defaults to `clock_timestamp()` in SQL when no custom `clock` is injected, and binds `new Date(clock.now())` when a custom `clock` is injected in tests) so lease timeouts, `autoRenewLease` intervals and `maxLeaseDurationInMs` caps, grace periods, `nackBackoff` delays, idle poll backoff, queue lag gauges, and `#474` throttled heartbeats test deterministically without wall-clock sleeps.
- **Prior art in the codebase:** Follow Emmett's existing consumers, processors, and event store test conventions — mirroring the PostgreSQL processor lock tests, processor transaction rollback/retry tests, poll index `EXPLAIN` tests, DML-only database role tests, Dumbo migration tests, Almanac observability naming tests, and the mirrored `sqlite3` / `d1` / `durableObject` event store and consumer integration suites.

## Out of Scope

Explicitly deferred to follow-up specifications by the user (Q4, Q14, Q18, Q19, Q33):

- **MongoDB (`emmett-mongodb`) and EventStoreDB / KurrentDB (`emmett-esdb`)** queue/outbox implementations (only the required `Checkpointer.reset` interface method is added to their checkpointers per Q31).
- **Automated retention partition rotation & `DROP PARTITION` sweeper** (including optional `pg_partman` integration helpers and SQLite automated retention pruning / `VACUUM INTO` maintenance daemon) for `type: 'stream'` queues (`PRIMARY KEY (queue_name, seq)` keeps `emt_queue_messages` ready for `RANGE (seq)` sub-partitioning without schema changes).
- **RabbitMQ-style Exchanges, Bindings, and topic routing tables**, plus dedicated SQS / RabbitMQ / Kafka API shims.
- **NATS-style expected-offset optimistic concurrency control** (`emt_queue_heads`, `expectedLastSeq` / `expectedLastStreamSeq` / `expectedLastMessageId` — purely additive later).
- **Concrete external broker SDK packages** (such as `@event-driven-io/emmett-sqs`, `@event-driven-io/emmett-rabbitmq`, or Kafka drivers).
- **Optional PostgreSQL `LISTEN/NOTIFY` wakeup channel** on dedicated non-pooled connections.
- **Advanced resiliency & automated maintenance** (circuit breakers, automated `REINDEX INDEX CONCURRENTLY` bloat recovery, `xmin_horizon` watchdog).
- **Strict whole-queue FIFO (`ordering: 'strict_fifo'`)** and **block-stream-on-dead-letter** FIFO mode (Q18, Q19).

## Further Notes

- Full decision log and architecture synthesis: [Q&A Log](qa.md) and [Architecture Analysis](architecture-analysis.md).
- Emmett codebase, issue, and PR research: [Emmett Internals](research-emmett-internals/findings.md), [Consumers, Processors & Types](research-consumers-processors-types/findings.md), [RDS Proxy, Locks & Rebuilding](research-emmett-rds-proxy-and-rebuilding/findings.md), and [PR #332 Outbox PoC](research-pr332-outbox-poc/findings.md).
- Primary-source database and production engine audits (13 engines, raw third-party source copies removed per Q20 while keeping direct GitHub links): [PostgreSQL Design Rules & Column Tetris](research-pg-design-rules/notes.md), [PostgreSQL Queues & Outbox Overview](research-pg-queues-outbox/findings.md), [PG/SQLite Streams & Kafka-on-DB Overview](research-pg-kafka-and-nats-streams/findings.md), [Audit: PG & SQLite Queues (`pgmq`, `pg-boss`, `Graphile Worker`, `River`)](research-source-code-audit/audit-pg-queues/findings.md), [Audit: Outbox & Dual Queues (`Solid Queue`, `Wolverine`, `Watermill SQL`, `Liteque`)](research-source-code-audit/audit-outbox-and-dual-queues/findings.md), [Audit: Kafka-on-DB & Log Engines (`pg_broker`, `Tansu`, `PGQ`, `Kafgres`, `Sequin`)](research-source-code-audit/audit-kafka-on-db-and-logs/findings.md), and [Production Performance Case Studies](research-performance-case-studies/findings.md).
- Earlier specification review logs: [Spec r1 Review](reviews/20261212T214532_spec_r1_review.md) and [Spec r2 Review](reviews/20261212T224806_spec_r2_review.md).
- All SQL operations on hot queue paths avoid PostgreSQL connection-pinning triggers (`pg_advisory_lock*`, `LISTEN`, `SET`/`set_config`, named `PREPARE`, temporary tables, `SAVEPOINT`s, and explicit `nextval()`/`setval()`), ensuring compatibility with direct PostgreSQL, PgBouncer transaction pooling, and AWS RDS Proxy.
