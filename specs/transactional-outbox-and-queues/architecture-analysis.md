# Transactional Outbox & Queues — Unbiased Primary-Source Architecture Analysis (PostgreSQL & SQLite)

This analysis was rebuilt from scratch by reading every research document in `specs/transactional-outbox-and-queues/` in full without assuming a pre-baked binary choice. Every claim, SQL behavior, and benchmark number below cites the primary-source audits, Emmett's own source code and GitHub issues, Oskar's `EventSourcing.NetCore` PR #332, PostgreSQL's `Don't Do This` + `Column Tetris`, and published production postmortems.

### Audited Evidence Base (All Read in Full)

- **Emmett internals & consumer/processor code:** [research-emmett-internals/findings.md](file:///home/oskar/repos/emmett/specs/transactional-outbox-and-queues/research-emmett-internals/findings.md), [research-consumers-processors-types/findings.md](file:///home/oskar/repos/emmett/specs/transactional-outbox-and-queues/research-consumers-processors-types/findings.md)
- **Emmett GitHub issues (`#328`, `#339`, `#378`, `#417`, `#429`, `#438`/`#446`, `#442`, `#461`, `#474`), RDS Proxy, SQLite/D1/DO & *Rebuilding Event-Driven Read Models*:** [research-emmett-rds-proxy-and-rebuilding/findings.md](file:///home/oskar/repos/emmett/specs/transactional-outbox-and-queues/research-emmett-rds-proxy-and-rebuilding/findings.md)
- **Oskar's `EventSourcing.NetCore` PR #332 (full diff + findings):** [research-pr332-outbox-poc/findings.md](file:///home/oskar/repos/emmett/specs/transactional-outbox-and-queues/research-pr332-outbox-poc/findings.md)
- **Primary-source code audits (13 repos, 88 files):** [audit-pg-queues/findings.md](file:///home/oskar/repos/emmett/specs/transactional-outbox-and-queues/research-source-code-audit/audit-pg-queues/findings.md) (`pgmq`, `pg-boss` v10/v11+, `Graphile Worker`, `River` PG + SQLite), [audit-outbox-and-dual-queues/findings.md](file:///home/oskar/repos/emmett/specs/transactional-outbox-and-queues/research-source-code-audit/audit-outbox-and-dual-queues/findings.md) (`Solid Queue` PG+SQLite, `Wolverine` PG+SQLite, `Watermill SQL`, `Liteque`), [audit-kafka-on-db-and-logs/findings.md](file:///home/oskar/repos/emmett/specs/transactional-outbox-and-queues/research-source-code-audit/audit-kafka-on-db-and-logs/findings.md) (`pg_broker`, `Tansu`/`Nisshi` PG+SQLite, `PGQ`, `Kafgres`, `Sequin`)
- **Published production case studies & benchmarks:** [research-performance-case-studies/findings.md](file:///home/oskar/repos/emmett/specs/transactional-outbox-and-queues/research-performance-case-studies/findings.md) (`Hatchet V1`, `incident.io`, `Brandur/River`, `Tembo/pgmq`, `Solid Queue`, `Milan Jovanović/MassTransit`, `GitLab`, `Sentry`, `PgQue`, `pg-queue-pubsub-benchmark`, `Stephen Margheim SQLite WAL`, `Cloudflare D1/DO`)
- **PostgreSQL design rules & stream/broker concepts:** [research-pg-design-rules/notes.md](file:///home/oskar/repos/emmett/specs/transactional-outbox-and-queues/research-pg-design-rules/notes.md), [research-pg-queues-outbox/findings.md](file:///home/oskar/repos/emmett/specs/transactional-outbox-and-queues/research-pg-queues-outbox/findings.md), [research-pg-kafka-and-nats-streams/findings.md](file:///home/oskar/repos/emmett/specs/transactional-outbox-and-queues/research-pg-kafka-and-nats-streams/findings.md)

---

## 1. Requirements Anchor (From Oskar's Q&A)

Every architectural option below is evaluated strictly against the requirements Oskar actually stated in [qa.md](file:///home/oskar/repos/emmett/specs/transactional-outbox-and-queues/qa.md):

1. **R1 — Serverless Transactional Outbox (Minimum v1):** Atomic with `emt_messages` appends (Event Sourcing) AND usable standalone without `emt_messages` (commands, workflows, non-ES CRUD transactional outbox; Q3 = `A`). Must scale across parallel AWS Lambda / serverless workers draining deep backlogs (e.g., 50k messages) without singleton-lock stalls, 5-minute lock-timeout freezes, or `pg_snapshot_xmin()` stalls from unrelated transactions.
2. **R2 — Backends in Scope (Q4 = `A`):** `emmett` core, `emmett-postgresql`, and `emmett-sqlite` (`sqlite3` WAL, Cloudflare `d1`, Cloudflare `durableObject`). MongoDB and EventStoreDB/KurrentDB are explicitly deferred follow-ups.
3. **R3 — Self-Contained Envelopes & Messaging Metadata Pilot (Q5–Q6):** Envelopes stored on queues are self-contained (not pointer-only joins back to `emt_messages`), and metadata naming/shape acts as the pilot for future external messaging integrations (RabbitMQ, SQS, Kafka, Service Bus).
4. **R4 — Queue-as-Stream & Optional NATS-Style OCC (Q7–Q8):** `stream_id` is always present (never optional), and writers may optionally assert expected offsets (like NATS `ExpectedLastSeq` / `ExpectedLastSubjectSeq` / `ExpectedLastMsgId`) without serializing writers that omit OCC checks.
5. **R5 — Ordering, Grouping & Future Styles/Shims (Q6–Q8):** Support unordered parallel delivery, per-`stream_id`/group FIFO, and strict ordering; do not over-focus on SQS compliance; keep the foundation clean for RabbitMQ-style exchanges/queues/streams, SQS-like capabilities, Kafka-like consumer groups, and NATS-like streams.
6. **R6 — Non-Deleting Retention Policies & Kafka-Style Offset Rewinding (Q7–Q8):** Foundations must support retaining messages without deleting them and rewinding offsets for blue-green read-model rebuilds, backfilling new consumers, and Event-Carried State Transfer catch-up (per *Rebuilding Event-Driven Read Models*), even if not every retention mode ships in v1.
7. **R7 — Pluggable Locking & AWS RDS Proxy / PgBouncer Safety (Q7–Q8):** Locking must be pluggable and safe behind AWS RDS Proxy and PgBouncer transaction pooling (learning from Emmett `#328`, `#339`, `#461`, `#474`).
8. **R8 — Real Performance & PostgreSQL / SQLite Engineering Discipline:** Must follow PostgreSQL `Don't Do This` and `Column Tetris`, and be grounded in verified source code and production benchmarks rather than assumptions.

---

## 2. What the Primary Sources Actually Prove (Correcting Earlier Oversimplifications)

Reading all 10 findings documents directly surfaced several critical engineering realities that earlier summaries blurred or missed:

### 2.1 Why "Mutable Queue" vs "Append-Only Log" Is Not Just About Copying JSONB

1. **In-place retention (`pg-boss v11+`, `River`) vs hard-delete (`Graphile Worker`, `pgmq.delete`, `Wolverine ServerlessWithOutbox`, `PR #332`) behave completely differently:**
   - `pg-boss` removed its `archive` table in v11 to stop 2× WAL row copies, leaving completed rows inside `pgboss.job`. That decision — combined with up to **17 indexes** on `job_common` — is what forced `pg-boss` to build an entire automated `REINDEX INDEX CONCURRENTLY` + `xmin_horizon` watchdog + `setMonitorBackoff` subsystem (`audit-pg-queues/findings.md` L147–205).
   - By contrast, `Graphile Worker` hard-deletes completed jobs immediately (`DELETE ... USING unnest($1::bigint[])`), dropped **all FKs** (`-- not adding 'references' to eke out more performance`, `sql/000011.sql:52`), dropped all 5 row-level triggers and `job_count`, and kept only **2 partial covering indexes** — reaching **~183k–196k jobs/s** batched (`audit-pg-queues/findings.md` L236–311; `research-performance-case-studies/findings.md` L14, L86–88). `pgmq` sustained **>30,000 msg/s** for 1 hour on 16 vCPU (`batch=10`).
2. **Fast-path publish-and-delete (`Wolverine ServerlessWithOutbox` + `PR #332`) eliminates claim `UPDATE`s on 99%+ of traffic:**
   - Both Wolverine (`DurabilityMode.ServerlessWithOutbox`, GH-5016/5017) and Oskar's PR #332 (`PublishStored`) insert into the outbox inside the caller's transaction, publish inline immediately after commit with zero DB locks, and batch-`DELETE` accepted IDs. **Zero `UPDATE`s execute on the happy path.**
   - Recovery sweeps only run on leftovers older than a grace period (60s in both Wolverine and PR #332). However, the audit caught **two concrete bugs in PR #332** that Emmett must fix: (a) PostgreSQL default `now()` freezes at transaction start — Wolverine GH-5056 and Emmett `#339` prove lease/grace-period timestamps must use **`clock_timestamp()`** (and PR #332 lacked a poll index on `created`, whereas Wolverine GH-5193 adds a partial index); (b) PR #332's `OutboxSweep.Sweep()` and Watermill SQL's `Subscriber.query()` hold an open DB transaction across external broker I/O — Solid Queue, Liteque, and Emmett `#438`/`#446` prove recovery/pull must use **short claim tx (lease + `lease_token`) → external I/O outside any DB tx → short fenced ack tx (`WHERE ... AND lease_token = $t`)**.
3. **The real `incident.io` HOT-update lesson — and why indexing `visible_at` breaks HOT even on a narrow table:**
   - Earlier summaries implied `incident.io` got its 3.5× gain purely from splitting messages and deliveries. The actual postmortem (`research-performance-case-studies/findings.md` L47–60) shows four separate fixes: (1) removing `SAVEPOINT` inside `SKIP LOCKED` claims (eliminating `LWLock:MultiXact` and GitLab's 64-subxid `SubtransSLRU` overflow); (2) extracting a lean `escalation_jobs` table 15×–60× smaller than their giant domain `escalations` table; (3) **keeping `claimed_until` out of ALL indexes + `fillfactor = 85`** so claim `UPDATE`s became 100% HOT updates; and (4) switching from `Workers × Pods` pollers to **1 claimer goroutine per pod**.
   - **Critical caveat:** Leaving `visible_at` unindexed works only when the active table stays tiny (no large backlog of future-delayed rows). `pg-boss` explicitly benchmarked omitting `start_after` from `job_i11` and saw a **450× regression (`0.04 ms -> 18 ms`)** under 50k deferred jobs (`audit-pg-queues/findings.md` L153, L405). Therefore, any queue supporting delayed delivery or self-healing serverless lease expiry (`WHERE visible_at <= clock_timestamp()`) **must index `visible_at`**, which means claim `UPDATE`s on that indexed column are **non-HOT** even in a narrow 80 B delivery table!
   - The only ways to avoid non-HOT `UPDATE`s on claim are: (a) **fast-path publish-and-delete** (0 `UPDATE`s on happy path), (b) **Solid Queue's 2-table move** (`INSERT claimed_executions` + `DELETE ready_executions` — 0 `UPDATE`s, 2 tables), or (c) **append-only log + offset cursor** (`pg_broker` confirmed 100% HOT updates on `broker.partitions` cursor rows; `PGQ` updates 1 row in `pgq.subscription`).
4. **What held `xmin` actually does to `SKIP LOCKED` vs rotating append-only logs (`PgQue` benchmark):**
   - Under a 30-minute held `xmin` horizon (e.g., long analytical query or lagging replica with `hot_standby_feedback`) at 2,000 events/s, `SKIP LOCKED` dead tuples grew **~14×**, table size grew **~15×**, throughput dropped **~35%**, and CPU spiked to **55–87%**, while `PGQ`/`PgQue`'s 3-table rotating `LOCK TABLE ... NOWAIT; TRUNCATE` stayed at **`n_dead_tup = 0`**, flat storage, and **~14% CPU** (`research-performance-case-studies/findings.md` L19, L126–134).
   - **Honest tradeoff of `PGQ`:** It is an offset/tick-based log (not per-message `SKIP LOCKED` work queue), requires a background ticker, and **one stalled consumer pins rotation for all consumers**. Crucially, `PGQ` isolates failing events into a separate **`pgq.retry_queue`** (`ev_owner`, `ev_retry_after`) so one consumer's poison message never stalls rotation (`audit-kafka-on-db-and-logs/findings.md` L189).
5. **What actually dominated Kafka-on-PostgreSQL latency (`pg_broker` & `Tansu`/`Nisshi` OMB results):**
   - **`pg_broker` beat Apache Kafka 3.6.1 on E2E p99 at 32k msg/s (`12–13 ms` vs `13–14 ms`)** and sustained **50k msg/s (`40 ms`)** and **75k msg/s (`96–148 ms`)** on just 2 CPUs with `fsync=on, synchronous_commit=on` (`audit-kafka-on-db-and-logs/findings.md` L18–53).
   - **What moved the needle:** (1) Eliminating hex/JSON serialization cut 20k p99 **57×** (`5,046 -> 88 ms`) on reads and **4.4×** (`88 -> 20 ms`) on writes; (2) **`COMPRESSION lz4`** TOAST cut 32k E2E p99 **54.5%** (`44 -> 20 ms`) and shrank disk size vs `pglz`, while `EXTERNAL` bloated **38×**; (3) **Batching commits** across partitions cut 75k p99 **4.5×** (`659 -> 148 ms`) and batching offset commits eliminated 32,987 failures (all 46 slow >10 ms SQL statements at 32k were `COMMIT`s!); (4) O(1) oldest-row retention check cut no-op sweeps **200×** (`2,063 -> 4` buffers); (5) caught-up tail guard cut idle poll buffers **7×** (`112 -> 16`).
   - **Negative results to respect:** `open_datasync` regressed 85k p99 **1.45×** (`202 -> 292 ms`); `commit_delay` worsened tail latency in `Nisshi` (`audit-kafka-on-db-and-logs/findings.md` L82, L143); **3-node synchronous replication** cut write throughput >2× (`5,037 -> 2,397 msg/s`) and raised E2E p99 **15×** (`60 -> 920 ms`) in `pg-queue-pubsub-benchmark`.
   - **Batching swing everywhere:** `Watermill SQL` jumped **~75×** (`100–130 -> 7,800–9,500 msg/s`) going from `batch=1` to `batch=100`, and fixed PG's `xid8` offset-query planner mis-estimation (**185 ms -> 0.78 ms**) by wrapping `WITH last_processed` in a subquery (`audit-outbox-and-dual-queues/findings.md` L191). Milan Jovanović's PG outbox jumped **24×** (`1,350 -> 32,500 msg/s`) via covering index (`70 ms -> 1 ms`) + batching + 5 parallel `SKIP LOCKED` workers.

### 2.2 Critical Reality Check on Emmett's Existing `emt_messages` & SQLite/D1

Two codebase-verified facts change the architectural math dramatically:

1. **What `emt_messages` can and cannot do today (`research-emmett-internals/findings.md` L32–109):**
   - `emt_messages` is partitioned `BY LIST (partition)` → sub-partitioned `BY LIST (is_archived)` (`_active` / `_archived`), with `PRIMARY KEY (stream_id, stream_position, partition, is_archived)`, `global_position DEFAULT nextval('emt_global_message_position')`, and `emt_append_to_stream_v_0_43_0` locking `emt_streams(stream_id, partition, is_archived)` on every append.
   - **Implications:**
     - `emt_messages` is already an excellent **permanent append-only log** for Event Sourcing (and `#442 MessageStore` when appending to distinct entity `stream_id`s in parallel), and it already powers blue-green rebuilds and offset rewinding via `emt_processors`.
     - **However**, `emt_messages` is **NOT** partitioned by time/epoch — so it **cannot** drop old time-retention partitions via `DETACH PARTITION CONCURRENTLY` + `DROP TABLE`. And appending concurrent queue/topic messages under a single shared `stream_id` would serialize on one `emt_streams` row lock.
     - Therefore, if Emmett wants **time/size-retained, partition-droppable streams** (Kafka/RabbitMQ-Stream style) in addition to permanent Event Sourcing streams, `emt_messages`'s current `LIST (partition) -> LIST (is_archived)` table layout cannot deliver `DROP PARTITION` retention on its own!
2. **What Cloudflare D1 & SQLite actually cost under 1-table vs 2-table designs (`research-pg-kafka-and-nats-streams/findings.md` L340–449; `audit-pg-queues/findings.md` L429–435; `audit-outbox-and-dual-queues/findings.md` L244–264):**
   - **`sqlite3` (WAL):** Single writer (`BEGIN IMMEDIATE` + `busy_timeout >= 5000`); Stephen Margheim's benchmark scaled 750 → 2,730 write RPS (1 → 10 writers), then **collapsed to 633 RPS (5.4 s tail)** at 16 writers. `Tansu` enforces `produce_concurrency = 1` + pool `is_autocommit()` eviction + `pragma_freelist_count()` + `VACUUM INTO`; `Liteque` adds a `wasEmpty` read-only idle probe so idle pollers never take the write lock; `riversqlite` proves `INTEGER PRIMARY KEY AUTOINCREMENT` (never plain `rowid` when deletes occur, or empty drains recycle offsets!) and `FROM json_each(?)` batch inserts.
   - **Cloudflare `d1`:** `capabilities.supportsTransactions = false` (`mode: 'session_based'`). Today `emmett-sqlite`'s `onBeforeCommit` runs **after** `appendToStreamRaw` auto-commits on D1 (`appendToStream.ts:136-140, 241-245`), so true atomic EventStore + Outbox writes on D1 **must** contribute SQL statements into `appendToStreamRaw`'s single `execute.batchCommand([...])` (`DB.batch`), staying under D1's **100 bound params/statement** limit (via `json_each(?)`) and **~1,000 QPS** soft ceiling.
   - **Hidden SQLite/D1 penalty of a 2-table split (`messages` + `deliveries`):** Because SQLite lacks PostgreSQL writable CTEs (`WITH ins AS (INSERT ...) INSERT ...`), a 2-table split forces:
     1. **2 extra indexes on SQLite/D1:** `(stream_name, message_id)` so batch statement 2 can look up the `AUTOINCREMENT` `seq`s inserted by statement 1, AND `(stream_name, consumer_group, lease_token)` so claim statement 2 can join `deliveries → messages` after claim statement 1 updates `lease_token`.
     2. **Extra statements inside `DB.batch`:** 4 statements (instead of 3) for atomic EventStore + Outbox write; 2 statements (instead of 1) for standalone enqueue and claim.
   - **Cloudflare `durableObject`:** Real local sub-ms `storage.transaction()`, single-threaded actor (~1k RPS soft limit, 100-param / 100 KB / 8 MB row / 10 GB caps), and **`ctx.storage.setAlarm()`** for zero-polling outbox wakeups.

---

## 3. Unbiased Comparison of ALL Four Storage Foundations

Dropping the forced binary, the full evidence across all 13 audited tools + Emmett + PR #332 reveals **four genuinely distinct architectural models** (plus one hybrid variation worth evaluating explicitly).

### Model A — Single Partitioned Table (`PR #332` + `pg-boss v10` + `pgmq` + `Graphile Worker` + `River` SQLite lineage)

**Tables:**
- `emt_queue_messages` (`PARTITION BY LIST (queue_name)` on PG; flat table with `AUTOINCREMENT` on SQLite). Columns ordered by Column Tetris (`8B -> 4B -> 2B -> 1B -> varlena`), `BIGINT GENERATED ALWAYS AS IDENTITY`, `TIMESTAMPTZ` defaulting to `clock_timestamp()`, `TEXT` (no `varchar`/`char`), `COMPRESSION lz4` on payload, **0 FKs, 0 row triggers**.
- `emt_dead_letters` (shared dead-letter table with failure metadata & redrive support).
- Existing `emt_processors` (upgraded with `#474` heartbeat & owner fencing) for offset-based partitions.
- Optional lazy `emt_queue_heads` (created/touched **only** when a writer passes NATS-style `expectedLastSeq` / `expectedLastSubjectSeq` / `expectedLastMsgId`).

**How it serves both work queues and retained streams:**
- Each `queue_name` partition runs in one mode (exact same mental model as **RabbitMQ Classic/Quorum Queues vs RabbitMQ Streams**, or **Watermill `QueueSchema` vs `OffsetSchema`**, or **PR #332**):
  - **Work Queue / Serverless Outbox partition (`deleteOnAck`):**
    - *Fast-path outbox:* `INSERT` in app tx → publish right after commit → batch `DELETE` (**0 `UPDATE`s, 0 row locks, 0 joins, 1 table**).
    - *Parallel pull / leftover sweep:* Short tx `WITH claimable AS MATERIALIZED (... WHERE visible_at <= clock_timestamp() ORDER BY ... LIMIT $n FOR UPDATE SKIP LOCKED) UPDATE ... SET visible_at = ..., lease_token = ... RETURNING *` (+ outer `ORDER BY`) on PG, or single-stmt `UPDATE ... WHERE seq IN (...) RETURNING *` on SQLite/D1 → dispatch outside DB tx → fenced `DELETE WHERE lease_token = $t`. Always hard-`DELETE` on ack (Graphile Worker / PGMQ style — **no retained-row bloat**!).
    - *Per-`stream_id` FIFO:* Real `stream_id TEXT NOT NULL` column with B-tree `(queue_name, stream_id, seq) INCLUDE (visible_at)` + `pg_try_advisory_xact_lock` / `pg-boss` `WITH RECURSIVE fetchGroupHop` (PG) or `ROW_NUMBER()` (SQLite).
  - **Retained / Kafka-Style Stream partition (`limits` retention):**
    - Same table DDL on a dedicated `queue_name` partition; rows are **never updated or deleted per-row** (optional range sub-partition by epoch/time on PG for `DETACH PARTITION CONCURRENTLY` + `DROP TABLE`, or O(1) oldest-row-guarded batch prune on SQLite).
    - Consumed and rewound by any number of independent consumers via `emt_processors` using Watermill's subquery-wrapped `(transaction_id, seq) < pg_snapshot_xmin()` query, with failed messages isolated in `emt_dead_letters` (or a `PGQ`-style per-consumer retry queue).
    - Note: horizontal parallel scaling for a retained stream works via **Kafka-style $P$ sub-partitions/shards** (each partition owned by one consumer instance via `emt_processors`, preserving strict per-`stream_id` order and 0 dead tuples — `pg_broker` / `Tansu` style).

**Verified Strengths:**
- **Lowest write & query overhead for v1 serverless outbox:** 1 table write (2 total when paired with `emt_messages`), 0 joins, 0 `UPDATE`s on the happy path.
- **Cleanest SQLite & Cloudflare D1 ergonomics:** 1-statement enqueue (`json_each`), 1-statement claim (`UPDATE ... RETURNING`), 1-statement fenced ack, 3-statement atomic EventStore + Outbox `DB.batch`, minimal indexes (2 indexes total!).
- **Self-contained package/schema:** Deployable standalone without `emt_messages` or `emt_streams` (just like PR #332), and proven at **30k–196k msg/s** on PG (`pgmq`, `River`, `Graphile Worker`, `Milan/MassTransit`) and **~10k/s** on SQLite (`River`).
- **Self-healing serverless leases:** `visible_at` handles both delayed delivery and crash expiry without an always-on leader/reaper daemon.

**Verified Weaknesses:**
- **One mode per partition/stream:** Cannot simultaneously run `SKIP LOCKED` competing Lambdas *and* 7-day Kafka-style offset rewind on the *exact same* partition without routing a copy (for ES users, `emt_messages` already covers rebuilds/rewind; for non-ES users, an Exchange routes to both a retained stream partition and a work queue partition).
- **Non-fast-path pull/retry updates touch full queue rows:** Under heavy pull/retry backlogs (when inline fast-path didn't clear rows), `UPDATE visible_at` writes a new tuple version copying inline JSONB (<2 KB; >2 KB TOAST only copies the 18 B pointer) and updates indexed columns (non-HOT). Under a 30-min held `xmin` (PgQue benchmark), wider rows bloat more memory/disk than ~80 B delivery rows.
- **1-to-N competing fan-out duplicates payloads $N$ times** (same as SNS→SQS and RabbitMQ Exchanges→Classic Queues).
- **Retained partitions overlap conceptually with `emt_messages` / `#442 MessageStore`** and carry ~24 B of unused lease columns per retained row (though partial indexes `WHERE visible_at IS NOT NULL` keep queue indexes empty on retained partitions).

---

### Model B — Two-Layer Split: Immutable Stream Log + Narrow Ephemeral Delivery Table (`Solid Queue` + `Hatchet V1` + `NATS JetStream` lineage)

**Tables:**
- `emt_stream_messages` (strictly append-only, `PARTITION BY LIST (stream_name)` + optional epoch range sub-partitions on PG; `AUTOINCREMENT` on SQLite; `COMPRESSION lz4`; **0 `UPDATE`s ever**).
- `emt_stream_deliveries` (narrow ~64–80 B fixed-width rows: `stream_name`, `consumer_group`, `epoch_id`, `seq`, `stream_id`, `visible_at`, `receive_count`, `lease_token`; **0 JSONB, 0 FKs**, `PARTITION BY LIST (stream_name)`, `fillfactor = 80`, hard-`DELETE` on ack).
- `emt_dead_letters` + existing `emt_processors` + optional lazy `emt_stream_heads` (for NATS OCC).

**How it works:**
- Enqueue writes the payload **once** into `emt_stream_messages` + 1 tiny ~80 B row per active competing consumer group into `emt_stream_deliveries` (1 writable CTE on PG; 2 statements in 1 `DB.batch` on D1).
- Fast-path publish-and-delete deletes from `emt_stream_deliveries` (and from `emt_stream_messages` in the same CTE only when configured for immediate `work_queue` deletion; otherwise `emt_stream_messages` drops whole epochs via `DETACH PARTITION CONCURRENTLY` + `DROP TABLE` with **0 dead tuples**).
- Pull/sweep claims from narrow `emt_stream_deliveries`, PK-joins `emt_stream_messages` for payloads, dispatches outside DB tx, and fenced-deletes from `emt_stream_deliveries`.
- Offset consumers read `emt_stream_messages` directly via `emt_processors` and rewind in 1 `UPDATE`.

**Verified Strengths:**
- **True NATS JetStream unification on a single stream:** One non-ES stream can simultaneously retain 7 days of history (`DROP PARTITION`, 0 payload dead tuples), support Kafka-style offset rewinding (`emt_processors`), fan out to $N$ competing consumer groups writing the payload **once** ($1\times$ payload $+ N\times 80$ B deliveries), and serve parallel Lambda `SKIP LOCKED` drains.
- **Best cache density & FIFO scan speed under sustained pull/retry backlogs:** ~80–100 delivery rows fit per 8 KB page in `shared_buffers` (vs ~4–15 rows/page with 500 B–2 KB inline payloads), shrinking per-`stream_id` FIFO scans and held-`xmin` dead-tuple footprint on the hot claim table by ~5×–15×.
- **Zero payload mutations ever:** `emt_stream_messages` never generates `UPDATE` dead tuples even under extreme retry storms.

**Verified Weaknesses (including facts missed in the earlier review!):**
- **3-table write & 2× payload copy for Event Sourcing transactional outbox:** Appending to `emt_messages` + enqueueing to the outbox writes `emt_messages` + `emt_stream_messages` + `emt_stream_deliveries` on every `appendToStream`!
- **Indexing `visible_at` on `emt_stream_deliveries` is STILL non-HOT on claim** (unlike `incident.io`'s unindexed `claimed_until` or `Solid Queue`'s extra `ready`+`claimed` split). And in `work_queue` delete-on-ack mode without PG epoch partition rotation (or on SQLite), deleting from `emt_stream_messages` on ack still creates dead tuples in `emt_stream_messages` anyway.
- **Significant SQLite / Cloudflare D1 overhead:** Because SQLite lacks writable CTEs, Model B requires **2 extra indexes** (`(stream_name, message_id)` for batch insert linking and `(stream_name, consumer_group, lease_token)` for claim payload fetch), 4 statements in atomic EventStore + Outbox `DB.batch`, and 2 statements per enqueue and claim.
- **Still overlaps with `emt_messages` / `#442 MessageStore`** as a second append-only log in Emmett.

---

### Model C — Two Specialized, Composable Primitives Aligned with `#442` (Append-Only `MessageStore`/Stream Engine + Ultra-Lean Ephemeral Work Queue)

*(Omitted from the earlier binary! Directly matches RabbitMQ's Classic Queues vs Streams split, Watermill's Offset vs Queue split, and Emmett's `#442 MessageStore` proposal.)*

**What it separates cleanly:**
1. **Primitive 1 — Append-Only Retained Streams (offset-based, multi-consumer, rewindable, `0` dead tuples):**
   - **Event Sourcing / permanent streams:** Emmett's existing `emt_messages` + `emt_processors` (upgraded with `#474` heartbeat/owner fencing, `#442 MessageStore` command+event support, Watermill's subquery `xid8` planner fix `185 ms -> 0.78 ms`, and `PGQ`-style side `emt_dead_letters` / retry table so poison messages never block consumers).
   - **Retained / Kafka-like / time-bounded streams (optional evolution when `DROP PARTITION` retention is needed):** Either a range-partitioned (`LIST (stream_name) -> RANGE (epoch_id)`) append-only stream table (zero `is_archived` sub-partition movement, zero forced `emt_streams` row lock unless OCC is requested, `COMPRESSION lz4`, `pg_broker` O(1) oldest-row retention guard + caught-up guard) consumed via `emt_processors` (supporting both singleton offset consumers AND Kafka-style $P$-partitioned parallel consumer groups!).
2. **Primitive 2 — Ultra-Lean Ephemeral Work Queue / Serverless Outbox (`emt_queue_messages` + `emt_dead_letters`):**
   - Dedicated **strictly** to competing-consumer work queues, serverless transactional outbox, delayed/scheduled messages, and RabbitMQ Classic / SQS-style queues.
   - `PARTITION BY LIST (queue_name)` on PG, `AUTOINCREMENT` on SQLite, Column Tetris, `COMPRESSION lz4`, **0 FKs, 0 triggers, only 1–2 minimal indexes**, **always hard-`DELETE` on ack** (zero retained-row bloat, zero `xid8` column/index overhead unless needed!).
   - Fast-path `INSERT` → post-commit publish → batch `DELETE` (0 `UPDATE`s) + short-tx lease-fenced `SKIP LOCKED` / `UPDATE ... RETURNING` pull/sweep + per-`stream_id` FIFO (`job_i10` + `pg_try_advisory_xact_lock` / `fetchGroupHop`).
   - **Unified above both primitives:** One shared broker-neutral `Message` + metadata contract, one `MessageBus` / publish API, and a thin publish-time **Exchange / Router** (RabbitMQ-style `direct`/`fanout`/`topic`) that can route messages to one or more queues (Primitive 2) and/or retained streams (Primitive 1).

**Verified Strengths:**
- **Zero impedance mismatch with PostgreSQL/SQLite physics:** Neither table makes compromises for the opposite workload — Primitive 1 has zero mutable lease columns and zero per-row deletes (`DROP PARTITION`, 0 dead tuples, 100% HOT cursor updates); Primitive 2 has zero `xid8` / retained-row baggage and stays maximally lean like Graphile Worker / PGMQ / Wolverine `ServerlessWithOutbox`.
- **Best fit with Emmett's existing codebase & `#442`:** Event Sourcing + serverless outbox writes **2 tables** (`emt_messages` + `emt_queue_messages`), NOT 3; ES rebuilds/rewind stay on `emt_messages`; standalone serverless outbox writes **1 table** (`emt_queue_messages`); standalone retained/rewindable outbox uses Primitive 1 (`MessageStore` / retained stream).
- **Cleanest v1 delivery path AND cleanest D1/SQLite story:** v1 ships Primitive 2 (the exact lean serverless transactional outbox + competing queue engine) + `#474` lock/fencing fixes on `emt_processors` — 1-stmt D1 claim, 3-stmt atomic ES+outbox `DB.batch`, zero unused tables or premature complexity — while Primitive 1 (retained partition-droppable streams, Kafka-style consumer groups, Exchange routing) layers cleanly beside it without ever migrating or breaking Primitive 2's schema!

**Verified Weaknesses:**
- **No single-table NATS JetStream magic for non-ES streams:** If a *non-ES* app wants BOTH `SKIP LOCKED` competing Lambdas *and* 7-day Kafka-style rewind on the same messages, an Exchange routes to both Primitive 1 and Primitive 2 (copying payload once) — OR the app uses Kafka-style $P$-partitioned consumer groups directly on Primitive 1.
- **Same non-fast-path inline-payload update tradeoff as Model A** inside Primitive 2 during sustained pull/retry storms (mitigated by `COMPRESSION lz4` TOAST, fast-path zero-`UPDATE` happy path, `fillfactor = 80`, and minimal indexes).
- **Two table schemas to maintain over the long run** if time-partitioned retained streams are added alongside `emt_messages` and `emt_queue_messages` (unless `emt_messages` itself gains optional time/epoch retention partitioning later).

---

### Model D (Evaluated & Rejected) — Polymorphic Pointer Delivery Table (`emt_deliveries` → `emt_messages` OR `emt_stream_messages`)

An intuitive question is whether a narrow `emt_deliveries` table could point directly to `emt_messages` for Event Sourcing outbox (avoiding the 2nd payload copy of Model B) while pointing to `emt_stream_messages` for standalone queues. The evidence rejects this cleanly:
1. **Violates Q5 (self-contained integration envelopes):** Outbox messages frequently carry mapped/filtered external contracts or commands that differ from internal domain events in `emt_messages`.
2. **Couples hot queue drains to `emt_messages`:** Forces polymorphic `LEFT JOIN`s against `emt_messages`'s 4-column PK `(stream_id, stream_position, partition, is_archived)` and pulls event-store heap pages into outbox drain hot paths.
3. **Worsens SQLite/D1 complexity:** Breaks single-statement D1 claims and adds polymorphic indexing overhead.

---

## 4. Requirement-by-Requirement Matrix (Models A vs B vs C)

| Requirement / Dimension | Model A (Single Partitioned Table — Mode per Partition) | Model B (Two-Layer Split — `stream_messages` + `stream_deliveries`) | Model C (Two Specialized Primitives — Retained Streams + Lean Work Queue) |
| :--- | :--- | :--- | :--- |
| **R1: v1 Serverless Outbox w/ `emt_messages` (ES)** | **2 tables**, 0 `UPDATE`s fast-path, 0 joins. | **3 tables (2× payload copy!)**, 1 PK join on pull. | **2 tables**, 0 `UPDATE`s fast-path, 0 joins. |
| **R1: v1 Serverless Outbox Standalone (no ES)** | **1 table**, 0 `UPDATE`s fast-path, 0 joins. | **2 tables**, 1 PK join on pull. | **1 table** (Primitive 2 for delete-on-ack; Primitive 1 for retained offset). |
| **R1: 50k Backlog Parallel Lambda Drain (pull/retry)** | Fast (`SKIP LOCKED`, batching, self-healing `visible_at`). Inline (<2 KB) payloads rewritten on claim `UPDATE`. | **Best cache density** (~80 B hot rows, 0 payload rewrites). Still non-HOT on indexed `visible_at`; +1 PK join/batch. | Same as Model A on Primitive 2; **0 dead tuples** via $P$-partitioned consumer groups on Primitive 1. |
| **R2: Cloudflare D1 & SQLite WAL Ergonomics** | **Cleanest:** 1-stmt claim, 3-stmt ES+outbox `DB.batch`, minimal indexes. | **Heaviest:** 2-stmt claim, 4-stmt ES+outbox `DB.batch`, **+2 extra indexes** (`message_id`, `lease_token`). | **Cleanest:** identical to Model A on Primitive 2; reuses `emmett-sqlite` on Primitive 1. |
| **R4: Queue-as-Stream (`stream_id`) & Optional NATS OCC** | Native (`stream_id NOT NULL` + lazy `emt_queue_heads`). | Native (`stream_id NOT NULL` + lazy `emt_stream_heads`). | Native on both primitives (`emt_streams` on P1; lazy `emt_queue_heads` on P2). |
| **R5: Per-`stream_id` FIFO & Shims (RabbitMQ/SQS/Kafka)** | All shims supported (RabbitMQ Queues vs Streams map to partition modes). | All shims supported; FIFO scans fastest on narrow `deliveries`; 1-to-N fan-out copies 0 payloads. | All shims supported; maps 1:1 to RabbitMQ Classic Queues (P2) + RabbitMQ Streams / Kafka (P1) + Exchanges above both. |
| **R6: Retention (`DROP PARTITION`) & Offset Rewind** | Supported on separate `retained` partitions (overlaps `emt_messages`; ~24 B unused lease cols). | **Native on same stream** as competing consumers (`DROP PARTITION`, 0 payload dead tuples). | **Native on Primitive 1** (zero lease cols; no overlap with `emt_messages` for ES; optional epoch-partitioned log for time-retained streams). |
| **R7: AWS RDS Proxy / PgBouncer Tx-Pooling** | **100% safe** (same pluggable locking rules). | **100% safe** (same pluggable locking rules). | **100% safe** (same pluggable locking rules). |
| **R8: Held-`xmin` Vacuum Survival (PgQue lesson)** | Hard-delete keeps steady-state tiny; heavy pull/retry under held `xmin` bloats wider rows. | Retained log immune (`0` dead tuples); hot `deliveries` bloats ~5×–15× less disk under held `xmin`. | Primitive 1 immune (`0` dead tuples + `PGQ`-style retry isolation); Primitive 2 same as Model A. |
| **Fit with Emmett's `#442 MessageStore` Roadmap** | Overlaps `#442` for retained streams. | Overlaps `#442` AND adds 3-table writes for ES outbox. | **Direct architectural alignment with `#442`.** |

---

## 5. Engineering Invariants That Hold Across ALL Models

Regardless of whether Emmett chooses **Model A**, **Model B**, or **Model C**, all 13 primary-source audits and case studies converge on **14 non-negotiable implementation rules**:

1. **Fast-path publish-and-delete + short-tx lease-fenced sweep:** Keep Wolverine/PR #332's zero-lock, zero-`UPDATE` after-commit fast-path, and fix PR #332's long-tx sweep by splitting claim (short tx setting `visible_at` + `lease_token`) → external I/O (zero open DB tx) → fenced ack (`WHERE ... AND lease_token = $t`).
2. **Batching + 1 claimer per process/invocation:** Batch enqueues, claims (`LIMIT B`), external publishes, and acks (`unnest($1::bigint[])` on PG / `json_each(?)` on SQLite/D1). Never run `Workers × Pods` independent `SKIP LOCKED` pollers or `batch=1` loops.
3. **`clock_timestamp()`, never `now()` (or `now() at time zone 'utc'`)** for PostgreSQL lease/grace-period timestamps (Wolverine GH-5056/4663, Emmett `#339`).
4. **Deadlock- and order-safe PG claim SQL:** `WITH claimable AS MATERIALIZED (... FOR UPDATE OF t SKIP LOCKED) UPDATE ... FROM claimable RETURNING ...` + outer `ORDER BY` (Wolverine GH-5073 & GH-4334).
5. **Zero `SAVEPOINT` / PL/pgSQL `EXCEPTION` inside batch claim/dispatch** (incident.io `LWLock:MultiXact`, GitLab 64-subxid `SubtransSLRU`).
6. **Zero FKs and zero per-row triggers on hot queue tables** (Graphile Worker `000011.sql`/`000015.sql`).
7. **Partition only by immutable keys (`queue_name` / `stream_name` + optional `epoch_id`), NEVER by mutable `status` or `is_archived`** (Wolverine GH-6176, Emmett `is_archived` cross-partition move). Use `DETACH PARTITION CONCURRENTLY` + `DROP TABLE` for PG retention, guarded by `pg_broker`'s O(1) oldest-row check.
8. **Real `TEXT` B-tree column for `stream_id` (FIFO/group key), never JSONB GIN** (`pgmq` broken GIN vs `pg-boss` `job_i10 INCLUDE (visible_at)` + `pg_try_advisory_xact_lock` / `WITH RECURSIVE fetchGroupHop`), and verify every poll/sweep query with `EXPLAIN` tests (Emmett `#378`, Watermill subquery `xid8` fix `185 ms -> 0.78 ms`).
9. **PostgreSQL `Don't Do This` + `Column Tetris` + `COMPRESSION lz4`:** `BIGINT GENERATED ALWAYS AS IDENTITY`, `TIMESTAMPTZ`, `TEXT` (no `varchar`/`char`), fixed-width `8B -> 4B -> 2B -> 1B -> varlena`, `COMPRESSION lz4` on payload (`pg_broker` -54.5% p99), `to_regclass(...) IS NULL` lock-free index guard (`pgmq`), and `fillfactor = 80` on mutable tables.
10. **Strict AWS RDS Proxy & PgBouncer transaction-mode safety:** Only `FOR UPDATE SKIP LOCKED` (in explicit tx), `pg_try_advisory_xact_lock*`, table lease CAS, unnamed protocol statements, and `SET LOCAL` inside explicit tx. Never session `pg_advisory_lock*` (especially never inside PL/pgSQL!), `LISTEN` on the main pool, `SET`/`set_config`, named `PREPARE`, temp tables, or explicit `nextval()`.
11. **Plain parameterized single-CTE SQL for all hot paths** (same 1-RTT Lambda latency as PL/pgSQL, zero `_v_0_43_0` function versioning, transparent to RDS Proxy, clean `pg_stat_statements`, SQLite parity). Reserve small PL/pgSQL functions strictly for dynamic PG partition DDL.
12. **SQLite / Cloudflare D1 / Durable Objects discipline:** `INTEGER PRIMARY KEY AUTOINCREMENT` on mutable/deletable streams, `BEGIN IMMEDIATE` + `WAL` + `busy_timeout >= 5000` + serialized single writer (`produce_concurrency = 1`) + `Liteque`'s `wasEmpty` read-only idle probe + `ORDER BY timestamp, seq` tie-breaker + `json_each(?)` batching + D1 single-`DB.batch` atomic EventStore+Outbox integration + `pragma_freelist_count()` / paced `incremental_vacuum` (or `VACUUM INTO`) + Durable Object `ctx.storage.setAlarm()`.
13. **Separate poison-message handling (`emt_dead_letters` + `PGQ`-style side retry isolation):** Never let one consumer's failing message stall retention/rotation or other consumers; follow Wolverine/PR #332's rule that transient broker outages retry rather than immediately dead-lettering unless an explicit exception rule matches.
14. **Fix Emmett's `emt_processors` locking (`#474`)** alongside this work: idle heartbeat renewal, `processor_instance_id` fencing in `store_processor_checkpoint`, `databaseSchemaName` in lock keys, and dropping the dead session `pg_advisory_unlock` call.
