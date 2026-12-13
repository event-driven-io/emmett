# Research Findings: Emmett RDS Proxy Issues, Locking Constraints & Read Model Rebuilding

## 1. Executive Summary

Emmett's PostgreSQL processor lock currently mixes a transaction-scoped advisory lock (`pg_try_advisory_xact_lock`) with a table-backed ownership row (`emt_processors`), which breaks cross-replica exclusivity in ways surfaced by issues `#328` and `#474`. Replacing it with session-level advisory locks (`pg_try_advisory_lock`) is a trap: it breaks completely under PgBouncer transaction pooling, pins connections under AWS RDS Proxy, and can silently leak locks if hidden inside a PL/pgSQL function (which RDS Proxy does not inspect for session state changes). Meanwhile, `emmett-sqlite` has no processor or projection locking at all today, and Cloudflare D1 lacks interactive SQL transactions (`BEGIN`/`COMMIT`/`ROLLBACK`) entirely.

For Emmett's transactional outbox and queues design, the evidence points to four concrete architectural requirements:

1. **Make durable table leases + owner/fencing checks the primary exclusivity mechanism**, not session-scoped advisory locks. Keep transaction-scoped advisory locks (`pg_try_advisory_xact_lock` / `_shared`) strictly for short-lived in-transaction coordination (such as inline projection checks or serializing simultaneous `start()` acquisitions).
2. **Extend core `ProcessorLock` with lease renewal (`renew`/heartbeat) and loss detection**, and guard every checkpoint/ack write with the owner ID (or monotonic fencing token) so evicted instances roll back instead of causing split-brain writes (`#382`, `#474`).
3. **Separate append-only log/outbox streams (retention + per-consumer offset/checkpoint rewinding) from destructive/competing-consumer work queues**, because deleting messages on consumption destroys blue-green read-model rebuilds, backfilling new consumers, and event-carried state transfer catch-up (`rebuilding_event_driven_read_models`).
4. **Design all SQL lock/claim primitives to work across PostgreSQL (direct, PgBouncer transaction mode, AWS RDS Proxy), `sqlite3` (WAL), Cloudflare D1 (`batch()` / single-statement atomic SQL), and Durable Objects (single-threaded actor + `storage.transaction` + Alarms).**

---

## 2. Emmett GitHub Issues & PRs Evidence

Parsed from `emmett-issues-rds-proxy.json` (4 items) and `emmett-issues-lock-outbox.json` (30 items):

| # | Type | State | Title & Key Evidence for Outbox / Queues / Locking |
| --- | --- | --- | --- |
| `#328` | Issue | Open | **`pg_try_advisory_xact_lock` in processor locks breaks with AWS RDS Proxy.** Reports that `emt_try_acquire_processor_lock` uses `pg_try_advisory_xact_lock`, which AWS RDS Proxy does not pin, allowing multiple replicas to run the same processor. The issue initially suggested switching to session-level `pg_try_advisory_lock`, but subsequent discussion (summarized in PR `#382`) moved toward hoisting a pluggable `ProcessorLock` interface + lease renewal + optional external locks (e.g. Redis). |
| `#474` | Issue | Open | **PostgreSQL processor lock: refresh ownership while idle, check the owner on checkpoint store, include the schema in the lock key.** Identifies three concrete bugs in `processorsLocks.ts`, `postgreSQLProcessorLock.ts`, and `storeProcessorCheckpoint.ts`: (1) `postgreSQLProcessorLock` caches `acquired = true` and never refreshes `last_updated` while idle, so after `lockTimeoutSeconds` (300s) another replica steals the row while the first keeps polling; (2) `store_processor_checkpoint` ignores `p_processor_instance_id`, letting an evicted instance overwrite the new owner's checkpoint; (3) the lock key omits the database schema, causing false lock contention across schemas. Explicitly notes that fixing (1) and (2) makes ownership rely on the `emt_processors` row rather than the advisory lock, limiting `#328`'s failure mode. References `.NET` reference implementation in `oskardudycz/EventSourcing.NetCore#332`. |
| `#382` | PR | Closed | **Hoist processor locking into a core `ProcessorLock` interface.** First of ~3 planned PRs from `#328`. Added `ProcessorLock<HandlerContext>` (`tryAcquire`, `release`) and `LockAcquisitionPolicy` (`fail` / `skip` / `retry`) to `@event-driven-io/emmett`, moving lock lifecycle & retries into core `MessageProcessor` so PG, SQLite, MongoDB, and ESDB share one pluggable lock seam. Explicitly deferred leases, `renew`/heartbeat, loss handling, and a Redis lock to follow-up PRs. |
| `#461` | PR | Closed | **Replaced the Prisma Data Proxy advice in the FAQ with connection pooling guidance that was checked.** Tested Emmett (`0.42.5` & `0.43.0-rc.3`) against Prisma Postgres direct vs. transaction-mode pooled connection strings: schema setup, expected-version appends (8 concurrent writers), inline Pongo projections, long-running consumers, and second-consumer refusal all matched. Documented in `src/docs/resources/faq.md` (line 408) that Emmett keeps advisory locks transaction-scoped and polls instead of using `LISTEN`. |
| `#282` | PR | Closed | **Refactored Emmett subscription tables to prepare them to advanced checkpointing strategies.** Renamed subscriptions to `emt_processors`, changed checkpoints to padded strings, added `status` and `processor_instance_id`, added `emt_projections`, and applied column-tetris alignment. |
| `#286` | PR | Closed | **Added the blue-green strategy for the PostgreSQL projection rebuild and locking for multiple instances.** Implemented hybrid advisory-lock + `emt_projections` status locking described in Oskar's `rebuilding_event_driven_read_models` article. |
| `#339` | PR | Closed | **Fixed acquiring the processor lock of crashed processor.** Replaced `now()` with `clock_timestamp()` in `emt_try_acquire_processor_lock` because PostgreSQL's `now()` is frozen at transaction start, which broke lease-timeout comparisons during retries inside a transaction. Critical rule for all SQL lease checks. |
| `#429` / `#468` | Issue / PR | Closed | **Option to fail the append when an inline projection is skipped because its lock is held.** Added `projections: { register, onInlineLockNotAcquired: 'fail' | 'skip' }`, structured warning logs, and the `emmett.projection.lock_not_acquired.count` counter. Shows that silent skips during rebuilds/locking must be observable and configurable. |
| `#438` / `#444` / `#446` | Issue / PRs | Closed | **Processor rollback on handler error + retry policy in a new transaction.** Fixed PostgreSQL and SQLite processing scopes to roll back handler writes when a batch fails (`{ success: false, result }`), and added processor-level `retry` that closes the transaction before backing off so SQLite's database write lock (and PG transactions) are never held open across network outages. Explicitly documents stores that cannot roll back: in-memory, MongoDB, EventStoreDB, and **Cloudflare D1**. |
| `#442` | Issue | Open | **A message store abstraction for streams that hold commands, keeping the event store events-only.** Proposes `MessageStore` alongside events-only `EventStore` because workflow inboxes, outboxes, worker queues, and inter-module channels store commands (`message_kind = 'C'`) alongside events (`'E'`). Directly frames where transactional outbox and queues fit in Emmett's core abstractions. |
| `#378` | PR | Closed | **Add missing `emt_messages` index for the consumer poll query.** Idle polling without `(transaction_id, global_position)` caused **91% of total Aurora CPU load at ~100k rows** because every idle 1-second poll sequentially scanned and sorted the table. Adding `(transaction_id, global_position)` reduced reads from 312 buffers + Sort to 2–5 buffers. Also documents Dumbo migration-hash immutability and partitioned `CREATE INDEX` write-lock caveats. |
| `#417` | PR | Closed | **Schema migrations alignment.** Ensures runtime roles with DML-only permissions (no `CREATE` privilege) can run Emmett consumers/projections without triggering DDL at startup across PostgreSQL, `sqlite3`, D1, and Durable Objects. Outbox/queue tables must follow this same Dumbo `schemaComponent` migration model. |

---

## 3. Codebase Audit: How PostgreSQL Locking Actually Works Today

Auditing `src/packages/emmett-postgresql/src/eventStore/` and `src/packages/emmett/src/processors/` reveals the exact mechanics behind `#328`, `#461`, and `#474`:

### 3.1 Inline Projection Lock (`projectionsLocks.ts`, `postgreSQLProjection.ts`)

`emt_try_acquire_projection_lock` runs inside the `appendToStream` transaction:

- Calls `pg_try_advisory_xact_lock_shared(p_lock_key)` (transaction-scoped shared lock).
- Reads `status = 'active'` from `emt_projections` (defaulting to `true` if no row exists yet).
- **Proxy safety:** Fully safe under both PgBouncer transaction pooling and AWS RDS Proxy because the shared lock only needs to survive until the append transaction commits.

### 3.2 Async Processor Lock (`processorsLocks.ts`, `postgreSQLProcessorLock.ts`, `postgreSQLProcessor.ts`, `processors.ts`)

`MessageProcessor.start()` (`src/packages/emmett/src/processors/processors.ts:1349-1427`) calls `lock.tryAcquire(context)` inside a single `processingScope` transaction (`pool.withTransaction(...)`), reads the checkpoint, and **immediately commits that transaction**.

Inside `emt_try_acquire_processor_lock` (`src/packages/emmett-postgresql/src/eventStore/schema/processors/processorsLocks.ts:36-62`):

1. Calls `pg_try_advisory_xact_lock(p_lock_key)` (line 37) — **transaction-scoped**, so PostgreSQL automatically releases this advisory lock as soon as the `start()` transaction commits milliseconds later (even on a direct PostgreSQL connection without any proxy!).
2. Upserts `emt_processors` setting `processor_instance_id = p_processor_instance_id`, `status = 'running'`, `last_updated = clock_timestamp()` only if unowned, already owned by this instance, `status = 'stopped'`, or `last_updated < v_current_time - lockTimeoutSeconds`.
3. If `p_projection_name IS NOT NULL`, upserts `emt_projections` setting `status = 'async_processing'`.
4. On release, `emt_release_processor_lock` (line 129) calls `PERFORM pg_advisory_unlock(p_lock_key);` — a **session-level** unlock that is a no-op because line 37 acquired a **transaction-level** lock!

### 3.3 Why `#328`, `#461`, and `#474` All Make Sense Together

- **Why PR `#461` saw the second consumer refused on Prisma Postgres:** Immediately after replica A runs `start()`, `emt_processors` has `status = 'running'` and a fresh `last_updated`. Replica B's `ON CONFLICT DO UPDATE ... WHERE ...` matches zero rows while `last_updated` is within 300s, so replica B gets `acquired = false`.
- **Why `#328` and `#474` break in production (with or without RDS Proxy):**
  1. Because `pg_try_advisory_xact_lock` releases at the end of `start()`, **no advisory lock is held while the processor actually runs or rebuilds**. Inline projections only pause during a rebuild because of `emt_projections.status = 'async_processing'`, not because an exclusive advisory lock is held across batches.
  2. `postgreSQLProcessorLock` (`postgreSQLProcessorLock.ts:49,72-75`) caches `let acquired = false` in memory and returns `true` (`reused`) on subsequent `tryAcquire` calls without querying PostgreSQL.
  3. Only `store_processor_checkpoint` updates `last_updated`. When no new messages arrive for > `lockTimeoutSeconds` (300s), `last_updated` expires; replica B legally steals the `emt_processors` row, while replica A never notices.
  4. `store_processor_checkpoint` (`storeProcessorCheckpoint.ts:33-41`) accepts `p_processor_instance_id` as a parameter but **never checks it in the `WHERE` clause** (and `postgreSQLCheckpointer.store` in `postgreSQLProcessor.ts:234-241` does not even pass `processorInstanceId`!). When messages resume, both replica A and replica B process them and overwrite each other's checkpoints.
  5. `toProcessorLockKey` / `toProjectionLockKey` omit `databaseSchemaName`, so identical processor/projection IDs in different schemas contend on the same 64-bit advisory lock key.
- **Why `#328`'s initial idea ("switch to `pg_try_advisory_lock`") is dangerous:**
  - Under **PgBouncer transaction mode**, session advisory locks corrupt the pool: the backend is returned after `COMMIT` still holding the lock, `release` lands on a different backend and fails to unlock, and another client reusing the locked backend inherits ownership.
  - Under **AWS RDS Proxy**, top-level session advisory locks pin the connection for the session's lifetime (defeating multiplexing). Worse, AWS explicitly documents that **RDS Proxy does not detect session state changes performed inside stored functions/procedures (PL/pgSQL)** — so calling `pg_try_advisory_lock` *inside* `emt_try_acquire_processor_lock` can bypass RDS Proxy's pinning detector and silently leak session locks across multiplexed backends!

---

## 4. PostgreSQL Proxy & Connection Pooler Pinning Matrix

Verified against AWS RDS Proxy PostgreSQL documentation (*Avoiding pinning an RDS Proxy*) and PgBouncer official pooling feature matrix:

| PostgreSQL Feature / Pattern | Direct PostgreSQL | PgBouncer (Transaction Mode) | PgBouncer (Session Mode) | AWS RDS Proxy (PostgreSQL) |
| --- | --- | --- | --- | --- |
| **`pg_try_advisory_xact_lock` / `_shared`** | Works; released at `COMMIT`/`ROLLBACK`. | **Safe.** Lock lifetime matches transaction-to-backend binding. | Safe. | **Safe (does NOT pin).** AWS explicitly exempts `pg_advisory_xact_lock*` and `pg_try_advisory_xact_lock*` from pinning. |
| **`pg_advisory_lock` / `pg_try_advisory_lock`** (session-scoped) | Works for connection lifetime; released on disconnect. | **BROKEN.** Leaks lock onto pooled backend; unlock misses; other clients inherit lock. | Safe (1:1 backend per client). | **Pins connection** if called at top level (kills multiplexing). **DANGEROUS inside PL/pgSQL:** RDS Proxy does not inspect stored functions for session state changes, risking silent lock leakage. |
| **`FOR UPDATE SKIP LOCKED`** | Works (row-level, transaction-scoped). | **Safe** inside an explicit `BEGIN ... COMMIT` block. | Safe. | **Safe (does NOT pin).** Standard MVCC row locks released at transaction end. |
| **Table lease + fencing token** (`UPDATE ... WHERE owner = $1 AND lease_until > clock_timestamp() RETURNING`) | Works; crash-safe via lease expiry. | **Safe.** Pure DML inside short transactions; zero session state. | Safe. | **Safe (does NOT pin).** Pure DML; zero session state; works across Lambda / serverless replicas. |
| **`SET` / `set_config(...)`** | Session-scoped. | **BROKEN** (leaks to other clients on same backend). | Safe. | **Pins connection.** PostgreSQL on RDS Proxy has NO session-pinning filters (unlike MySQL). Note: even `set_config(name, val, true)` pins! |
| **`SET LOCAL`** (inside explicit `BEGIN ... COMMIT`) | Transaction-scoped. | **Safe** inside explicit transaction block. | Safe. | **Safe (does NOT pin)** when used strictly inside an explicit `BEGIN ... COMMIT` block. |
| **Prepared statements** (`PREPARE` / protocol-level) | Works. | **Protocol-level safe on PgBouncer 1.21+** (`max_prepared_statements`, default on in 1.24+). Raw SQL `PREPARE` still breaks. | Safe. | **Pins connection** for both SQL `PREPARE`/`EXECUTE`/`DEALLOCATE` and extended binary-protocol named prepared statements. (Note: `node-postgres` unnamed statements do not use named prepared statements unless `name` is set.) |
| **`LISTEN` / `NOTIFY`** | Works (push wakeups). | **BROKEN (`LISTEN` unsupported).** `NOTIFY` works, `LISTEN` requires dedicated/session connection. | Safe. | **Pins connection** (`LISTEN`). Requires separate non-proxied or dedicated connection if ever used. |
| **PL/pgSQL functions** (`SELECT emt_*()`) | Works. | **Safe** as long as function body creates no persistent session state. | Safe. | **Does NOT pin**, *and RDS Proxy does not detect session state changes inside the function*. Never put session locks, `SET`, or temp tables inside PL/pgSQL functions. |
| **Sequences (`nextval` / `setval`)** | Works. | Safe for `nextval`; `currval`/`lastval` broken across transactions. | Safe. | **Caveat:** AWS docs list explicit `nextval` / `setval` calls as pinning triggers (due to session-cached `currval`/`lastval` state). `GENERATED BY DEFAULT/ALWAYS AS IDENTITY` is preferred for new tables (note: `emt_messages.global_position` currently uses `DEFAULT nextval('emt_global_message_position')`). |
| **Temporary tables (`CREATE TEMP TABLE`)** | Works (session-scoped). | **BROKEN** (unless `ON COMMIT DROP` inside one tx, still risky). | Safe. | **Pins connection** (and incompatible if created inside stored procedures expecting persistence). |

---

## 5. SQLite Driver Constraints (`sqlite3`, Cloudflare D1, Durable Objects)

### 5.1 Current Gaps in `emmett-sqlite`

Auditing `src/packages/emmett-sqlite/src/` shows:

- **No processor lock by default:** `sqliteProcessor.ts` does not create or pass any `ProcessorLock` (it only inherits the optional user-supplied `lock` option from core `@event-driven-io/emmett` added in PR `#382`).
- **No projection lock / status check:** `sqliteProjection.ts` has no `emt_projections` lock or status check during inline projections or `rebuildSQLiteProjections`.
- **Missing timestamp columns on `emt_processors`:** `src/packages/emmett-sqlite/src/eventStore/schema/tables.ts:48-58` defines `emt_processors` without `created_at` or `last_updated` (unlike PostgreSQL), so SQLite cannot currently track lease expiry without a schema migration.
- **Checkpoint bug in `storeProcessorCheckpoint.ts`:** `src/packages/emmett-sqlite/src/eventStore/schema/storeProcessorCheckpoint.ts:123-131` accepts `processorInstanceId` in `options`, never forwards it to `storeSubscriptionCheckpointSQLite`, omits `version` from the `WHERE` clause (lines 35-38, 47, 87), and compares `BigInt(current.last_processed_checkpoint) === position` (comparing `bigint` to `string` on line 95!).

### 5.2 Runtime, Transaction & Locking Matrix Across SQLite Drivers

| Capability / Constraint | `sqlite3` (Node.js local file) | Cloudflare D1 (`d1EventStoreDriver`) | Cloudflare Durable Objects (`durableObjectEventStoreDriver`) |
| --- | --- | --- | --- |
| **Dumbo defaults in Emmett** | `journal_mode = WAL`, `busy_timeout = 5000` (5s), `allowNestedTransactions: true`. | `transactionOptions: { mode: 'session_based', allowNestedTransactions: true }`; `capabilities.supportsTransactions = false`. | `allowNestedTransactions: true`; wraps `storage.transaction(async () => ...)` over local `storage.sql.exec()`. |
| **Interactive transactions & rollback** | Real SQLite transactions with full rollback. | **NO SQL transactions (`BEGIN`/`COMMIT`/`ROLLBACK` rejected by D1).** Dumbo's `session_based` mode uses `withSession()` where `commit()` and `rollback()` are **no-ops** (`dumbo/dist/cloudflare.cjs:3311-3323`). Only `execute.batchCommand([...])` (`env.DB.batch`) is atomic! | Real transactional rollback via `storage.transaction(...)` (throws on `{ success: false }` to abort). Also natively has sync `transactionSync`. |
| **Locking granularity** | **Database-level single writer** (WAL allows concurrent readers, 1 writer at a time). No row locks, no `SKIP LOCKED`, no advisory locks. | **Single-threaded per D1 database** (backed by one DO). Requests queue sequentially; slow/long batches cause overload rejections. No advisory locks, no `SKIP LOCKED`. | **Single-threaded actor per DO instance** with input/output gates. Local synchronous SQLite (`sql.exec`), zero network RTT. |
| **Long transaction / I/O hazard** | Holding a tx open during HTTP/broker calls or retry backoff blocks **all** writers app-wide and triggers `SQLITE_BUSY` (`#438`/`#446`). | No interactive tx exists, so multi-step read-then-write across `await`s is **non-atomic and racy** between Workers. | Yielding on `await fetch()` inside a DO handler lets other requests or alarms interleave unless guarded by state/lease or `blockConcurrencyWhile`. |
| **Atomic Outbox write requirement** | Single `withTransaction` containing domain write + outbox insert (short, no external I/O). | **MUST pack domain write + outbox insert into a single `batchCommand([...])` (`DB.batch`)** or single SQL statement. Separate `await`s cannot roll back together. | Single `storage.transaction` (or `transactionSync`) containing domain write + outbox insert + `storage.setAlarm(...)`. |
| **Atomic Lock / Queue Claim pattern** | Short `BEGIN IMMEDIATE` / `withTransaction` running single-statement `INSERT ... ON CONFLICT DO UPDATE ... WHERE ... RETURNING` or `UPDATE ... WHERE ... RETURNING` (SQLite 3.35+ supports `RETURNING` and `UPDATE ... WHERE id IN (SELECT ... LIMIT n) RETURNING`). | **Single SQL statement** (`UPDATE ... WHERE ... RETURNING` or `INSERT ... ON CONFLICT DO UPDATE ... WHERE ... RETURNING`) or single `batchCommand`. Must never split check and acquire across two round trips. | Single-DO actor needs no cross-node lock for local consumers, **but** needs a lease/in-flight guard if async I/O yields between claim and ack. |
| **Background execution / pumping** | In-process polling loop (with backoff) or worker process. | **No long-running polling loop in Workers** (short wall-clock/CPU limits). Must be driven by Cron Triggers, Cloudflare Queues, Workflows, or a coordinator DO. | **No infinite `setInterval`** (DOs hibernate/evict). Must pump outbox/queues via **Durable Object Alarms** (`storage.setAlarm()`), which serialize on the DO event loop and retry automatically. |

---

## 6. Oskar's Read-Model Rebuilding Argument & Implications for Retention vs. Deletion

Parsed from `rebuilding-read-models.html` (*Rebuilding Event-Driven Read Models in a safe and resilient way*, Oskar Dudycz, 2026-01-05) and cross-checked with its series companion (*On rebuilding read models, Dead-Letter Queues and Why Letting Go is Sometimes the Answer*, 2026-01-19):

### 6.1 Core Arguments from the Article

- **Event store and outbox share the same monotonic-position model:** Oskar explicitly unifies them: *"each event in the event store/outbox can have its unique, monotonic position"* and *"you can achieve the same if you're using outbox pattern, then you can achieve the same without Event Sourcing."*
- **Checkpoints enable failover, rebuilds, and backfilling:** Storing a per-processor checkpoint allows not only crash recovery, but also **rewinding the checkpoint** (e.g., resetting to the beginning of the log) to fix bugs, evolve read models, or backfill brand-new read models from historical messages.
- **Blue-green rebuilds beat in-place truncation:**
  - *In-place* rebuilds truncate the read model and replay from 0, causing staleness/downtime while catching up.
  - *Blue-green* rebuilds keep V1 live and serving while V2 builds in parallel from the retained log under its own version/checkpoint, switching queries only once V2 catches up within a threshold.
  - Separate read models are preferred over coupled multi-view tables ("storage is cheap", lower cognitive load, independent rebuilds).
- **Inline vs. async processing tradeoffs:** Inline projections give atomic immediate consistency, but lengthen write transactions (contention/deadlocks), prevent batching, and couple write-side availability to read-model bugs. Rule of thumb: inline for simple single-stream projections; async for complex projections, workflows, and external integrations.
- **Why hybrid locking was chosen over `SELECT ... FOR UPDATE`:** Row-locking a coordination row on every inline append serializes all appends ("throughput killer"). Shared transaction advisory locks allow concurrent inline appends at microsecond cost, while persistent table status (`emt_projections.status`) handles crash recovery and new-projection bootstrapping.
- **Pragmatism over over-engineered DLQs (companion article):** Automated endless retry loops and unmonitored Dead-Letter Queues turn into "digital landfills." Better to combine bounded retries, observability, explicit failure/skip policies, and safe replay/rebuild paths from the retained source of truth.

### 6.2 Why Retention + Offset Rewinding Matters vs. Destructive Deletion

| Dimension | Delete-on-Consume Outbox (`DELETE ... RETURNING`) | Retained Append-Only Outbox / Stream (`position` + per-consumer checkpoint) |
| --- | --- | --- |
| **Adding a new consumer / read model later** | Impossible; past messages are gone. | Supported out of the box: start a new processor at checkpoint `0` (or retention floor). |
| **Blue-green rebuild / bug fix replay** | Impossible without out-of-band full-state snapshots or re-seeding. | Rewind checkpoint or start `version = 2` processor; replay retained history without downtime. |
| **Event-Carried State Transfer (ECST) catch-up** | Downstream service that loses state cannot catch up from the outbox; requires bespoke snapshot APIs. | Downstream consumer rewinds its offset (or reads from retention window) to rebuild local state. |
| **Multiple independent consumers** | Breaks (first consumer deletes the row; requires fan-out copies per subscriber at write time). | Native fan-out: N processors each track their own row in `emt_processors` against one append-only log. |
| **PostgreSQL storage & vacuum health** | High write amplification, dead tuples, index bloat, and autovacuum storms under heavy `INSERT` + `DELETE` churn. | Append-only writes; retention handled cleanly by **time/size-based partition drops** or `is_archived` archival rather than row-by-row `DELETE`s. |
| **When deletion / destructive ack *does* fit** | **Work queues / command queues** (competing consumers executing a job once, e.g., sending an email, charging a card, delayed jobs) where replay by a second worker is actively harmful, though even here retaining completed/dead-lettered rows for a short TTL aids debugging. | **Domain events / integration events / transactional outbox streams** where multiple subscribers, ordering, replay, and rebuilds are core value. |

---

## 7. Concrete Design Recommendations for Transactional Outbox & Queues

### 7.1 Distinguish Two First-Class Primitives (Aligning with `#442`)

1. **Append-Only Outbox / Message Streams (Offset-Based, Retained):**
   - Stores immutable events/messages (building on `MessageStore` from `#442` and `emt_messages`'s `(transaction_id, global_position)` monotonic ordering).
   - Consumed via **per-consumer checkpoints** in `emt_processors` (offset-based, multi-consumer fan-out, rewindable for blue-green rebuilds and ECST catch-up).
   - Retention managed via **partition rotation/drop or `is_archived` retention window**, never destructive per-message `DELETE` on consume.
   - Single active owner per `(processor_id, partition, version)` coordinated via **durable lease + fencing**.
2. **Work Queues / Competing-Consumer Channels (Claim-Based, Lease-Per-Message):**
   - Stores actionable commands/jobs/tasks (e.g., workflow inbox/outbox commands, scheduled/delayed jobs, broker-dispatch jobs) where multiple workers may compete concurrently in parallel, or where per-key/per-stream ordering is enforced per group.
   - Claimed via **visibility-timeout leases** (`locked_until` / `locked_by` / `attempts` / `available_at` / `status`), not a single global processor lock.
   - On PostgreSQL: claim batches with `UPDATE ... WHERE id IN (SELECT id FROM ... WHERE available_at <= clock_timestamp() AND (locked_until IS NULL OR locked_until < clock_timestamp()) ORDER BY ... FOR UPDATE SKIP LOCKED LIMIT $n) RETURNING *` — **100% RDS Proxy and PgBouncer transaction-mode safe**.
   - On SQLite / D1 / Durable Objects: single-statement `UPDATE ... WHERE id IN (SELECT id FROM ... LIMIT ?) RETURNING *` (no `SKIP LOCKED` needed because SQLite/D1/DO serialize writes atomically).
   - Configurable post-completion policy: **`retain` (archive/TTL cleanup) vs. `delete`** (defaulting to short TTL retention or explicit policy rather than silent irreversible deletion when observability/audit matters).

### 7.2 Upgrade Pluggable `ProcessorLock` for Proxy-Safe Lease Ownership (`#328`, `#382`, `#474`)

1. **Fix the core `ProcessorLock` contract (`src/packages/emmett/src/processors/processorLock.ts`):**
   - Add optional **`renew(context): Promise<boolean>`** (heartbeat / idle refresh) and an optional **fencing token / owner identity** (e.g., `processorInstanceId` or monotonic `lockVersion` / `epoch` bigint) returned on acquire and validated on every checkpoint/ack write.
   - Keep `ProcessorLock` backend-agnostic so users can plug in:
     - **PostgreSQL Lease Lock** (default for PG — works on Direct PG, PgBouncer transaction mode, and AWS RDS Proxy),
     - **SQLite Lease Lock** (default for `sqlite3` / D1 when multi-worker; optional no-op/in-DO lock for single-actor Durable Objects),
     - **External Locks** (e.g. Redis Redlock / lease, DynamoDB, etcd) for cross-store or read-replica setups.
2. **Fix PostgreSQL Processor Lock (`processorsLocks.ts`, `postgreSQLProcessorLock.ts`, `storeProcessorCheckpoint.ts`):**
   - **Stop relying on advisory locks for long-lived processor ownership.** Make `emt_processors` (`status = 'running'`, `processor_instance_id`, `last_updated` / `lease_expires_at` using `clock_timestamp()`) the source of truth, with an optional monotonic `fencing_token BIGINT` column.
   - Keep `pg_try_advisory_xact_lock` only as a short-lived transaction-scoped guard during `start()` (or drop it completely on the processor path once the `emt_processors` row `ON CONFLICT` / `FOR UPDATE` handles the transition cleanly) — **never** use session-level `pg_try_advisory_lock` inside PL/pgSQL or on pooled connections.
   - Remove the dead `PERFORM pg_advisory_unlock(p_lock_key)` call in `emt_release_processor_lock`.
   - **Refresh ownership on idle polls** (per `#474`), returning the current checkpoint so external checkpoint resets/rewinds are noticed without a restart, and stopping the processor immediately if `0` rows match (taken over).
   - **Enforce owner/fencing check in `store_processor_checkpoint`** (`AND processor_instance_id = p_processor_instance_id`, returning a distinct `'TAKEN_OVER'` result that rolls back the handler transaction and halts the processor).
   - **Include `databaseSchemaName`** in both processor and projection lock keys (`<schema>:<partition>:<id>:<version>`).
   - **Avoid pinning triggers in any new outbox/queue SQL:** no `SET` (use `SET LOCAL` inside explicit tx if ever needed), no named SQL `PREPARE`, no `LISTEN` on the main pool (make `LISTEN` strictly opt-in on a separate direct connection if ever added as a latency optimization), no temp tables, and prefer `GENERATED ALWAYS AS IDENTITY` over explicit `nextval()` calls on new outbox/queue tables.

### 7.3 SQLite / D1 / Durable Objects Lock & Outbox Strategy

1. **Add `last_updated` / `lease_until` columns to SQLite's `emt_processors`** via a Dumbo migration, and fix `storeProcessorCheckpoint.ts` in `emmett-sqlite` to filter by `version` and `processor_instance_id` (and fix the `BigInt` vs `string` comparison bug on line 95).
2. **Never hold transactions across external I/O or retry backoffs** (reinforcing `#438`/`#446`): claim/read batch in one short transaction → dispatch to broker/handler outside the DB lock → commit checkpoint/ack in a second short fenced transaction (verifying owner/fencing token!).
   - *Critical nuance:* Separating DB claim from external publish means the outbox relay never holds a PostgreSQL transaction or SQLite file write lock open while waiting on Kafka/RabbitMQ/HTTP, preventing `SQLITE_BUSY` and PG connection-pool exhaustion.
3. **Design D1-compatible atomic APIs:**
   - Expose a way to bundle domain writes + outbox inserts into a single `execute.batchCommand([...])` for D1 (`d1EventStoreDriver`), since D1's `withTransaction` (`mode: 'session_based'`) cannot roll back separate `await` statements.
   - Ensure lock acquire, renew, release, queue claim, and ack are each **single-statement atomic SQL** (`... RETURNING ...`).
4. **Support pull/tick/alarm-driven execution alongside continuous loops:**
   - Provide a first-class **`drain()` / `pollOnce()` / `processBatch()`** API on outbox relays and queue consumers so serverless runtimes (Cloudflare Workers Cron, Durable Object `alarm()`, AWS Lambda) can execute bounded work without spinning up long-lived background loops.

### 7.4 Operational & Schema Guardrails from Past Incidents

- **Index every polling query shape up front (`#378`):** Any outbox or queue table must ship with covering/leading composite indexes matching the exact `WHERE` + `ORDER BY` predicate (e.g., `(transaction_id, global_position)` for append-only outbox; partial index `WHERE status = 'pending'` on `(queue_name, available_at, id)` for work queues) and verify via `EXPLAIN` integration tests that idle polls never sequentially scan.
- **DML-only runtime roles (`#417`):** Register all outbox/queue tables and migrations as Dumbo `schemaComponent`s respecting `autoMigration: 'CreateOrUpdate' | 'EnsureMigrated' | 'None'`.
- **Use `clock_timestamp()` (not `now()`) for PostgreSQL lease checks (`#339`)** and ISO-8601 UTC / epoch-ms timestamps consistently across SQLite drivers.
- **Make lock contention & skips observable (`#429`/`#468`):** Emit OpenTelemetry metrics and structured warnings on lock contention, lease takeover, stale-owner rollback, and poison/dead-letter transitions rather than silently skipping.
