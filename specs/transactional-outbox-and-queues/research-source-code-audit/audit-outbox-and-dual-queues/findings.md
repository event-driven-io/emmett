# Primary Source-Code Audit: Outbox & Dual PG/SQLite Queue Engines

This audit examines the actual downloaded source code of four production outbox and SQL queue engines (`rails/solid_queue`, `JasperFx/wolverine`, `ThreeDotsLabs/watermill-sql`, and `karakeep-app/liteque`) to ground architectural choices for Emmett's transactional outbox and queues across PostgreSQL (including AWS RDS Proxy / PgBouncer) and SQLite (including WAL and Cloudflare D1). Every claim below cites exact GitHub URLs and local source paths with line numbers under `specs/transactional-outbox-and-queues/research-source-code-audit/sources/`.

---

## Executive Cross-Tool Comparison Matrix

| Dimension | Solid Queue (`rails/solid_queue`, `main`) | Wolverine (`JasperFx/wolverine`, `main`) | Watermill SQL (`ThreeDotsLabs/watermill-sql`, `master`) | Liteque (`karakeep-app/liteque`, `main`) |
| :--- | :--- | :--- | :--- | :--- |
| **Backends Verified in Source** | PostgreSQL, MySQL/MariaDB, SQLite (via ActiveRecord) | PostgreSQL, SQL Server, MySQL, Oracle, SQLite (separate provider) | **PostgreSQL & MySQL ONLY** (no SQLite adapter in repo!) | SQLite ONLY (`better-sqlite3` + Drizzle ORM) |
| **Table Topology** | **2-layer split:** wide `solid_queue_jobs` + narrow ephemeral state tables (`ready`, `claimed`, `blocked`, `scheduled`, `failed`, `semaphores`, `processes`) | **Outbox/Inbox:** `wolverine_outgoing_envelopes`, `wolverine_incoming_envelopes`, `wolverine_dead_letters`, `wolverine_nodes`. **Queue transport:** 2 tables per queue (`wolverine_queue_<name>` + `_scheduled`) | **Offset adapter:** `watermill_<topic>` + `watermill_offsets_<topic>`. **Queue adapter:** single `watermill_<topic>` table (`acked` flag or delete) | Single `tasks` table (10 indexes!) |
| **Claim / Dequeue Mechanism** | Short tx: `SELECT id, job_id FROM ready_executions ... LIMIT N FOR UPDATE SKIP LOCKED` → `INSERT claimed_executions` → `DELETE ready_executions` → commit; execute outside tx | **Outbox:** `ServerlessWithOutbox` fast-path inline send + batch `DELETE`; durable recovery via `WITH claimable AS MATERIALIZED (... SKIP LOCKED) UPDATE`. **Queue:** single-CTE `DELETE ... CTID IN (... SKIP LOCKED) RETURNING` (+ optional `INSERT incoming`) | **Offset:** `REPEATABLE READ` tx locks `offsets` row (`FOR UPDATE`), reads `xid8 < pg_snapshot_xmin()`, holds tx across handler, upserts offset. **Queue:** `REPEATABLE READ` tx `SELECT ... WHERE acked = false FOR UPDATE` (**no `SKIP LOCKED`**), holds tx across handler | Idle `SELECT` guard (`wasEmpty`) → `BEGIN IMMEDIATE` tx → `SELECT ... LIMIT 1` → CAS `UPDATE ... WHERE id = ? AND allocationId = ? RETURNING *` → commit; execute outside tx |
| **Ordering & Per-Key FIFO** | `(priority, job_id)` per queue. Per-key **concurrency limit** via `semaphores` + `blocked_executions`, explicitly **NOT strict FIFO** | **Outbox:** unordered. **Queue:** `ORDER BY timestamp, queue_order` (PG identity) or `timestamp, rowid` (SQLite 1s tie-breaker); outer `SELECT` re-sorts after `DELETE ... RETURNING` | **Offset:** strict global commit order via `(transaction_id, offset)` + `pg_snapshot_xmin()`. **Queue:** `ORDER BY offset` (no `xid8`, no `SKIP LOCKED`) | `ORDER BY priority ASC, createdAt ASC` (**no `id` tie-breaker** despite 1s `createdAt`!) |
| **Crash Recovery / Fencing** | Process heartbeats (`solid_queue_processes.last_heartbeat_at`); orphaned claims marked **failed** (`ProcessPrunedError`), never auto-retried | `owner_id` + `wolverine_nodes` heartbeat + `OutboxStaleTime` (60s under serverless); `PostgresqlQueueFence` session advisory lock; `UnconfirmedPop` commit-ambiguity recovery; `owner_id` fenced retries | DB rollback on crash/disconnect releases `FOR UPDATE` locks immediately; `AckDeadline` (30s) bounds tx duration | Lease `expireAt` + fencing token `allocationId` checked on reclaim and `finalize()` |
| **RDS Proxy / PgBouncer Tx-Pooling** | **Safe:** short txs, `FOR UPDATE SKIP LOCKED`, no advisory locks, no session state | **Mixed:** `ServerlessWithOutbox` & `SKIP LOCKED` CTEs are **safe**; `PostgresqlQueueFence` (session `pg_try_advisory_lock` + `ClearPool`) and `LISTEN/NOTIFY` **pin/break** | **Degraded/Risky:** holds `REPEATABLE READ` tx + locks open across handler execution (pins backend per active handler; `AckDeadline=0` stalls `pg_snapshot_xmin()`) | N/A (SQLite only) |
| **SQLite WAL / Cloudflare D1** | **WAL:** works (writes sequential; `SKIP LOCKED` no-op). **D1:** incompatible (ActiveRecord interactive transactions + multi-statement claim) | **WAL:** file-backed only (no `:memory:`), single writer, `wolverine_locks` table emulates advisory locks, `rowid` tie-breaker. **D1:** incompatible | Not implemented for SQLite | **WAL:** great (`wasEmpty` read probe + `BEGIN IMMEDIATE`). **D1:** incompatible (sync interactive `better-sqlite3` tx) |
| **Retention & Rewind** | Retains `solid_queue_jobs` for 1 day (`preserve_finished_jobs`), pruned hourly; no stream offset rewind | Outbox deleted on send; inbox retains `Handled` rows until `keep_until` for dedup only (no rewind) | **Offset:** append-only, multi-consumer groups, full rewind. **Queue:** single consumer, delete or `acked=true` flag | Deleted on completion (`keepFailedJobs` optional for DLQ) |

---

## 1. Solid Queue (`rails/solid_queue`, branch `main`)

### 1.1 Split Table Architecture & Indexes

Solid Queue separates immutable/historical job payloads from small, high-churn execution-state tables ([queue_schema.rb](https://github.com/rails/solid_queue/blob/main/lib/generators/solid_queue/install/templates/db/queue_schema.rb), local `sources/solid-queue/lib__generators__solid_queue__install__templates__db__queue_schema.rb`):

- **Wide Job History Table — `solid_queue_jobs`** (L29–47): Stores `queue_name`, `class_name`, `arguments` (`text` JSON payload), `priority`, `active_job_id`, `scheduled_at`, `finished_at`, `concurrency_key`, `batch_id`, `created_at`, `updated_at`. Finished jobs remain here by default (`preserve_finished_jobs: true`, cleared after 1 day in batches; [README.md](https://github.com/rails/solid_queue/blob/main/README.md), local `sources/solid-queue/README.md` L455–456).
- **Narrow Ephemeral Execution Tables** — all carry `UNIQUE(job_id)` and `FOREIGN KEY (job_id) REFERENCES solid_queue_jobs(id) ON DELETE CASCADE` (L152–159):
  - `solid_queue_ready_executions(id, job_id, queue_name, priority, created_at)` (L69–77): Two covering poll indexes:
    - `index_solid_queue_poll_all` on `(priority, job_id)` (L75)
    - `index_solid_queue_poll_by_queue` on `(queue_name, priority, job_id)` (L76)
  - `solid_queue_claimed_executions(id, job_id, process_id, created_at)` (L14–20): `UNIQUE(job_id)`, index `(process_id, job_id)`.
  - `solid_queue_blocked_executions(id, job_id, queue_name, priority, concurrency_key, expires_at, created_at)` (L2–12): `index_solid_queue_blocked_executions_for_release(concurrency_key, priority, job_id)` (L9) and `index_solid_queue_blocked_executions_for_maintenance(expires_at, concurrency_key)` (L10).
  - `solid_queue_scheduled_executions(id, job_id, queue_name, priority, scheduled_at, created_at)` (L104–112): `index_solid_queue_dispatch_all(scheduled_at, priority, job_id)` (L111).
  - `solid_queue_failed_executions(id, job_id, error, created_at)` (L22–27).
  - `solid_queue_semaphores(id, key, value, expires_at, created_at, updated_at)` (L114–123): `UNIQUE(key)`, `(key, value)`, `(expires_at)`.
  - `solid_queue_processes` (L55–67): Tracks worker liveness via `last_heartbeat_at` (indexed), `pid`, `supervisor_id`.

**Why Rails chose the two-layer split across PG, MySQL, and SQLite:**
1. **Tiny, payload-free polling tables:** `ready_executions`, `scheduled_executions`, `claimed_executions`, and `blocked_executions` hold only active/in-flight rows with zero `arguments` payload bloat. Retained finished rows in `solid_queue_jobs` never pollute poll index scans or cause index/heap churn on the wide table when jobs transition states.
2. **Exact covering-index polling across all 3 engines:** Solid Queue restricts polling to exactly two query shapes ([README.md](https://github.com/rails/solid_queue/blob/main/README.md) L324–340):
   ```sql
   -- All queues (when no queue is paused)
   SELECT job_id FROM solid_queue_ready_executions ORDER BY priority ASC, job_id ASC LIMIT ? FOR UPDATE SKIP LOCKED;
   -- Single queue
   SELECT job_id FROM solid_queue_ready_executions WHERE queue_name = ? ORDER BY priority ASC, job_id ASC LIMIT ? FOR UPDATE SKIP LOCKED;
   ```
   For prefix/pause queue discovery (`SELECT DISTINCT queue_name`), PostgreSQL emulates MySQL's Loose Index Scan via a recursive CTE ([README.md](https://github.com/rails/solid_queue/blob/main/README.md) L360).
3. **Zero-mutation enqueue-to-claim separation:** `Job.enqueue_all` inserts rows into `solid_queue_jobs` and then inserts pointers into `ready_executions` / `scheduled_executions` / `blocked_executions` inside one transaction ([job.rb](https://github.com/rails/solid_queue/blob/main/app/models/solid_queue/job.rb), local `sources/solid-queue/app__models__solid_queue__job.rb` L21–42). Claiming never updates `solid_queue_jobs` at all — `solid_queue_jobs` is only updated once when `finished_at` is stamped.

### 1.2 Claiming (`SKIP LOCKED` on PG vs. SQLite) & Finalization

Claiming moves a pointer from `ready_executions` to `claimed_executions` inside a **short transaction**, then runs the job completely outside any DB transaction ([ready_execution.rb](https://github.com/rails/solid_queue/blob/main/app/models/solid_queue/ready_execution.rb), local `sources/solid-queue/app__models__solid_queue__ready_execution.rb` L23–44; [claimed_execution.rb](https://github.com/rails/solid_queue/blob/main/app/models/solid_queue/claimed_execution.rb), local `sources/solid-queue/app__models__solid_queue__claimed_execution.rb` L27–39):

```ruby
# ready_execution.rb:23-44 (excerpt)
transaction do
  candidates = queue_relation.ordered.limit(limit).non_blocking_lock.select(:id, :job_id).to_a
  SolidQueue::ClaimedExecution.claiming(executions.map(&:job_id), process_id) do |claimed|
    ids_to_delete = executions.index_by(&:job_id).values_at(*claimed.map(&:job_id)).map(&:id)
    where(id: ids_to_delete).delete_all
  end
end
```

- **PostgreSQL / MySQL 8+:** `non_blocking_lock` emits `FOR UPDATE SKIP LOCKED`. Concurrent workers grab disjoint rows without blocking, `insert_all!` into `claimed_executions` (guarded by `UNIQUE(job_id)`), delete the claimed IDs from `ready_executions`, and commit immediately.
- **SQLite:** `use_skip_locked` has **no effect** because SQLite writes are sequential ([README.md](https://github.com/rails/solid_queue/blob/main/README.md) L448). SQLite serializes the short claim transaction via its file lock, and `UNIQUE(job_id)` on `claimed_executions` prevents double-claiming.
- **Finalization & Crash Recovery (`claimed_execution.rb`):**
  - `perform` (L77–86) runs `ActiveJob::Base.execute` outside any DB transaction, then calls `finalizing { finished }` or `failed_with`.
  - `finalize` (L130–150) uses `unless_already_finalized` (`transaction { return false unless ClaimedExecution.unscoped.lock.find_by(id: id); yield; destroy!; true }`), then invokes `job.unblock_next_blocked_job` **outside** the finalize transaction (L141) so a failure releasing the semaphore cannot roll back a completed job.
  - **Poison-pill protection on worker crash:** Process liveness is heartbeat-based (`solid_queue_processes`, 60s interval / 5 min threshold; `README.md` L449–450). Orphaned claims (`scope :orphaned, -> { where.missing(:process) }`, L7) are marked **failed** with `ProcessPrunedError` rather than auto-retried, preventing an OOM-killing job from crash-looping every worker (`README.md` L689–692).
  - **`FinalizationError` (L15–24, L106–115):** If finalizing a completed job fails due to transient DB error while the worker is alive, Solid Queue treats it as an unrecoverable worker-process error so the worker stops and lets recovery take over.

### 1.3 Semaphores & Per-Key Concurrency (NOT Strict FIFO)

Per-key concurrency uses `solid_queue_semaphores` + `solid_queue_blocked_executions` ([semaphore.rb](https://github.com/rails/solid_queue/blob/main/app/models/solid_queue/semaphore.rb), local `sources/solid-queue/app__models__solid_queue__semaphore.rb` L18–103; [blocked_execution.rb](https://github.com/rails/solid_queue/blob/main/app/models/solid_queue/blocked_execution.rb), local `sources/solid-queue/app__models__solid_queue__blocked_execution.rb` L13–62):

- **Acquire (`Semaphore::Proxy#wait`, L35–60):** Row-locks `Semaphore.lock.find_by(key: key)`. If present and `value > 0`, runs `UPDATE solid_queue_semaphores SET value = value - 1, expires_at = ? WHERE key = ? AND value > 0`. If absent, calls `create_unique_by` (`INSERT ... ON CONFLICT (key) DO NOTHING` where supported, else `create!` rescuing `RecordNotUnique`) with `value: limit - 1`.
- **Safe release (`Semaphore::Proxy#signal`, L72–85):** Increments `value` strictly by `job.acquired_semaphore_id` (not just `key`), so if a job's original semaphore expired and was replaced by a new row for the same key, the late finisher cannot over-increment the new semaphore!
- **Unblocking (`BlockedExecution.release_one`, L27–35, L46–62):** Locks one blocked row via `index_solid_queue_blocked_executions_for_release(concurrency_key, priority, job_id)` with `non_blocking_lock`, acquires the semaphore, inserts into `ready_executions`, and destroys the blocked row. Expired blocked rows are swept by the dispatcher as a failsafe (`unblock(limit)`, L13–19).
- **Explicit caveats documented in source:**
  1. **NOT strict FIFO:** *"Note that there's no guarantee about the order of execution, only about jobs being performed at the same time (overlapping)."* ([README.md](https://github.com/rails/solid_queue/blob/main/README.md) L550).
  2. **Heavy overhead & breaks bulk enqueue:** Concurrency-controlled jobs must be enqueued 1-by-1 and add semaphore/blocked-table churn ([README.md](https://github.com/rails/solid_queue/blob/main/README.md) L624, L646).

### 1.4 Compatibility Verdict (Solid Queue)

- **PgBouncer / AWS RDS Proxy:** **Fully compatible.** Uses only short transactions with row-level `FOR UPDATE SKIP LOCKED` / `SELECT ... FOR UPDATE`; zero advisory locks, zero `LISTEN/NOTIFY`, zero session state.
- **SQLite WAL:** **Compatible for smaller apps** (sequential writes, separate `production_queue.sqlite3` recommended to isolate write contention; `README.md` L65–68, L190).
- **Cloudflare D1:** **Incompatible as written** (requires interactive transactions across select + insert + delete).

---

## 2. Wolverine (`JasperFx/wolverine`, branch `main`)

Wolverine is an extraordinarily rich source of **battle-tested PostgreSQL and SQLite production failure modes**, documented inline with GitHub issue numbers across its schema, transport, and durability code.

### 2.1 `ServerlessWithOutbox` Settled Decisions (GH-5016 / GH-5017)

In [`.claude/docs/serverless_with_outbox_decisions.md`](https://github.com/JasperFx/wolverine/blob/main/.claude/docs/serverless_with_outbox_decisions.md) (local `sources/wolverine/.claude__docs__serverless_with_outbox_decisions.md` L1–61):
- **Fast-path inline send + batch delete (L8–17):** Under `DurabilityMode.ServerlessWithOutbox`, every sending endpoint quietly gets `"DurableInline"`: **"Persist in the transaction, send inline after commit, batch-delete the outbox rows."**
- **No node registry required:** Rows are stored with `owner_id = 0` (`Durability.OutgoingOwnerId`, [`MessageDatabase.Outgoing.cs`](https://github.com/JasperFx/wolverine/blob/main/src/Persistence/Wolverine.RDBMS/MessageDatabase.Outgoing.cs) L23–25).
- **60-second `OutboxStaleTime` default (L32–43):** Recovery queries `owner_id = 0 AND timestamp <= @stale`. The 60-second grace window matches Cloud Scheduler's 1-minute minimum and stops a durability sweep from racing a live request still sending its row inline.
- **Partial index on `timestamp` (L45–55 + [`OutgoingEnvelopeTable.cs`](https://github.com/JasperFx/wolverine/blob/main/src/Persistence/Wolverine.Postgresql/Schema/OutgoingEnvelopeTable.cs) L39–48):** Initially proposed as opt-in in GH-5017, promoted to always-provisioned in Wolverine 7.0 (GH-5193) as a partial index `WHERE owner_id = 0`.

### 2.2 Outbox, Inbox, Dead-Letter & Queue Schemas (PostgreSQL)

- **`OutgoingEnvelopeTable`** ([`OutgoingEnvelopeTable.cs`](https://github.com/JasperFx/wolverine/blob/main/src/Persistence/Wolverine.Postgresql/Schema/OutgoingEnvelopeTable.cs), local `sources/wolverine/src__Persistence__Wolverine.Postgresql__Schema__OutgoingEnvelopeTable.cs` L8–73):
  - Columns: `id uuid PK`, `owner_id int NOT NULL`, `destination text NOT NULL`, `deliver_by timestamptz`, `body bytea NOT NULL`, `attempts int DEFAULT 0`, `message_type text NOT NULL`, `timestamp timestamptz DEFAULT clock_timestamp()`.
  - **Critical PG Bug Lesson — GH-5056 (L10–17):** `timestamp` MUST default to **`clock_timestamp()`**, NOT `now()`! `now()` returns transaction start time; a transaction running longer than `OutboxStaleTime` before writing its outbox row immediately looked stale upon commit and raced with recovery.
  - **Critical PG Bug Lesson — GH-4663 ([`PostgresqlMessageStore.cs`](https://github.com/JasperFx/wolverine/blob/main/src/Persistence/Wolverine.Postgresql/PostgresqlMessageStore.cs) L354–389):** Never use `(now() at time zone 'utc')` as default for a `timestamptz` column — it yields a `timestamp without time zone` that PostgreSQL re-interprets in the session's timezone, breaking UTC stale-time comparisons on non-UTC servers!
  - **Three surgical partial indexes (L41–71):**
    - `idx_wolverine_outgoing_envelopes_stale(timestamp) WHERE owner_id = 0` (serverless/stale sweep)
    - `idx_wolverine_outgoing_envelopes_owner(owner_id) WHERE owner_id <> 0` (GH-3971: replaced `owner_id <> 0 AND owner_id NOT IN (...)` full scan with recursive CTE loose index scan [`DistinctOwnerIdsSql`, `PostgresqlMessageStore.cs` L290–312] + `owner_id IN (<dead>)`)
    - `idx_wolverine_outgoing_envelopes_recover(destination) WHERE owner_id = 0` (GH-4316)
- **`IncomingEnvelopeTable`** ([`IncomingEnvelopeTable.cs`](https://github.com/JasperFx/wolverine/blob/main/src/Persistence/Wolverine.Postgresql/Schema/IncomingEnvelopeTable.cs) L9–122):
  - Columns: `id uuid`, `status text`, `owner_id int`, `execution_time timestamptz`, `attempts int`, `body bytea`, `message_type text`, `received_at text` (part of PK under `IdAndDestination`), `keep_until timestamptz`, `group_id text`, `timestamp timestamptz DEFAULT now()`.
  - **5 partial indexes (L64–110):** `owner_id WHERE owner_id <> 0`, `received_at WHERE status = 'Incoming' AND owner_id = 0`, `keep_until WHERE status = 'Handled'`, `execution_time WHERE status = 'Scheduled'`, `group_id WHERE status = 'Scheduled'`.
  - **Cautionary Tale on List Partitioning by `status` (GH-4216, GH-5519, GH-6176):** `EnableInboxPartitioning` (`PARTITION BY LIST (status)` -> `incoming`/`scheduled`/`handled`) is **OFF by default** ([`MessageDatabase.Incoming.cs`](https://github.com/JasperFx/wolverine/blob/main/src/Persistence/Wolverine.RDBMS/MessageDatabase.Incoming.cs) L684–688) because adding `status` to the PK broke global uniqueness across partitions, forcing multi-statement `DELETE`+`UPDATE` mark-as-handled workarounds (`MessageDatabase.Incoming.cs` L300–418) and `_discardSupersededScheduledSql` (`PostgresqlMessageStore.cs` L147–168). *(Key contrast: partitioning by **queue/stream name** does NOT move rows across partitions or weaken per-queue keys — partitioning by mutable `status` does!)*
- **`DeadLettersTable`** ([`DeadLettersTable.cs`](https://github.com/JasperFx/wolverine/blob/main/src/Persistence/Wolverine.Postgresql/Schema/DeadLettersTable.cs) L8–87): Carries failure fingerprinting (`failure_group`, `failure_title`, `failed_at`, `first_failed_at`, `replay_count`, `tag`, `saga_id`) plus partial indexes `WHERE replayable = true` (GH-3279) and `WHERE expires is not null`.
- **`PostgresqlQueue` & `QueueOrderingColumn`** ([`PostgresqlQueue.cs`](https://github.com/JasperFx/wolverine/blob/main/src/Persistence/Wolverine.Postgresql/Transport/PostgresqlQueue.cs) L36–54; [`QueueOrderingColumn.cs`](https://github.com/JasperFx/wolverine/blob/main/src/Persistence/Wolverine.Postgresql/Transport/QueueOrderingColumn.cs) L10–24):
  - Each queue creates two tables shortened safely to ≤63 chars (`PostgresqlIdentifier.Shorten` with FNV-1a hash, GH-2942): `wolverine_queue_<name>` and `wolverine_queue_<name>_scheduled`.
  - `QueueOrderingColumn` adds `queue_order bigint NOT NULL` auto-number identity (via `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`) to break timestamp ties deterministically.

### 2.3 Locking, Dequeue SQL & Production Failure Modes (PostgreSQL)

1. **Single-CTE Atomic Pop (eliminating temp tables, GH-4334):** [`PostgresqlQueueListener.cs`](https://github.com/JasperFx/wolverine/blob/main/src/Persistence/Wolverine.Postgresql/Transport/PostgresqlQueueListener.cs) L100–120 (buffered) & L432–473 (durable) replaced `CREATE TEMP TABLE temp_pop_<queue>` (which caused `pg_class`/`pg_attribute` catalog churn and prevented plan reuse!) with a single CTE:
   ```sql
   WITH popped AS (
       DELETE FROM wolverine_queue_orders
       WHERE CTID IN (
           SELECT ctid FROM wolverine_queue_orders
           ORDER BY timestamp, queue_order LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       RETURNING id, body, message_type, keep_until, timestamp, queue_order
   ), inserted AS (
       INSERT INTO wolverine_incoming_envelopes (id, status, owner_id, body, message_type, received_at, keep_until)
       SELECT id, 'Incoming', $2, body, message_type, '...', keep_until FROM popped
       WHERE NOT EXISTS (SELECT 1 FROM wolverine_incoming_envelopes existing WHERE ...)
       ON CONFLICT DO NOTHING
       RETURNING id
   )
   SELECT popped.id, popped.body, inserted.id IS NULL
   FROM popped LEFT JOIN inserted ON inserted.id = popped.id
   ORDER BY popped.timestamp, popped.queue_order;
   ```
   - **Critical SQL detail (L102–103, L437–438):** `DELETE ... RETURNING` does **NOT** guarantee returning rows in the subquery's `ORDER BY` order — Wolverine explicitly re-applies `ORDER BY timestamp, queue_order` on the outer `SELECT`!
2. **Preventing `UPDATE ... FROM` Deadlocks with `AS MATERIALIZED` (GH-5073):** In [`PostgresqlMessageStore.cs`](https://github.com/JasperFx/wolverine/blob/main/src/Persistence/Wolverine.Postgresql/PostgresqlMessageStore.cs) L728–760, `TryClaimIncomingAsync` uses:
   ```sql
   WITH claimable AS MATERIALIZED (
     SELECT target.id, target.received_at FROM ... target
     JOIN unnest(@ids, @uris) AS due(id, received_at) ON ...
     WHERE target.owner_id = 0 AND target.status = 'Incoming'
     FOR UPDATE OF target SKIP LOCKED
   )
   UPDATE ... target SET owner_id = @owner FROM claimable WHERE ... RETURNING target.id, target.received_at;
   ```
   Without `FOR UPDATE SKIP LOCKED`, concurrent `UPDATE ... FROM unnest()` deadlocked (`40P01`) on most attempts; without `MATERIALIZED`, PostgreSQL could fold the CTE and re-evaluate the lock subquery!
3. **Commit-Ambiguity Recovery (GH-5015):** [`PostgresqlQueueListener.cs`](https://github.com/JasperFx/wolverine/blob/main/src/Persistence/Wolverine.Postgresql/Transport/PostgresqlQueueListener.cs) L489–652 holds the explicit transaction open until the client finishes reading all rows (preventing autocommit + read-timeout stranding), and if `CommitAsync` throws an uncertain error, runs `SELECT id FROM queue WHERE id = ANY(?) FOR UPDATE` to **wait out** any still-committing server transaction before releasing `owner_id = 0` in the inbox.
4. **Atomic Outbox-to-Queue Move (GH-5107) & Fenced Retries (GH-5426):** [`PostgresqlQueueSender.cs`](https://github.com/JasperFx/wolverine/blob/main/src/Persistence/Wolverine.Postgresql/Transport/PostgresqlQueueSender.cs) L76–86 atomically deletes from outbox and inserts into queue in one `WITH moved AS (DELETE ... RETURNING ...) INSERT ... UNION ALL ... WHERE NOT EXISTS (SELECT 1 FROM moved)` statement. `ScheduleRetryAsync` (L143–194) fences retry scheduling on `DELETE FROM incoming WHERE id = :id AND owner_id = :owner` returning >0 rows.
5. **Bounded `ctid` Maintenance Batches & `reltuples` Count Gate:** [`PostgresqlMessageStore.cs`](https://github.com/JasperFx/wolverine/blob/main/src/Persistence/Wolverine.Postgresql/PostgresqlMessageStore.cs) L252–288, L314–325 bounds cleanup/reassignment via `WHERE ctid IN (SELECT ctid ... LIMIT batchSize)`. `FetchCountsAsync` (L55–70, L472–527) gates `pg_class.reltuples` estimates below `ExactCountThreshold = 10_000` with exact `count(*)` because PG autoanalyze never re-analyzes small tables (`50 + 0.1 * reltuples`).
6. **`PostgresqlQueueFence` (GH-6331) — RDS Proxy / PgBouncer Hazard:** [`PostgresqlQueueFence.cs`](https://github.com/JasperFx/wolverine/blob/main/src/Persistence/Wolverine.Postgresql/Transport/PostgresqlQueueFence.cs) L8–63 acquires a **session-level** `pg_try_advisory_lock(@key)` on a dedicated `NpgsqlConnection`, runs every exclusive-queue pop through that connection (`PostgresqlQueueListener.cs` L389–411), unlocks with `pg_advisory_unlock`, and calls `NpgsqlConnection.ClearPool(connection)` on discard!
   - **Compatibility impact:** Session-level advisory locks **pin connections in AWS RDS Proxy** and **break completely under PgBouncer transaction pooling**. By contrast, `PollForScheduledMessagesAsync` (`PostgresqlMessageStore.cs` L846–856) uses transaction-scoped `TryGetGlobalTxLock` (`pg_try_advisory_xact_lock`) with an explicit GH-3664 warning to keep the transaction short so open transactions never stall sequence gap-liveness / `xmin`.

### 2.4 SQLite Transport & Durability Limitations

From [`docs/guide/durability/sqlite.md`](https://github.com/JasperFx/wolverine/blob/main/docs/guide/durability/sqlite.md) (local `sources/wolverine/docs__guide__durability__sqlite.md`) and [`DatabaseSettings.cs`](https://github.com/JasperFx/wolverine/blob/main/src/Persistence/Wolverine.RDBMS/DatabaseSettings.cs) L77–109:
- **No in-memory SQLite durability (L68–71, L118–119):** Intentionally rejected; must use file-backed SQLite.
- **No native schemas → table-name prefixing (L305–343, L377–405, GH-3943):** SQLite only knows `main`/`temp`/attached DBs, so Wolverine folds `SchemaName` / `PrefixName` into table names (`reporting_wolverine_queue_orders`).
- **No native advisory locks → `wolverine_locks` table emulation (L359–364):** Emulates distributed locks by inserting/deleting rows in a shared `wolverine_locks` table.
- **Deterministic Ordering with 1-second timestamps (L258–290):** SQLite's `datetime('now')` only has **1-second precision**, so same-second ties are the normal case! Wolverine breaks ties with SQLite's implicit `rowid` (`ORDER BY timestamp, rowid` and `ORDER BY execution_time, rowid`) with **zero added columns** — SQLite automatically stores `rowid` inside every secondary index entry (`idx_<table>_timestamp`), avoiding a sort!
- **Explicit transaction requirement (`MessageDatabase.Incoming.cs` L722–728):** `Microsoft.Data.Sqlite` autocommits per statement in multi-statement batches, so multi-row batches must wrap in explicit `BEGIN ... COMMIT`.
- **Concurrency ceiling (L341–342, L465–470):** File-level single-writer locking; Wolverine explicitly recommends PostgreSQL or SQL Server for high write throughput.

---

## 3. Watermill SQL (`ThreeDotsLabs/watermill-sql`, branch `master`)

**Important source-audit correction:** Checking [`_repo_tree_filtered.txt`](https://github.com/ThreeDotsLabs/watermill-sql/tree/master/pkg/sql) (local `sources/watermill-sql/_repo_tree_filtered.txt` L1–18) and `_fetch_summary.json` L96–117 confirms **`ThreeDotsLabs/watermill-sql` supports PostgreSQL and MySQL ONLY** — it has **no SQLite schema or offsets adapter**.

### 3.1 Offset Adapter vs. Queue Adapter (PostgreSQL)

Watermill SQL exposes two fundamentally different PostgreSQL storage designs behind the same `Publisher`/`Subscriber` interface:

| Feature | Offset Adapter (`DefaultPostgreSQLSchema` + `DefaultPostgreSQLOffsetsAdapter`) | Queue Adapter (`PostgreSQLQueueSchema` + `PostgreSQLQueueOffsetsAdapter`) |
| :--- | :--- | :--- |
| **Source Files** | [`schema_adapter_postgresql.go`](https://github.com/ThreeDotsLabs/watermill-sql/blob/master/pkg/sql/schema_adapter_postgresql.go) (L18–255), [`offsets_adapter_postgresql.go`](https://github.com/ThreeDotsLabs/watermill-sql/blob/master/pkg/sql/offsets_adapter_postgresql.go) (L16–88) | [`queue_schema_adapter_postgresql.go`](https://github.com/ThreeDotsLabs/watermill-sql/blob/master/pkg/sql/queue_schema_adapter_postgresql.go) (L20–162), [`queue_offsets_adapter_postgresql.go`](https://github.com/ThreeDotsLabs/watermill-sql/blob/master/pkg/sql/queue_offsets_adapter_postgresql.go) (L10–67) |
| **Message Table DDL** | `"offset" BIGSERIAL`, `"uuid" VARCHAR(36)`, `"created_at" TIMESTAMP`, `"payload" JSON/BYTEA`, `"metadata" JSON`, `"transaction_id" xid8 NOT NULL`, **`PRIMARY KEY ("transaction_id", "offset")`** (L52–62) | `"offset" SERIAL PRIMARY KEY` *(32-bit int!)*, `"uuid" VARCHAR(36)`, `"payload" JSON/BYTEA`, `"metadata" JSON`, `"acked" BOOLEAN NOT NULL DEFAULT FALSE`, `"created_at" TIMESTAMPTZ` (L43–52). **No index on `acked`!** |
| **Offsets Table DDL** | `watermill_offsets_<topic>(consumer_group VARCHAR(255) PK, offset_acked BIGINT, last_processed_transaction_id xid8 NOT NULL)`, pre-seeded with `(group, 0, '0')` via `BeforeSubscribingQueries` so `FOR UPDATE` has a row to lock (`offsets_adapter_postgresql.go` L24–30, L73–88) | None (`SchemaInitializingQueries` returns empty; rejects non-empty `ConsumerGroup` with error/panic) |
| **Insert** | Writes `pg_current_xact_id()` into `transaction_id` (`schema_adapter_postgresql.go` L99) | Plain `INSERT (uuid, payload, metadata)` (`queue_schema_adapter_postgresql.go` L59) |
| **Select & Locking** | Directly cites Oskar's article `https://event-driven.io/en/ordering_in_postgres_outbox/` (L115)! Wraps `WITH last_processed AS (SELECT ... FROM offsets WHERE consumer_group=$1 FOR UPDATE)` inside a subquery (fixing PG planner mis-estimation from **185ms → 0.78ms**, EXPLAIN documented L127–177), filtering `((transaction_id = last_tx AND "offset" > offset_acked) OR transaction_id > last_tx) AND transaction_id < pg_snapshot_xmin(pg_current_snapshot()) ORDER BY transaction_id ASC, "offset" ASC LIMIT 100` (L178–203) | `SELECT "offset", uuid, payload, metadata FROM table WHERE acked = false [AND customWhere] ORDER BY "offset" ASC LIMIT 100 FOR UPDATE` (L111–118). **NO `SKIP LOCKED`!** Competing consumers block each other; **NO `xid8`/`pg_snapshot_xmin`**, so concurrent commits can be skipped or seen out of order! |
| **Ack** | `INSERT INTO offsets ... ON CONFLICT (consumer_group) DO UPDATE SET offset_acked = ..., last_processed_transaction_id = ...` (`offsets_adapter_postgresql.go` L49–60) | If `DeleteOnAck`: `DELETE FROM table WHERE "offset" = ANY($1)`. Else: `UPDATE table SET acked = TRUE WHERE "offset" = ANY($1)` (`queue_offsets_adapter_postgresql.go` L40–44) |
| **Schema Init Lock** | `SELECT pg_advisory_xact_lock(hash("schema_init:watermill"))` inside tx (`schema_adapter_postgresql.go` L65–74) | None |
| **Consumer Groups & Rewind** | **Yes** (append-only, never deletes, multiple groups, full rewind) | **No** (single consumer, deletes or soft-marks `acked = true`) |

### 3.2 Subscriber Long-Transaction Architecture & `DelayedRequeuer`

- **Long-lived `REPEATABLE READ` transaction across handlers ([`subscriber.go`](https://github.com/ThreeDotsLabs/watermill-sql/blob/master/pkg/sql/subscriber.go), local `sources/watermill-sql/pkg__sql__subscriber.go` L271–455):**
  - `query()` opens a `REPEATABLE READ` transaction (`SubscribeIsolationLevel()`, `schema_adapter_postgresql.go` L248–251), executes `SelectQuery` (taking `FOR UPDATE` locks), dispatches every message in the batch sequentially through `out <- msg` (injecting the active `tx` into `msgCtx` via `setTxToContext` at L449–450 so handlers can do exactly-once DB work), waits for `msg.Acked()` / `msg.Nacked()` up to `AckDeadline` (default 30s, L69–72), and only executes `AckMessageQuery` and `tx.Commit()` after the entire batch finishes!
  - **Self-documented `pg_snapshot_xmin` hazard (`subscriber.go` L32–34):** *"Warning: when ack deadline is disabled, messages which are not acked may block PostgreSQL subscriber from reading new messages due to not increasing `pg_snapshot_xmin(pg_current_snapshot())` value."*
  - **Pooler & scalability hazard:** Holding an open transaction across external side effects (HTTP calls, Kafka/SQS publish) pins a backend connection in PgBouncer/RDS Proxy for the entire handler duration and holds back MVCC vacuum `xmin` across the database.
  - **63-byte table name warning (`subscriber.go` L565–586):** Logs a warning if PostgreSQL will silently truncate a table name >63 bytes (causing topics with shared prefixes to collide on one table).
- **`DelayedRequeuer` ([`delayed_requeuer.go`](https://github.com/ThreeDotsLabs/watermill-sql/blob/master/pkg/sql/delayed_requeuer.go), local `sources/watermill-sql/pkg__sql__delayed_requeuer.go` L97–143):**
  - Implements delayed retries without modifying the main schema by composing `PoisonQueue` + `DelayOnError` middleware (default 10s interval) writing failed messages to a dedicated `"requeue"` topic via `NewDelayedPostgreSQLPublisher`, drained by `NewDelayedPostgreSQLSubscriber` (`DeleteOnAck: true`) which republishes back to the original topic stored in `PoisonedTopicKey` metadata.

---

## 4. Liteque (`karakeep-app/liteque`, branch `main`)

### 4.1 SQLite Schema & Indexing Pitfalls

Defined in [`src/schema.ts`](https://github.com/karakeep-app/liteque/blob/main/src/schema.ts) (local `sources/liteque/src__schema.ts` L15–55), [`0000_wonderful_talisman.sql`](https://github.com/karakeep-app/liteque/blob/main/src/drizzle/0000_wonderful_talisman.sql) (L1–18), and [`0004_dequeue_index.sql`](https://github.com/karakeep-app/liteque/blob/main/src/drizzle/0004_dequeue_index.sql) (L1):

```sql
-- Core columns (after migrations 0000..0004)
CREATE TABLE tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  queue TEXT NOT NULL,
  payload TEXT NOT NULL,
  createdAt INTEGER NOT NULL,              -- Unix SECONDS ({ mode: "timestamp" })
  availableAt INTEGER,                     -- Unix MILLISECONDS ({ mode: "timestamp_ms" })
  status TEXT DEFAULT 'pending' NOT NULL,  -- 'pending' | 'running' | 'pending_retry' | 'failed'
  expireAt INTEGER,                        -- Unix SECONDS ({ mode: "timestamp" })
  allocationId TEXT NOT NULL,              -- Lease fencing token
  numRunsLeft INTEGER NOT NULL,
  maxNumRuns INTEGER NOT NULL,
  idempotencyKey TEXT,
  priority INTEGER DEFAULT 0 NOT NULL
);
CREATE UNIQUE INDEX ... ON tasks (queue, idempotencyKey);
CREATE INDEX tasks_dequeue_idx ON tasks (queue, priority, createdAt); -- + 8 single-column indexes!
```

**Schema & Index Observations:**
1. **Heavy write amplification (10 indexes on 1 table):** 8 single-column indexes (`queue`, `status`, `expireAt`, `numRunsLeft`, `maxNumRuns`, `allocationId`, `priority`, `availableAt`) plus `tasks_dequeue_idx` and the unique idempotency index mean every `INSERT`/`UPDATE`/`DELETE` maintains 10 B-trees.
2. **Non-partial dequeue index misses `status` and `availableAt`:** `tasks_dequeue_idx(queue, priority, createdAt)` is not filtered by `WHERE status != 'failed'`. When `keepFailedJobs: true`, accumulated failed rows (or future-delayed rows) sit at the head of `(queue, priority, createdAt)` and must be scanned past on every dequeue.
3. **Mixed timestamp precision & missing tie-breaker:** `createdAt` and `expireAt` store 1-second Unix timestamps while `availableAt` stores milliseconds (`schema.ts` L10, L22, L30), and dequeue orders by `(priority ASC, createdAt ASC)` with **no `id` tie-breaker** (`queue.ts` L126).

### 4.2 Claim, Ack, Retry & Timeout Mechanics

In [`src/queue.ts`](https://github.com/karakeep-app/liteque/blob/main/src/queue.ts) (local `sources/liteque/src__queue.ts` L37–254):

- **Idempotent Enqueue (L37–64):** `INSERT INTO tasks (...) ON CONFLICT (queue, idempotencyKey) DO NOTHING RETURNING *`.
- **Smart SQLite WAL Optimization — `wasEmpty` Read-Only Idle Probe (L106–118):**
  ```ts
  if (this.wasEmpty) {
    const ready = this.db.select({ id: tasksTable.id }).from(tasksTable)
      .where(this.eligibleJobs()).limit(1).get();
    if (!ready) return null;
  }
  ```
  When the queue was empty on the previous poll, Liteque runs a **read-only** `SELECT ... LIMIT 1` before starting a `BEGIN IMMEDIATE` write transaction! Under SQLite WAL mode, idle pollers never acquire the single-writer lock and never contend with application writes.
- **Atomic Dequeue + Lease Reclaim via `BEGIN IMMEDIATE` + Fencing Token CAS (L120–196):**
  - Opens `db.transaction(..., { behavior: "immediate" })` (L194) — acquires SQLite's `RESERVED` write lock up front so concurrent workers never deadlock upgrading a read transaction to a write transaction (`SQLITE_BUSY` without retry).
  - Selects 1 eligible row (`queue = ? AND (availableAt <= now OR availableAt IS NULL) AND (status IN ('pending', 'pending_retry') OR (status = 'running' AND expireAt < now))`, L88–104).
  - If an expired `running` row has `numRunsLeft === 0`, transitions it to `failed` (if `keepFailedJobs`) or deletes it inline (L137–166), fenced on `WHERE id = ? AND allocationId = ?`.
  - Otherwise updates `status = 'running'`, `numRunsLeft = numRunsLeft - 1`, `allocationId = generateAllocationId()`, `expireAt = now + timeoutSecs`, fenced by `WHERE id = ? AND allocationId = ? RETURNING *` (L168–193), and commits immediately so handler execution runs outside any DB transaction!
- **Fenced `finalize()` (L198–229):** Deletes completed jobs (or failed jobs when `!keepFailedJobs`), or updates `status`/`availableAt`/`numRunsLeft` (with optional `refundRetry`), always guarded by `WHERE id = ? AND allocationId = ?` so a slow worker whose lease already expired cannot clobber a reclaimed execution!

### 4.3 Compatibility Verdict (Liteque)

- **SQLite WAL:** **Very good** (`wasEmpty` read-only idle probe + `BEGIN IMMEDIATE` + short tx + `allocationId` fencing). Needs index trimming and `id` tie-breaker.
- **Cloudflare D1:** **Incompatible as written.** Relies on synchronous `better-sqlite3` interactive `BEGIN IMMEDIATE` transactions across `SELECT` + `UPDATE`. On D1 (`supportsTransactions = false`), claiming must collapse into a single atomic `UPDATE tasks SET ... WHERE id = (SELECT id FROM tasks WHERE ... LIMIT 1) RETURNING *` statement (or `DB.batch`).

---

## 5. Direct Concrete Comparison to Oskar's PR #332 & Emmett's PG + SQLite Requirements

Comparing these four audited codebases directly against Oskar's `EventSourcing.NetCore` PR #332 (`research-pr332-outbox-poc/findings.md`) and Emmett's dual PG + SQLite / RDS Proxy / D1 architecture (`architecture-analysis.md`):

### 5.1 Fast-Path Publish-and-Delete vs. Lease Pull

1. **Wolverine's `ServerlessWithOutbox` independently validates PR #332's exact fast-path:** Both persist in the caller's transaction (`owner_id = 0` / plain row), publish inline after commit with **zero DB locks and zero `UPDATE`s**, batch-delete accepted IDs, and rely on a **60-second grace/stale window** (`OutboxStaleTime = 60s` in Wolverine; `GracePeriod = 1 min` in PR #332) so background/cron sweeps don't race in-flight sends.
2. **Two concrete PR #332 bugs exposed by this audit:**
   - **Bug A (`now()` vs `clock_timestamp()`):** PR #332 defines `created timestamptz not null default now()` (and passes app clock on insert), whereas Wolverine GH-5056 proves any DB-defaulted PG timestamp used for stale/grace-period sweeps **must** use `clock_timestamp()`, never `now()` (transaction start time), and never `(now() at time zone 'utc')` (GH-4663). Also PR #332 lacked an index on `created` for the sweep query — Wolverine GH-5016/5193 adds a dedicated partial index on `(timestamp) WHERE owner_id = 0`.
   - **Bug B (Holding DB tx across broker I/O during sweep/subscribe):** Both PR #332's `OutboxSweep.Sweep()` and Watermill SQL's `Subscriber.query()` hold an open PG transaction + row locks while invoking external publishers/handlers. Watermill's own code (`subscriber.go` L32–34) admits this risks freezing `pg_snapshot_xmin()`, and under SQLite WAL / D1 it blocks all writers or fails outright. **Solid Queue** (`ready_execution.rb` + `claimed_execution.rb`) and **Liteque** (`queue.ts`) both prove the right fix for dual PG/SQLite engines: **short claim tx (`visible_at` + `lease_token`/`allocationId`) → commit → run side effect with zero open DB tx → fenced short ack tx (`WHERE id = ? AND lease_token = ?`)**.

### 5.2 Single-Table vs. Two-Layer Split (Candidate A vs. Candidate B)

- **Solid Queue is the strongest real-world dual-PG/SQLite proof of the Two-Layer Split (Candidate B):** Separating wide, retained payload rows (`solid_queue_jobs`) from tiny, narrow execution-state rows (`ready_executions`, `claimed_executions`) keeps polling index scans compact and eliminates MVCC dead-tuple churn on the wide payload table — **on both PostgreSQL and SQLite** — while keeping completed jobs intact for inspection/retention.
- **Wolverine warns against partitioning by mutable `status` (GH-4216/6176):** Partitioning by `queue_name` / `stream_name` (Candidate A & B in `architecture-analysis.md`) avoids cross-partition row movement and preserves PK uniqueness cleanly; never partition by mutable status.
- **Liteque warns against single-table non-partial index bloat:** If Emmett picks Candidate A (single partitioned table), keep indexes strictly minimal (covering `(queue_name, visible_at, seq)` + optional FIFO `(queue_name, stream_id, seq)`) and adopt Liteque's **`wasEmpty` read-only idle probe** on SQLite WAL so idle pollers never take `BEGIN IMMEDIATE` write locks.
- **Cloudflare D1 tie-breaker:** Neither Solid Queue nor Liteque supports Cloudflare D1 directly because both use interactive multi-statement claim transactions. Candidate A allows a **single-statement** D1 claim (`UPDATE ... WHERE seq = (SELECT seq ... LIMIT 1) RETURNING *`); Candidate B requires a 2-statement `DB.batch` (`UPDATE deliveries` + `SELECT JOIN messages`).

### 5.3 Ordering, Per-Key FIFO & Locking Across PG + RDS Proxy + SQLite

- **Global commit order (Offset mode):** Watermill SQL's Offset adapter directly implements Oskar's `event-driven.io` `(transaction_id, offset) + pg_snapshot_xmin()` design — AND contributes a **hard-won PostgreSQL planner fix** (`schema_adapter_postgresql.go` L127–203): wrapping the `WITH last_processed` + `WHERE` predicate inside a subquery turns a 185ms full index-filter scan into a 0.78ms Bitmap Index Scan! On SQLite, single-writer serialization means `INTEGER PRIMARY KEY AUTOINCREMENT` (`rowid`) already gives strict commit order with no `xid8` needed.
- **Deterministic tie-breaking & `DELETE/UPDATE ... RETURNING` order:** Wolverine proves two universal rules: (1) always re-apply `ORDER BY` on the outer `SELECT` after `DELETE/UPDATE ... RETURNING` (`PostgresqlQueueListener.cs` L102–103), and (2) on SQLite, never order solely by 1-second timestamps (`datetime('now')` / Liteque's `createdAt`); always tie-break by `seq` / `rowid` (`sqlite.md` L258–290).
- **Per-key concurrency / FIFO:** Solid Queue's `semaphores` + `blocked_executions` is **NOT strict FIFO** and explicitly warns against bulk-enqueue overhead; for Emmett's per-`stream_id` FIFO, direct head-of-line selection on `(queue_name, stream_id, seq)` + `pg_try_advisory_xact_lock` (PG) / `ROW_NUMBER()` (SQLite) is simpler, strictly FIFO, and avoids a separate semaphore table.
- **Hard RDS Proxy / PgBouncer lesson from Wolverine & Watermill:**
  - **NEVER adopt** Wolverine's `PostgresqlQueueFence` (session `pg_try_advisory_lock` + `ClearPool`) or `LISTEN/NOTIFY` on the main pool — both pin/break RDS Proxy and PgBouncer transaction pooling.
  - **DO adopt** Wolverine's `WITH claimable AS MATERIALIZED (... FOR UPDATE OF target SKIP LOCKED)` pattern (GH-5073, prevents `40P01` deadlocks and CTE folding), `pg_try_advisory_xact_lock` strictly inside ultra-short transactions (GH-3664), and bounded `ctid` batch cleanup (`PostgresqlMessageStore.cs` L252–288).
  - **DO adopt** Liteque's `wasEmpty` read-only probe + `BEGIN IMMEDIATE` + `allocationId`/`lease_token` fencing on SQLite WAL, and Wolverine's 63-byte PG identifier shortening (`PostgresqlIdentifier.Shorten`, GH-2942) + SQLite table-prefixing (`SchemaNameIsTablePrefix`, GH-3943).

### 5.4 Retention & Rewinding

- **Watermill SQL** proves you cannot get multi-consumer groups + rewind from a mutating/deleting queue table (`PostgreSQLQueueSchema` explicitly forbids consumer groups); only an append-only log + per-consumer offset table (`DefaultPostgreSQLSchema` + `DefaultPostgreSQLOffsetsAdapter`) supports rewind and fan-out on read.
- **Solid Queue** proves that keeping an immutable `jobs` table + ephemeral `ready`/`claimed` execution pointers gives **both** high-throughput `SKIP LOCKED` competing consumers **and** retention/inspection without bloating polling indexes — directly mirroring Candidate B (`emt_stream_messages` + `emt_stream_deliveries` + `emt_processors`) when Emmett needs competing consumers and rewind/retention on the *same* stream, whereas PR #332 / Candidate A cleanly serves either competing delete-on-ack queues OR retained offset streams on separate partitions/tables.
