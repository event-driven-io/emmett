# Production PostgreSQL Transactional Outbox, Message Queues & Multi-Store Feasibility

This report synthesizes production architectures, PostgreSQL storage-engine internals, concurrency pitfalls, SQS/SNS semantics, and multi-store feasibility (SQLite, MongoDB, EventStoreDB/KurrentDB) to inform Emmett's transactional outbox and message queue design.

---

## 1. Production Tools & Implementations Survey

### Summary Comparison Matrix

| Tool / System | Primary Mechanism | Concurrency / Claiming | Queue Isolation / Partitioning | Ordering / FIFO Grouping | Cleanup / Bloat Mitigation |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Wolverine** (.NET + Marten) | Durable outbox/inbox tables (`wolverine_outgoing_envelopes`, `wolverine_incoming_envelopes`) | Node ownership leasing (`owner_id`) + PG session advisory locks for leadership/recovery (not raw `SKIP LOCKED` per row) | Shared envelope tables per schema; Marten batches domain + outbox SQL in one tx | Ordered per destination/agent; inbox idempotency | Durability agent executes chunked batch `DELETE`s |
| **pgbus** (`zoolutions/pgbus`, `qor5/go-bus`, `kolesnikovde/pg-bus`) | `zoolutions/pgbus`: built on **PGMQ**; `qor5/go-bus`: SQL pub/sub with NATS wildcards (`*`, `>`); `kolesnikovde/pg-bus`: `LISTEN/NOTIFY` multiplexer | PGMQ `SKIP LOCKED` (`zoolutions/pgbus`) or SQL polling (`qor5/go-bus`) | Inherits per-queue tables from PGMQ (`zoolutions/pgbus`) | Inherits PGMQ FIFO groups (`zoolutions/pgbus`) | PGMQ `delete`/`archive` + DLQ |
| **pg-boss** (Node.js v10/v11) | Job table (`pgboss.job`) | `FOR UPDATE SKIP LOCKED` | v10+: declarative `PARTITION BY LIST` per queue (`partition: true`) | `singleton_key` + partial unique indexes (`singleton`, `short`, `stately`, `exclusive`, `key_strict_fifo`) | v11 removed `pgboss.archive`; keeps completed rows in `pgboss.job` until `deleteAfterSeconds` batch purge |
| **pgmq** (Tembo PG Extension) | Dedicated table per queue (`pgmq.q_<name>`) + archive (`pgmq.a_<name>`) | `FOR UPDATE SKIP LOCKED` + visibility timeout (`vt`) | Separate table per queue; optional `pg_partman` range partitioning by `msg_id` or `enqueued_at` | `x-pgmq-group` JSONB header + GIN index; `read_grouped`, `read_grouped_rr`, `read_grouped_head` with head-of-line blocking | `pgmq.delete` / `pgmq.archive` + optional `pg_partman` partition drops |
| **Graphile Worker** (Node.js / Rust) | Private schema (`graphile_worker._private_jobs`) + `job_queues` lock table | `FOR UPDATE SKIP LOCKED` + `LISTEN/NOTIFY` (<3ms wakeup) + batch claiming/completion | Single jobs table; named queues tracked in `job_queues` | Serial execution (concurrency 1) per `queue_name` via `job_queues` row locking | Deletes completed jobs immediately (or batch completes with lease validation) |
| **River** (Go / Postgres) | `river_job` table (`available`, `running`, `completed`, `discarded`, `scheduled`, `cancelled`) | `FOR UPDATE SKIP LOCKED` + `InsertTx` transactional enqueue | Single table indexed by `(state, queue, priority, scheduled_at, id)` | Unique jobs by args/kind/period/queue/state via unique index/constraints | Elected leader runs batched `JobDeleteMany` maintenance; relies on PG 12+ `REINDEX CONCURRENTLY` & PG 13+ B-tree dedup |
| **MassTransit** (.NET / EF Core PG) | `OutboxState`, `OutboxMessage`, `InboxState` | `FOR UPDATE SKIP LOCKED` on `OutboxState` (locks one outbox row per delivery cycle) | Shared tables; parallel delivery across distinct `OutboxId`s | Strict dispatch order per outbox via bigint `SequenceNumber` & `LastSequenceNumber` | Periodic background sweep deletes delivered `OutboxMessage` and expired `InboxState` rows |
| **PGQ (Skytools) / PgQue** | Append-only log with **3 rotating child tables** + independent consumer cursors | No row locking on events; consumers read immutable batches by `(tick, txid)` snapshot | 3 child tables per queue | Strictly ordered log; fan-out on read via independent consumer cursors | **`TRUNCATE`** drained child table once all consumers pass it (**zero dead tuples**, zero autovacuum) |
| **Hatchet** (Go / Postgres) | Durable DAG workflow & fair-queue engine on PG | Partitioned task/event tables + fair multi-tenant scheduling | Range partitioning for execution logs; hash partitioning for task events | Group-based round-robin & deterministic concurrency/rate-limit keys | Partition rotation + separation of hot queue state from historical monitoring tables |

### Key Implementation Takeaways

1. **Wolverine + Marten ([wolverinefx.net](https://wolverinefx.net/documentation/persistence/postgresql.html)):** Instead of having every worker contend via `SKIP LOCKED` on individual rows, Wolverine assigns numeric node IDs and stamps `owner_id` on batches in `wolverine_outgoing_envelopes` and `wolverine_incoming_envelopes` (`owner_id = 0` means unassigned/orphaned). A cluster durability agent coordinates leadership and dead-node sweeps using PostgreSQL session-scoped advisory locks, which automatically release if a node crashes. Marten batches domain document/event SQL with the outbox inserts in a single round-trip transaction.
2. **pg-boss v10/v11 ([pgboss.io](https://pg-boss.io/), [github.com/timgit/pg-boss](https://github.com/timgit/pg-boss)):** Two major lessons from production evolution: first, v10 added declarative list partitioning per queue (`{ partition: true }`) specifically to eliminate the "noisy neighbor" index bloat problem where one high-volume queue degrades every other queue in a shared table; second, v11 **removed the separate `pgboss.archive` table** because copying rows between tables doubled write/WAL amplification—completed jobs now stay in their queue partition until `deleteAfterSeconds` expiration. Its `key_strict_fifo` policy uses PostgreSQL partial unique indexes on `(name, singleton_key)` scoped to active/retry/failed states, though high-concurrency batch fetches require careful handling of `23505` unique violations.
3. **pgmq ([github.com/pgmq/pgmq](https://github.com/pgmq/pgmq)):** Models AWS SQS directly inside PostgreSQL with `vt` (visibility timeout), `read_ct`, `delete`, and `archive`. Each queue is its own physical table (`pgmq.q_<name>`), and optional `pg_partman` integration drops old partitions for bounded retention. Its FIFO message group support uses the `x-pgmq-group` JSONB header backed by a GIN expression index (`create_fifo_index`) and three distinct read strategies (`read_grouped` for SQS-style greedy batching, `read_grouped_rr` for fair multi-tenant interleaving, and `read_grouped_head` for 1-message-per-group parallelism).
4. **Graphile Worker ([worker.graphile.org](https://worker.graphile.org/), [db-schema](https://worker.graphile.org/docs/db-schema)):** Demonstrates both the power and limits of `LISTEN/NOTIFY` and relational queue-locking. Trigger-fired `pg_notify` brings idle wakeup latency below 3 ms, but requires a dedicated non-pooled connection (incompatible with PgBouncer transaction pooling). Its `job_queues` table enforces strict serial execution per `queue_name`, and its own docs explicitly warn against high-cardinality dynamic `queue_name` values (like per-request UUIDs) because they bloat `job_queues` and cause lock/index contention.
5. **River ([riverqueue.com/docs/transactional-enqueueing](https://riverqueue.com/docs/transactional-enqueueing), [brandur.org](https://brandur.org/postgres-queues)):** Co-created by Brandur Leach—who authored the canonical 2015 warning *Postgres Job Queues & Failure By MVCC*. River exists specifically because PostgreSQL 9.5+ (`SKIP LOCKED`), 12+ (`REINDEX CONCURRENTLY`), and 13+ (B-tree deduplication) mitigated the worst historical index-bloat cliffs, provided transactions stay ruthlessly short and completed jobs are purged in controlled batches (`JobDeleteMany`).
6. **MassTransit ([masstransit.io](https://masstransit.io/)):** Solves strict transactional outbox ordering while still scaling out horizontally by locking **one `OutboxState` row** via `FOR UPDATE SKIP LOCKED` rather than individual messages, then streaming that outbox's `OutboxMessage` rows strictly in `SequenceNumber` order and advancing `LastSequenceNumber`. Under high contention and strict isolation levels, PostgreSQL MVCC raises `40001` serialization failures that MassTransit handles via retry loops.
7. **PGQ (Skytools) & PgQue ([pgque.dev](https://pgque.dev/)):** The only pure-PostgreSQL design that achieves **zero dead tuples** on the hot path. Producers are strictly `INSERT`-only into the active child table of a 3-table ring. Consumers track independent cursors (fan-out on read). Once all consumers advance past a rotated child table, maintenance executes `TRUNCATE` instead of `DELETE`. In benchmarks under a held `xmin` horizon (where `SKIP LOCKED` queues suffer severe bloat and CPU spikes to 50–90%), append-only `TRUNCATE` rotation keeps CPU flat (~14%).

---

## 2. Deep Dive: Transaction IDs (XID), Subtransactions & MVCC Visibility

### 2.1 XID Consumption & Wraparound Risk

Every PostgreSQL transaction that writes data (or explicitly calls `pg_current_xact_id()`) consumes a 32-bit Transaction ID (`xid`). PostgreSQL compares XIDs modulo $2^{32}$, giving a ~2 billion transaction visibility window ([PostgreSQL Routine Vacuuming](https://www.postgresql.org/docs/current/routine-vacuuming.html)).

- **Anti-Wraparound Vacuum Trigger:** When any table's `age(relfrozenxid)` reaches `autovacuum_freeze_max_age` (default: **200 million**), PostgreSQL launches an aggressive anti-wraparound `VACUUM` that cannot be cancelled by normal autovacuum throttling. At ~2.1 billion, PostgreSQL halts all writes cluster-wide to prevent data corruption.
- **High-Churn Queue Multiplier:** A classic `INSERT` $\rightarrow$ `UPDATE vt` (claim) $\rightarrow$ `DELETE` (ack) lifecycle burns **2 to 3 top-level XIDs per message** (3 if enqueue, claim, and ack run in separate transactions; 2 if the enqueue shares the business transaction; more on retries/lease extensions). At 5,000 messages/second, a queue alone burns **~10,000–15,000 XIDs/sec (~860M–1.3B XIDs/day)**, hitting `autovacuum_freeze_max_age` every 4–6 hours.
- **Cluster-Wide Blast Radius:** Even if the queue lives in a separate table, XID age is **cluster-wide**. High XID burn from a busy queue forces frequent anti-wraparound `VACUUM (to prevent wraparound)` scans across *all* other tables—including huge historical partitions of `emt_messages` unless their pages are already marked all-frozen in the visibility map.
- **Read-Only XID Trap:** Never call `pg_current_xact_id()` in read-only polling transactions—it forces PostgreSQL to assign and burn a real XID even if zero rows are written. Use `pg_current_xact_id_if_assigned()` on read paths, or omit it entirely during read-only polls.

### 2.2 Subtransactions (`PGPROC_MAX_CACHED_SUBXIDS = 64`) & MultiXact Contention

- **Subtransaction Overflow:** Every explicit `SAVEPOINT` or PL/pgSQL `BEGIN ... EXCEPTION` block allocates a subtransaction XID (subxid). Each PostgreSQL backend caches at most **64 subxids** in shared memory (`PGPROC_MAX_CACHED_SUBXIDS`). If a single transaction exceeds 64 subtransactions (for example, processing a batch of 100 messages inside one transaction with per-message `SAVEPOINT` / `EXCEPTION` blocks), the snapshot becomes **suboverflowed**. Every concurrent session evaluating MVCC visibility must then hit `pg_subtrans`, contending on global `SubtransSLRU` / `SubtransControlLock` lightweight locks and causing 50x–100x latency spikes. **Design rule:** Never wrap per-message queue dispatch or batch retry loops inside `SAVEPOINT` or PL/pgSQL `EXCEPTION` blocks within a single transaction.
- **MultiXact (`MXID`) Churn:** Concurrent `FOR UPDATE` / `FOR SHARE` row locks and heavy foreign-key checks generate MultiXact IDs (`pg_multixact`). High-frequency row locking on hot rows (or foreign keys from a high-churn queue table into `emt_streams` or a parent group table) can trigger `MultiXactOffsetSLRU` / `MultiXactMemberSLRU` contention and `datminmxid` wraparound. **Design rule:** Avoid foreign keys from high-churn queue tables to parent tables, and minimize repeated row-level locks on the same parent row.

### 2.3 `xid8`, `pg_snapshot_xmin()` & Uncommitted Transaction Gaps

As documented by Oskar Dudycz ([event-driven.io](https://event-driven.io)) and already implemented in Emmett's `emt_messages` (`readMessagesBatch.ts`), PostgreSQL sequences (`nextval()`) are non-transactional and allocate values *before* commit. Concurrent `Tx A` (seq `100`) and `Tx B` (seq `101`) can commit out of order (`101` before `100`). A cursor-based poller using `WHERE global_position > last_pos` would observe `101`, advance its checkpoint, and permanently skip `100`.

- **Offset/Log-Based Solution (`xid8` + `pg_snapshot_xmin`):** Storing `transaction_id xid8 NOT NULL DEFAULT pg_current_xact_id()` and polling with `WHERE transaction_id < pg_snapshot_xmin(pg_current_snapshot()) ORDER BY transaction_id, global_position` guarantees zero missed transactions because every transaction older than `xmin` has either committed or aborted.
- **Critical Trade-Off of `pg_snapshot_xmin`:** `pg_snapshot_xmin(pg_current_snapshot())` reflects the oldest active transaction **cluster-wide**—including unrelated reporting queries, long-running migrations, or `idle in transaction` connections. A single 10-minute analytical query freezes `xmin` and **completely stalls all offset-based outbox consumers** until that transaction closes.
- **Why Queue-Based (`SKIP LOCKED`) Delivery Avoids the `xmin` Stall (for Visibility):** In a competing-consumer queue (where claimed rows are mutated/deleted rather than scanned via a monotonic cursor), workers run under `READ COMMITTED` and simply claim whatever rows are already committed and visible. If `Tx A` (seq `100`) is uncommitted while `Tx B` (seq `101`) commits, a worker immediately claims `101`; when `Tx A` later commits, `100` becomes visible and the next poll claims it—no message is ever skipped, and unrelated long-running transactions do **not** stall delivery latency. *(However, long-running transactions still block `VACUUM` from reclaiming dead tuples on the queue table—see Section 3.)*

---

## 3. VACUUM, Dead Tuples, Bloat, HOT Updates, IOPS & WAL: Architecture Comparison

### 3.1 PostgreSQL Storage Mechanics for High-Churn Queues

- **MVCC Write Amplification:** Under MVCC, `UPDATE` writes a new tuple version and marks the old tuple dead; `DELETE` marks the tuple dead without returning disk space to the OS. Every non-HOT update must also insert new entries into **every** B-tree index on the table, multiplying WAL volume and causing B-tree fragmentation/bloat.
- **HOT (Heap-Only Tuple) Updates:** PostgreSQL skips all index updates during an `UPDATE` if and only if (1) **no indexed column is modified** and (2) **the new tuple version fits on the same 8 KB heap page**. Setting `fillfactor = 70` to `85` (instead of the default `100`) reserves free space on every page to keep status/lease updates HOT-eligible. **Crucial caveat for queues:** If `vt` (visibility timeout) or `status` is indexed (as required for fast `WHERE vt <= now()` scans), updating `vt` or `status` **cannot be a HOT update** unless it falls outside the index or uses a partial index carefully (note: modifying a column referenced in a partial index predicate *still* disables HOT if it changes index membership, e.g., `'pending'` $\rightarrow$ `'processing'`).
- **Held `xmin` Death Spiral (Brandur Leach):** Any long-running transaction, `idle in transaction` session, lagging logical replication slot, or physical replica with `hot_standby_feedback = on` pins the global vacuum horizon. Dead tuples accumulate on hot queue pages, B-tree scans slow down, workers take longer to claim jobs, queue depth grows, and CPU/IOPS spiral to 100%.

### 3.2 Side-by-Side Comparison of the 4 Storage Architectures for Emmett

#### Architecture (A): Separate Dedicated Outbox / Queue Pointer Table (`INSERT` + `UPDATE vt` + `DELETE`)

A dedicated table (e.g., `emt_queue_messages` or `emt_outbox`) storing either self-contained message envelopes or lightweight pointers (`stream_id`, `stream_position`, `partition`, `global_position`) written inside the same PostgreSQL transaction as `emt_append_to_stream` (or standalone CRUD).

- **Pros:**
  - Completely isolates queue schema (`vt`, `read_ct`, `group_id`, `deliver_at`, `lease_token`, `max_receive_count`) and high-churn MVCC dead tuples from `emt_messages`.
  - Allows aggressive per-table storage tuning (`fillfactor = 70..85`, `autovacuum_vacuum_scale_factor = 0.01`, `autovacuum_vacuum_threshold = 50`, `autovacuum_vacuum_cost_limit = 1000..2000`) and minimal indexes (only PK + 1 covering/partial poll index).
  - Supports true SQS semantics (per-message `vt`, individual ack/nack, delayed delivery, retries, DLQ, non-ES outbox publishing) and does **not** stall on `pg_snapshot_xmin`.
  - Lightweight pointer variant reduces WAL/TOAST amplification if payload already lives in `emt_messages` (at the cost of a join/lookup on consume).
- **Cons:**
  - Still incurs MVCC dead tuples, index bloat on `(vt, msg_id)`, and WAL amplification (2–3 writes per message: `INSERT`, `UPDATE vt`, `DELETE`).
  - Vulnerable to global `xmin` holds (long analytical queries blocking autovacuum on the queue table).
  - Shared single table across all queues risks "noisy neighbor" bloat if one queue backs up (mitigated by Architecture D).

#### Architecture (B): Appending & Deleting Inside a Partitioned `emt_messages` Table (e.g., `queues` Partition)

Inspecting Emmett's actual PostgreSQL schema (`src/packages/emmett-postgresql/src/eventStore/schema/tables.ts` and `appendToStream.ts`) reveals why putting mutable competing-consumer queues inside `emt_messages` is a **severe anti-pattern**:

1. **`emt_streams` Single-Row Serialization Lock:** `emt_append_to_stream` reads and updates `emt_streams(stream_id, partition, is_archived)` to maintain monotonic `stream_position`. Routing concurrent queue producers through `emt_append_to_stream` on a shared queue stream serializes *all* enqueues on a single row lock and causes optimistic concurrency conflicts.
2. **Schema & Index Pollution:** `emt_messages` has columns tailored for immutable event streams (`stream_position`, `global_position`, `transaction_id`, `message_schema_version`, `is_archived`, `message_kind`, `stream_id`, `partition`, `message_id`, `message_type`, `message_data`, `message_metadata`) with `PRIMARY KEY (stream_id, stream_position, partition, is_archived)` and `idx_messages_transaction_id_global_position`. It has no `vt`, `read_ct`, `group_id`, or `deliver_at` columns. Adding queue columns/indexes to the parent partitioned table propagates them to *every* append-only event partition; conversely, stuffing `vt`/`read_ct` into `message_metadata` JSONB forces full JSONB rewrites (and TOAST churn) on every claim and destroys HOT updates if indexed via GIN/expression indexes.
3. **Cross-Partition Row Movement on `is_archived`:** Each `emt_messages` partition is sub-partitioned by `LIST (is_archived)` (`_active` vs `_archived`). Flipping `is_archived = TRUE` to mark a queue message done forces PostgreSQL to execute a cross-partition `DELETE` + `INSERT` across two leaf partitions—never HOT, doubling WAL volume and index mutations.
4. **Shared `emt_global_message_position` Sequence Churn:** Every queue message inserted into `emt_messages` advances `emt_global_message_position`, introducing noisy gaps in global event numbering and unnecessary sequence contention.
5. **Shared Resource Blast Radius:** While PostgreSQL autovacuum runs per leaf partition (so dead tuples in `emt_messages_queues_active` do not physically bloat `emt_messages_global_active`), both share the same cluster XID burn (triggering anti-wraparound vacuums on huge event partitions), `shared_buffers` cache (high-churn queue pages evict hot event/stream pages), WAL/checkpoint IOPS, and global `xmin` vacuum horizon.

**Verdict on (B):** Only viable for **immutable log-tailing outbox** where `emt_messages` is strictly append-only (zero `UPDATE`/`DELETE`) and consumers use checkpoints via `readMessagesBatch` (`transaction_id < pg_snapshot_xmin`). **Do not** perform `UPDATE vt` + `DELETE` queue lifecycles inside `emt_messages`.

#### Architecture (C): Partitioned Ring-Buffer / Epoch / Time-Based Partitions (`DROP TABLE` / `TRUNCATE` Instead of `DELETE`)

Replaces row-by-row `DELETE` with partition-level removal (`ALTER TABLE ... DETACH PARTITION ... CONCURRENTLY` in PG 14+ using a lightweight `ShareUpdateExclusive` lock, followed by `DROP TABLE`, or `TRUNCATE` on an offline slot in a fixed ring buffer).

- **Two Distinct Variants:**
  - **C1 — Append-Only Log Ring Buffer (PGQ / PgQue model):** Producers only `INSERT` into the active partition; zero `UPDATE` and zero `DELETE` on message rows. Consumers track cursor offsets. Once all consumers finish a rotated table, `TRUNCATE` reclaims 100% of disk space instantly with **zero dead tuples** and autovacuum disabled on the partitions. **Limitation:** Provides Kafka/SNS-like cursor/stream delivery, *not* SQS per-message visibility timeout, out-of-order ack, or individual message retry/DLQ.
  - **C2 — Epoch-Partitioned Competing-Consumer Queue (`pgmq` + `pg_partman` or Epoch Drain):** Messages are partitioned by `enqueued_at` / `epoch_id` / `msg_id` range. *Important reality check:* Inside the **active** partition, claiming (`UPDATE vt`) and acknowledging (`DELETE` or `UPDATE status='done'`) still generate MVCC dead tuples—`pg_partman` bounds historical bloat and makes retention cleanup instantaneous (`DROP TABLE`), rather than eliminating active-window MVCC churn. To eliminate `DELETE` completely while keeping SQS semantics, completed rows are marked via a compact state or ignored until the epoch drains, and any remaining stragglers/retries older than the epoch window are **re-enqueued (copied) into the current active epoch** (or moved to DLQ) so the old partition can be detached and dropped cleanly.
- **Locking Caveat:** `TRUNCATE` and `DROP TABLE` acquire an `ACCESS EXCLUSIVE` lock on the target partition. They must only run on cold/detached partitions (`DETACH PARTITION CONCURRENTLY` first) so live producers and consumers never block.
- **Best Fit:** High-throughput workloads (>1,000–5,000 msg/sec) where `DELETE` + autovacuum cannot keep up or long retention/audit archives are needed without vacuum debt.

#### Architecture (D): Dedicated Queue Tables (Per-Queue Physical Table vs. Shared Table Partitioned by `queue_name`)

Two clean ways to isolate queues from each other:

- **D1 — Declarative `PARTITION BY LIST (queue_name)` (pg-boss v10+ style):** Single logical parent table (`emt_queues`) with a dedicated physical leaf partition per queue (and optional default partition for low-volume queues).
- **D2 — Separate Physical Table per Queue (`pgmq` style: `q_<queue_name>`):** Independent table and indexes per queue, no parent partition routing overhead.

**Comparison of D1 vs D2:**
- Both completely eliminate **noisy-neighbor bloat**: a 10M-row backlog in `emails` cannot degrade B-tree index depth or autovacuum scheduling on `payments`.
- Both enable instant `DROP TABLE` / `TRUNCATE` to purge or delete an entire queue with zero dead tuples.
- Both allow per-queue autovacuum and `fillfactor` tuning, and dramatically reduce `SKIP LOCKED` head contention when workloads span multiple queues.
- **D1 (`PARTITION BY LIST`) advantages:** Uniform SQL (`FROM emt_queues WHERE queue_name = $1`), single schema migration path, works cleanly with parameterized queries and connection poolers without dynamic SQL table interpolation.
- **D2 (Separate tables) advantages:** Zero PostgreSQL partition-pruning planner overhead (which grows linearly when a partitioned table has hundreds/thousands of partitions), independent column/index layouts per queue (e.g., adding FIFO group index only on FIFO queues).
- **Scaling Ceiling for Both:** PostgreSQL catalog and plan-cache overhead degrades if you create thousands of dynamic partitions/tables (e.g., 1 table per tenant or user). Keep queue count bounded (tens to low hundreds of logical queues) and model high-cardinality entities (tenants, aggregates, users) via `message_group_id` inside a queue rather than separate tables.

---

## 4. Lock Contention, `FOR UPDATE SKIP LOCKED` & Serverless / AWS Lambda

### 4.1 Anatomy of $O(N)$ Scan Degradation Under High Concurrency

When $N$ concurrent workers (e.g., 100–500 AWS Lambda invocations) simultaneously execute:

```sql
WITH claimed AS (
  SELECT id FROM emt_queue
  WHERE queue_name = $1 AND vt <= now()
  ORDER BY msg_id ASC
  LIMIT 1
  FOR UPDATE SKIP LOCKED
)
UPDATE emt_queue SET vt = now() + $2, read_ct = read_ct + 1
FROM claimed WHERE emt_queue.id = claimed.id
RETURNING emt_queue.*;
```

1. **Linear Skip Scan ($O(N)$ per claim):** Worker 1 locks row #1. Worker 2 starts at the exact same leading B-tree index leaf page, inspects row #1, sees it locked, skips it, and locks row #2. Worker $k$ visits and skips $k - 1$ locked tuples before claiming row #$k$. Total work across $N$ concurrent workers scales as $O(N^2)$ at the hot head of the index.
2. **Buffer & Latch Contention (`LWLock`):** All $N$ workers hammer the same 1–2 leading 8 KB index and heap pages simultaneously, triggering `LWLock: buffer mapping` / buffer content lock waits and `MultiXactSLRU` pressure.
3. **Diagnostic Blind Spot:** Running `EXPLAIN ANALYZE` on a single query looks pristine (~0.1 ms index scan), hiding the concurrent CPU cliff until observed via `pg_stat_activity` wait events under real multi-worker load.

### 4.2 Concrete Mitigations (Ranked by Production Effectiveness)

1. **Batch Claiming (`LIMIT 10..100`) — Highest Leverage:** Having each worker claim a batch of $B$ messages reduces head-of-index claim frequency by $B\times$ and amortizes query parsing, network RTT, XID allocation, and lock acquisition. Even better: long-lived workers pull a batch into an in-memory concurrency pool and batch-ack completions.
2. **Per-Queue Isolation & Sub-Sharding (`shard_id` / bucket column):** Splitting a single hot queue across $K$ hash buckets (`shard_id = hashtext(msg_id) % K` populated at insert time, with workers polling a chosen or round-robin `shard_id`) diffuses the single hot B-tree head into $K$ independent index heads (applicable to Standard/unordered queues, or keyed by `hash(message_group_id) % K` for FIFO Message Groups!).
3. **Covering / Partial Indexes:** Index strictly the poll predicate (e.g., `CREATE INDEX ... ON queue (vt, msg_id)` or `WHERE status = 'ready'`) to keep the index minimal and resident in `shared_buffers`.
4. **Why `ORDER BY RANDOM()` and `TABLESAMPLE` Are Traps:**
   - `ORDER BY RANDOM()` forces a full sort of all eligible pending rows, destroying index scans and spiking CPU.
   - `TABLESAMPLE SYSTEM/BERNOULLI` samples raw heap blocks *before* `WHERE` filtering, breaks deterministic ordering, and returns empty results when the queue is sparsely populated among dead/invisible tuples.
   - If randomized scatter across pending rows is needed, use a precomputed integer `bucket` column populated on `INSERT` and indexed as `(bucket, vt, msg_id)`.
5. **Transaction-Scoped Advisory Locks (`pg_try_advisory_xact_lock`):** Safe with PgBouncer transaction pooling (unlike session-level `pg_advisory_lock`). Useful for claiming a whole shard or serializing a FIFO message group without blocking other workers.

### 4.3 AWS Lambda + PgBouncer Transaction Pooling Constraints

Serverless workers (AWS Lambda, Cloud Functions, Edge Functions) cannot open direct connections to PostgreSQL at scale without exhausting `max_connections` and must route through **PgBouncer / RDS Proxy in Transaction Pooling mode**. This enforces strict architectural constraints:

- **`LISTEN / NOTIFY` Breaks:** `LISTEN` is session-scoped. In PgBouncer transaction mode, the backend connection returns to the pool immediately after `COMMIT`, so notifications are lost or misrouted. Ephemeral Lambdas also cannot hold persistent TCP sockets.
- **Session-Scoped State Breaks:** Session-level advisory locks (`pg_advisory_lock`), `SET` session variables, and session-scoped temporary tables must **never** be used. Only transaction-scoped locks (`pg_try_advisory_xact_lock`, `FOR UPDATE SKIP LOCKED`) are safe.
- **Prepared Statements:** Protocol-level unnamed/auto-prepared statements must be configured properly (`statement_cache_size = 0` or PgBouncer 1.21+ protocol-level prepared statement support).
- **Recommended Serverless Patterns:**
  - **Option 1 (Pure Pull):** Jittered short-interval polling with exponential backoff when empty + batch claiming (`LIMIT 10..50`) + transaction-pooled connections.
  - **Option 2 (Hybrid Push Relay):** Run a single tiny always-on container (ECS/Fargate/VM) holding a **direct non-pooled connection** that executes `LISTEN` (or fast polling) and forwards/triggers AWS SQS/EventBridge or invokes workers—letting Lambda consume from SQS while keeping the producer's transactional outbox in PostgreSQL.

---

## 5. SQS & SNS Semantics on PostgreSQL

### 5.1 Standard vs. Strict Global FIFO vs. FIFO Message Groups (`MessageGroupId`)

- **Standard (Unordered / Best-Effort FIFO):** Any worker claims any visible row (`vt <= now()`) with `FOR UPDATE SKIP LOCKED`. Maximum parallelism; supports shard bucketing (`shard_id`) to eliminate head contention.
- **Strict Global FIFO:** Only one message in-flight at a time for the entire queue (e.g., locked via a single queue-lease row or `pg_try_advisory_xact_lock(queue_hash)`). Throughput limited to 1 concurrent consumer; only use when global total order is mandatory.
- **FIFO Message Groups (`MessageGroupId`):** Strict sequential order **within** each `group_id` (head-of-line blocking: if message #1 of `order-42` is in-flight or retrying, message #2 of `order-42` MUST NOT be delivered), while **different** groups (`order-42` and `order-99`) process concurrently in parallel.

#### Why Naive `DISTINCT ON` + `SKIP LOCKED` Is Broken

```sql
-- BROKEN: Do NOT use in production
WITH heads AS (
  SELECT DISTINCT ON (group_id) id
  FROM queue WHERE vt <= now()
  ORDER BY group_id, msg_id ASC
)
SELECT q.* FROM queue q JOIN heads h ON q.id = h.id
FOR UPDATE SKIP LOCKED;
```

1. **Head-of-Line Violation Race:** Suppose `group_A` has msg #1 (`vt = now() + 30s`, currently in-flight!) and msg #2 (`vt <= now()`). Because the `WHERE vt <= now()` filter excludes msg #1, `DISTINCT ON` happily picks **msg #2** as the "head" of `group_A` and delivers it concurrently with msg #1—completely breaking FIFO!
2. **Concurrent Claim Race:** Even without `vt <= now()` in the inner query, PostgreSQL forbids `FOR UPDATE` directly on `DISTINCT` (`FOR UPDATE cannot be applied to the target table of a DISTINCT query`), and joining a `DISTINCT ON` CTE back to the table allows two concurrent workers to evaluate the same snapshot before either updates `vt`, or lets `SKIP LOCKED` skip a locked head row without blocking subsequent rows of the same group.

#### Four Production-Proven FIFO Message Group Designs Compared

| Design | How Head-of-Line Blocking Is Enforced | Pros | Cons / Edge Cases |
| :--- | :--- | :--- | :--- |
| **1. `vt`-Aware Head Check (PGMQ `read_grouped` / `read_grouped_rr`)** | Identifies groups that have **zero** currently invisible rows (`NOT EXISTS (... WHERE group_id = g AND vt > now())`), then locks and claims the lowest `msg_id` per eligible group using `FOR UPDATE SKIP LOCKED` (or advisory lock per group during claim) | Single flat queue table; naturally supports greedy SQS batching (`read_grouped`), fair round-robin (`read_grouped_rr`), and 1-per-group (`read_grouped_head`); auto-heals when `vt` expires | Requires an index on `(group_id, msg_id)` (better than PGMQ's JSONB GIN index if `group_id` is a dedicated `TEXT` column!); under `READ COMMITTED`, two concurrent claims for the *same* free group must still serialize via a group lock (`pg_try_advisory_xact_lock`) or unique index to prevent claiming msg #1 and msg #2 simultaneously |
| **2. Dedicated Group Lease Table (`job_queues` / `message_groups` — Graphile Worker)** | Separate table `(queue_name, group_id, locked_until, locked_by)`. Workers lock an idle group via `FOR UPDATE SKIP LOCKED`, set `locked_until`, then claim the oldest pending message for that group | 100% relational; zero hash collisions; trivial to inspect active/blocked groups; natural `SKIP LOCKED` across distinct groups | Extra table + write on every enqueue/claim/ack; **high-cardinality dynamic group IDs** (e.g., millions of one-off `order_id`s) bloat the group table unless pruned when empty |
| **3. Transaction Advisory Lock + `vt` Check (`pg_try_advisory_xact_lock`)** | Claim query checks `pg_try_advisory_xact_lock(hashtext(queue_name), hashtext(group_id))` AND verifies the oldest row in `group_id` has `vt <= now()`, then updates that row's `vt` | Flat table (zero group-table bloat for high-cardinality `stream_id` / `order_id`!); safe in PgBouncer transaction mode; zero deadlocks (`try` is non-blocking) | 32-bit `hashtext` collisions (2-arg `(queue_hash, group_hash)` gives 64-bit combined space) can occasionally cause harmless false-positive deferral between two unrelated groups; `hashtext` algorithm may change across PG major versions (harmless for transient xact locks) |
| **4. Partial Unique Index (`pg-boss` `key_strict_fifo`)** | `CREATE UNIQUE INDEX ON queue (queue_name, group_id) WHERE state IN ('active', 'retry', 'failed')` | Enforced unconditionally by PostgreSQL's storage engine; impossible to activate two rows in the same group | `UPDATE` collisions throw SQLSTATE `23505` (unique violation), aborting the batch statement unless guarded by a pre-lock or single-row retry; must avoid `SAVEPOINT` loops (>64 subxids) |

**Recommended Hybrid for Emmett FIFO Message Groups:** Dedicated `group_id TEXT` column + composite index `(queue_name, group_id, msg_id)` + **Option 1 + Option 3 combined**: filter out groups whose oldest message has `vt > now()`, serialize concurrent claim attempts on the same `(queue_name, group_id)` with `pg_try_advisory_xact_lock(hashtext(queue_name), hashtext(group_id))`, and update `vt` atomically on the head message. This handles unbounded high-cardinality group IDs (like Event Sourcing `stream_id`s!) with zero extra group-table bloat and full PgBouncer transaction-pooling compatibility.

### 5.2 Visibility Timeout (`vt`), Lease Fencing, Delayed Delivery & DLQ

To match AWS SQS reliability semantics cleanly in PostgreSQL:

- **Visibility Timeout (`vt TIMESTAMPTZ`):** Initial `vt = now()` (or `now() + delay` for **delayed delivery**—unifying scheduled/delayed messages and visibility timeouts into a single column and index!). Claiming sets `vt = now() + visibility_timeout`, `read_ct = read_ct + 1`, and generates a fresh `lease_token UUID` (or monotonic `receipt_handle`).
- **Lease Extension (Heartbeat) & Fencing:** Long-running handlers extend their lease via `UPDATE queue SET vt = now() + $ext WHERE msg_id = $1 AND lease_token = $2`. Completion (`DELETE` or `UPDATE status = 'completed'`) also predicates on `WHERE msg_id = $1 AND lease_token = $2`, preventing a slow/zombie worker whose lease expired from accidentally deleting a message already reclaimed by a newer worker.
- **Max Receive Count & Dead Letter Queue (DLQ):** Before/during claiming (or on explicit `nack`), if `read_ct >= max_receive_count`, atomically move the row into a dedicated DLQ table/partition (`emt_queue_dlq`) with failure reason, original queue, `group_id`, `read_ct`, and `dead_lettered_at`, deleting it from the active queue. Provide a `redrive(dlq_ids | limit)` operation that moves rows back to the source queue with `read_ct = 0` and `vt = now()`.
  - *FIFO + DLQ subtle interaction:* In a FIFO Message Group, if a poison head message is moved to the DLQ after `max_receive_count`, head-of-line blocking lifts for the rest of the group (matching SQS FIFO DLQ behavior); alternatively, `key_strict_fifo` (pg-boss) lets users opt into **blocking the group on failure** until operator intervention. Supporting a configurable policy (`move_to_dlq` vs `block_group_on_failure`) covers both business needs cleanly.

### 5.3 SNS-Like Topic Fan-Out & Routing

| Dimension | Fan-Out on Write (SNS $\rightarrow$ SQS style) | Fan-Out on Read (Kafka / Event Store / PGQ style) |
| :--- | :--- | :--- |
| **Mechanism** | Producer publishes to a topic; a `subscriptions` / routing table (exact match, prefix, or wildcard `*`/`>`) expands and inserts 1 message (or lightweight pointer) per matching subscriber queue inside the transaction (or via an async router worker) | Producer writes once to an append-only log (`emt_messages` or a topic log); each subscriber maintains an independent cursor/checkpoint (`emt_processors`) |
| **Consumer Independence** | Each subscriber queue has its own `vt`, retry policy, DLQ, concurrency, and competing consumers; a dead consumer never affects others or retention of other queues | A dead/slow consumer can hold back log truncation (PGQ) or fall far behind, though `emt_messages` is retained permanently anyway |
| **Write Amplification** | $O(S)$ inserts per publish ($S$ = matching subscribers); mitigated if subscriber queues store lightweight pointers to a shared immutable payload/event | $O(1)$ write per publish (zero duplication) |
| **Retroactive Replay / New Subscriber** | Cannot replay past messages unless backed by an event store | Trivial—new subscriber starts at checkpoint `0` and replays full history |
| **Emmett Fit** | Best for **commands, integration messaging, independent competing-consumer work queues, and SNS-like event routing** | Already natively provided by Emmett's `emt_messages` + `emt_processors` projections/reactors! |

---

## 6. Multi-Store Feasibility: SQLite, MongoDB, EventStoreDB / KurrentDB

Can Emmett expose a unified transactional outbox / message queue abstraction across its supported event stores? Yes—with clear, honest backend capability boundaries rather than pretending every store has PostgreSQL's `SKIP LOCKED`.

### 6.1 SQLite (Embedded, Single-Node, Turso / libSQL)

- **Concurrency Reality:** SQLite has **no `FOR UPDATE SKIP LOCKED`** and enforces a **single-writer lock** at the database file level ([sqlite.org/lang_transaction.html](https://www.sqlite.org/lang_transaction.html)). WAL mode (`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;`) allows concurrent readers alongside 1 writer.
- **Transactional Outbox Atomicity:** 100% atomic! Writing events to `emt_messages` and enqueueing to an outbox/queue table inside the same `BEGIN IMMEDIATE ... COMMIT` transaction is natively ACID.
- **Safe Queue Claim Pattern (Without `SKIP LOCKED`):** Because SQLite serializes writes anyway, a single atomic `UPDATE ... RETURNING` (SQLite 3.35+) safely claims messages without race conditions:
  ```sql
  BEGIN IMMEDIATE;
  UPDATE emt_queue
  SET vt = unixepoch('now', 'subsec') + ?,
      read_ct = read_ct + 1,
      lease_token = ?
  WHERE msg_id IN (
    SELECT msg_id FROM emt_queue
    WHERE queue_name = ? AND vt <= unixepoch('now', 'subsec')
    ORDER BY msg_id ASC
    LIMIT ?
  )
  RETURNING *;
  COMMIT;
  ```
- **Mandatory SQLite Guards:**
  - Always use **`BEGIN IMMEDIATE`** (not default `BEGIN DEFERRED`) for write transactions—otherwise two connections starting as readers and upgrading to writers fail immediately with `SQLITE_BUSY` *ignoring* `busy_timeout`.
  - Configure `PRAGMA busy_timeout = 5000;` so concurrent workers wait cleanly for the write lock instead of throwing `SQLITE_BUSY`.
  - Keep transactions short and batch claims/acks to maximize single-writer throughput.
- **Turso / libSQL Caveats:** Local libSQL follows standard SQLite WAL rules. Remote Turso Cloud introduces network RTT per transaction and experimental `BEGIN CONCURRENT` MVCC optimistic writes (which retry on row conflicts)—making atomic `UPDATE ... RETURNING` inside short transactions the safest cross-compatible idiom.
- **FIFO Message Groups in SQLite:** Actually *simpler* than PostgreSQL because `BEGIN IMMEDIATE` serializes writers—checking `NOT EXISTS (SELECT 1 FROM emt_queue q2 WHERE q2.queue_name = q.queue_name AND q2.group_id = q.group_id AND q2.vt > now)` inside the atomic `UPDATE` has **zero concurrent-writer race conditions**!

### 6.2 MongoDB

- **Replica Set Prerequisite:** Multi-document ACID transactions (required to atomically append to an event collection AND insert into an outbox/queue collection) **strictly require a Replica Set or Sharded Cluster** (even a single-node replica set locally for dev/tests). Standalone MongoDB cannot do transactional outbox across collections—the only atomic fallback on standalone is embedding outbox envelopes inside the same document (which breaks down for multi-event stream appends across documents).
- **Two Native Delivery Models:**
  1. **Competing-Consumer Queue (`findOneAndUpdate` + `lockedUntil` + TTL Index):**
     - Atomically claim 1 document via `findOneAndUpdate({ queueName, $or: [{ vt: null }, { vt: { $lte: now } }] }, { $set: { vt: lockUntil, leaseToken }, $inc: { readCt: 1 } }, { sort: { createdAt: 1 }, returnDocument: 'after' })`.
     - *Limitation vs Postgres:* `findOneAndUpdate` claims **one document at a time** (no native atomic multi-row `UPDATE ... LIMIT N RETURNING *`), limiting batch-claim throughput unless sharded or looped.
     - Cleanup: Automated via **TTL Index** with a `partialFilterExpression: { status: 'COMPLETED' }` (MongoDB's background TTL monitor sweeps roughly every 60 seconds).
     - FIFO Message Groups: Requires either a separate `message_groups` lease collection (`findOneAndUpdate` to lock an idle group) or checking group head inside a replica-set transaction, because single-document `findOneAndUpdate` cannot join/subquery across other documents in the same group.
  2. **Outbox Relay via Change Streams ([mongodb.com/docs/manual/changeStreams](https://www.mongodb.com/docs/manual/changeStreams/)):**
     - Zero polling overhead; tails the replica set `oplog` in real time.
     - Persist the opaque **resume token** (`_id`) after downstream dispatch to resume via `resumeAfter`.
     - **Operational Risk:** If the relay is offline longer than the `oplog` retention window, MongoDB throws `ChangeStreamHistoryLost`, requiring fallback to a full collection query/snapshot.

### 6.3 EventStoreDB / KurrentDB

- **Why External Transactional Outbox Is Not Atomic:** EventStoreDB/KurrentDB is a standalone append-only event log with no cross-database 2PC/distributed transactions. Writing an event to ESDB and inserting a row into an external PostgreSQL/Redis queue is a classic **dual-write**—the process can crash between the two calls.
- **Native Patterns in EventStoreDB / KurrentDB ([docs.kurrent.io/persistent-subscriptions](https://docs.kurrent.io/persistent-subscriptions)):**
  1. **The Event Log *Is* the Outbox:** Because every state change is already an immutable event written atomically to a stream, downstream relays simply run a **Catch-Up Subscription** on `$all` or a system projection category stream (`$ce-<category>` created automatically by the built-in `$by_category` projection) with a persisted checkpoint.
  2. **Persistent Subscriptions (Native Competing Consumers + DLQ):** Server-managed consumer groups over a stream or `$all` with competing-consumer dispatch strategies (`RoundRobin`, `DispatchToSingle`, `Pinned`—where **`Pinned` hashes stream IDs to consumers for per-stream FIFO ordering!**), server-side checkpointing, explicit `ack` / `nack`, configurable `messageTimeout` (analogous to `vt`), `maxRetryCount`, and automatic **Parked Messages** (`$persistentsubscription-<stream>::<group>-parked`, KurrentDB's native DLQ with replay API).
  3. **Ephemeral Queue Streams (`$maxAge` / `$maxCount` + Scavenging):** For command/message queues that should not live forever, streams can carry `$maxAge` (TTL) or `$maxCount` (ring cap) metadata. Note that space is not freed immediately—KurrentDB reclaims expired chunks asynchronously during background **Scavenging** compaction.
- **Cross-Store Takeaway for Emmett:** Do *not* force an external relational outbox onto EventStoreDB/KurrentDB. Instead, design Emmett's messaging abstraction with two clear layers:
  - **Transactional Outbox (Event $\rightarrow$ External Broker / Async Processing):** In EventStoreDB, backed directly by Catch-Up or Persistent Subscriptions; in PostgreSQL/SQLite/MongoDB, backed either by log-tailing (`emt_messages` / Change Streams) or a transactional queue table written in the same ACID transaction.
  - **Competing-Consumer Queues (SQS-like `send` / `receive` / `ack` / `nack` / `vt` / DLQ / FIFO Groups):** First-class native implementation on PostgreSQL (and SQLite, with MongoDB replica-set support), while on EventStoreDB mapped to Persistent Subscriptions (with `Pinned` strategy for per-stream FIFO and Parked stream for DLQ) or clearly documented capability flags where features like arbitrary per-message delayed delivery differ.

---

## 7. Actionable Architectural Recommendations for Emmett (PostgreSQL)

1. **Keep Queues Out of `emt_messages` (Reject Architecture B for Mutable Queues):** Do not mix `UPDATE vt` / `DELETE` queue churn into `emt_messages`. Preserve `emt_messages` as a strictly append-only event store (which already works as a zero-bloat **log-tailing outbox** via `transaction_id < pg_snapshot_xmin(pg_current_snapshot())`).
2. **Use Dedicated Queue Tables / List Partitions (Architecture D + Optional Epoch Drain C2):**
   - Start with declarative `PARTITION BY LIST (queue_name)` (like pg-boss v10+) or per-queue tables (like pgmq) for bounded queues, with `fillfactor = 80`, aggressive per-table autovacuum (`autovacuum_vacuum_scale_factor = 0.02`, `autovacuum_vacuum_cost_limit = 1000`), and minimal indexes.
   - Design the schema so **epoch/range sub-partitioning** (`DETACH PARTITION CONCURRENTLY` + `DROP TABLE`) can be layered on later for extreme-throughput queues without changing the client API.
3. **Eliminate Known PostgreSQL Footguns From Day One:**
   - **Never** use `SAVEPOINT` / PL/pgSQL `EXCEPTION` loops per message inside a transaction (prevents 64-subxid `SubtransSLRU` collapse).
   - **Never** add foreign keys from high-churn queue tables to `emt_streams` or parent tables (prevents `MultiXact` contention).
   - **Never** rely on `LISTEN/NOTIFY` or session advisory locks as the sole wakeup/locking mechanism (breaks AWS Lambda + PgBouncer Transaction Pooling); treat `LISTEN/NOTIFY` strictly as an optional latency accelerator for long-lived worker processes.
   - Always batch claims (`LIMIT B`, default 10–50) and support optional hash-bucket sharding (`shard_id`) for high-concurrency Standard queues.
   - Include `lease_token UUID` fencing on `ack`, `nack`, and `extendVisibility` so zombie workers never corrupt reclaimed messages.
4. **First-Class SQS FIFO Message Groups Without Group-Table Bloat:** Include a nullable `group_id TEXT` column with a composite index `(queue_name, group_id, msg_id)` and use `pg_try_advisory_xact_lock(hashtext(queue_name), hashtext(group_id))` + head-of-line `vt <= now()` checks to guarantee strict per-group FIFO across unbounded high-cardinality groups (like `stream_id`s) while staying 100% compatible with PgBouncer transaction pooling.
5. **Support Both Outbox Modes Explicitly:**
   - **Event Store Log-Tailing Outbox** (already built on `emt_messages` + `xid8` + `pg_snapshot_xmin`): zero write amplification, full replay, cursor-based—warn users about cluster-wide long-running transactions stalling `xmin`.
   - **Transactional Queue Outbox** (separate queue table written in the same transaction as `appendToStream` or business SQL): competing consumers, per-message `vt`/retry/DLQ, delayed delivery, SNS-style fan-out on write, immune to `pg_snapshot_xmin` stalls.

---

## 8. Sources & References

- **Wolverine PostgreSQL Persistence & Outbox:** [https://wolverinefx.net/documentation/persistence/postgresql.html](https://wolverinefx.net/documentation/persistence/postgresql.html)
- **pg-boss Documentation & GitHub:** [https://pg-boss.io/](https://pg-boss.io/), [https://github.com/timgit/pg-boss](https://github.com/timgit/pg-boss)
- **PGMQ (Postgres Message Queue) GitHub:** [https://github.com/pgmq/pgmq](https://github.com/pgmq/pgmq)
- **pgbus Ecosystem:** [https://github.com/zoolutions/pgbus](https://github.com/zoolutions/pgbus), [https://github.com/qor5/go-bus](https://github.com/qor5/go-bus), [https://github.com/kolesnikovde/pg-bus](https://github.com/kolesnikovde/pg-bus)
- **Graphile Worker Architecture & DB Schema:** [https://worker.graphile.org/](https://worker.graphile.org/), [https://worker.graphile.org/docs/db-schema](https://worker.graphile.org/docs/db-schema)
- **River Queue (Go/Postgres) & Transactional Enqueueing:** [https://riverqueue.com/docs/transactional-enqueueing](https://riverqueue.com/docs/transactional-enqueueing), [https://github.com/riverqueue/river](https://github.com/riverqueue/river)
- **MassTransit Transactional Outbox:** [https://masstransit.io/](https://masstransit.io/)
- **PGQ (Skytools) / PgQue Zero-Bloat 3-Table Truncate Architecture:** [https://pgque.dev/](https://pgque.dev/)
- **Brandur Leach — Postgres Job Queues & Failure By MVCC / Job Drains:** [https://brandur.org/postgres-queues](https://brandur.org/postgres-queues), [https://brandur.org/job-drain](https://brandur.org/job-drain)
- **Oskar Dudycz — PostgreSQL Sequences, `xid8`, and `pg_snapshot_xmin`:** [https://event-driven.io/](https://event-driven.io/)
- **PostgreSQL Official Docs — Routine Vacuuming, XID Wraparound & Transaction Functions:** [https://www.postgresql.org/docs/current/routine-vacuuming.html](https://www.postgresql.org/docs/current/routine-vacuuming.html)
- **PgBouncer Features & Transaction Pooling Limitations:** [https://www.pgbouncer.org/features.html](https://www.pgbouncer.org/features.html)
- **SQLite Transactions (`BEGIN IMMEDIATE`, WAL Mode):** [https://www.sqlite.org/lang_transaction.html](https://www.sqlite.org/lang_transaction.html)
- **MongoDB Change Streams & Transactions:** [https://www.mongodb.com/docs/manual/changeStreams/](https://www.mongodb.com/docs/manual/changeStreams/)
- **KurrentDB (EventStoreDB) Persistent Subscriptions:** [https://docs.kurrent.io/persistent-subscriptions](https://docs.kurrent.io/persistent-subscriptions)
- **Emmett PostgreSQL Event Store Schema (Local Inspection):** [tables.ts](file:///home/oskar/repos/emmett/src/packages/emmett-postgresql/src/eventStore/schema/tables.ts), [appendToStream.ts](file:///home/oskar/repos/emmett/src/packages/emmett-postgresql/src/eventStore/schema/appendToStream.ts), [readMessagesBatch.ts](file:///home/oskar/repos/emmett/src/packages/emmett-postgresql/src/eventStore/schema/readMessagesBatch.ts)
