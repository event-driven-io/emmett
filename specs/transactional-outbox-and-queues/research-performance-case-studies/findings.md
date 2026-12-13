# Performance Case Studies, Postmortems, and Benchmarks: PostgreSQL & SQLite Queues, Transactional Outboxes, and Kafka-on-DB

This document compiles published production case studies, postmortems, and performance benchmarks for PostgreSQL and SQLite job queues, transactional outboxes, append-only logs, and edge SQLite systems (Cloudflare D1 and Durable Objects). Every number reported below is quoted from published engineering posts, documentation, or benchmark repositories, with the underlying hardware, workload, and test parameters explicitly labeled.

## Case Study & Benchmark Summary Table

| Tool / Org | Workload & Conditions | Measured Numbers | Bottleneck Hit | Mitigation That Worked | Source URL |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Hatchet V1** | Workflow runs on AWS RDS `m7g.2xlarge` (8 vCPU) and `m7g.8xlarge` | `m7g.2xlarge`: 100 runs/s (15% CPU, ~400 IOPS, 2.5 ms write, 40 ms exec); 500 runs/s (60% CPU, 600 IOPS, 2.6 ms write, 48 ms exec); 2,000 runs/s (83% CPU, 800 IOPS, 5.7 ms write, 220 ms exec). `m7g.8xlarge`: >10,000 tasks/s | Direct worker `SKIP LOCKED` polling contention, transaction multipliers (~25k+ tx/s bursts), and bloat from mixing hot queues with monitoring/history tables | Introduced centralized orchestrator buffering writes/pools, isolated hot queue tables from history/monitoring, partitioned tables, and avoided `PARTITION BY` window anti-patterns | https://docs.hatchet.run/self-hosting/benchmarking |
| **incident.io** | Production on-call escalation "ticker" queue in Go + PostgreSQL (~900-table primary DB) | **3.5× peak capacity increase**; dedicated `escalation_jobs` table **15×–60× smaller on disk** | `SAVEPOINT` per item inside a `SKIP LOCKED` batch claim created MultiXact IDs and severe `LWLock:MultiXact` cache contention; workers×pods claimer storm | Removed `SAVEPOINT` (decoupled claim from isolated processing tx), extracted lean queue table, excluded updated `claimed_until` from all indexes + `fillfactor = 85` for HOT updates, and switched to 1 claimer goroutine per Kubernetes pod | https://incident.io/blog/how-savepoints-quietly-throttled-our-postgres-queue |
| **Brandur Leach / River (PostgreSQL)** | `river bench` synthetic no-op jobs on 8-core 2022 M2 MacBook Air, 2,000 Go worker goroutines | **~46,000 jobs/s** (no-op synthetic baseline) | Historical PG queues collapsed under MVCC dead tuples when long-running transactions pinned `xmin` and blocked autovacuum | Binary protocol (`pgx`), `COPY FROM` bulk inserts, batched completions, short transactions, and transactionally staged job drains | https://riverqueue.com/docs/benchmarks |
| **River (SQLite driver)** | Synthetic no-op jobs & workflow tasks on Apple M4 MacBook Pro | **~10,000 jobs/s** (~¼ the speed of Postgres on the same machine); **1,400–2,100** complex workflow tasks/s | Single-writer serialization in SQLite limits peak concurrent write throughput relative to Postgres | Keep transactions short, batch writes, and graduate to PostgreSQL when concurrent write throughput exceeds single-file limits | https://riverqueue.com/docs/benchmarks |
| **Tembo / `pgmq`** | Non-partitioned queue, 1-hour sustained test on 16 vCPU / 32 GB RAM; 22 B and 1 KB payloads; 5 prod + 40 cons (batch 10) or 10 prod (batch 1) + 30 cons (batch 10) | **>30,000 msg/s** sustained | Table/index bloat under continuous churn and multi-tenant FIFO contention | `pg_partman` integration (`pgmq.create_partitioned()`), separate archive tables, and FIFO grouped reads (`read_grouped`, `read_grouped_rr`, `read_grouped_head`) | https://github.com/pgmq/pgmq |
| **Graphile Worker** | Official benchmark with batching (`concurrentJobs: 24`, `maxPoolSize: 25`, `localQueue.size: 500`, `completeJobBatchDelay: 0`) | **~183,000 jobs/s** executed (**~196,000 jobs/s** across 4 instances); **~202,000 jobs/s** queued via single `add_jobs` batch (~172k/s single client); **4.16 ms** avg latency (13.84 ms max) | Unbatched per-job round-trips drop throughput by orders of magnitude (~10k jobs/s baseline on modest setups) | Local in-memory queue batching (`localQueue.size`), bulk `add_jobs`, `LISTEN/NOTIFY` wakeups, and deleting completed jobs immediately | https://worker.graphile.org/docs/performance |
| **37signals / Solid Queue** | HEY production email workload (MySQL primary; Rails 8 supports MySQL, PG, SQLite) | **~20 million jobs/day** in production | SQLite lacks `FOR UPDATE SKIP LOCKED` and throws `SQLite3::BusyException` (`SQLITE_BUSY`) under concurrent workers sharing the primary app DB | Use `FOR UPDATE SKIP LOCKED` on MySQL 8+/PG; for SQLite, isolate queue into its own DB file (`production_queue.sqlite3`), enable WAL mode, and set `busy_timeout >= 5000` | https://dev.37signals.com/solid-queue-1-0-released/ |
| **Milan Jovanović / MassTransit PG Outbox** | .NET + PostgreSQL transactional outbox (1-min runs, batch size 1,000) | Baseline: **1,350 msg/s** → Covering index + batch DB updates: **2,700 msg/s** → 5 parallel `SKIP LOCKED` workers + batch broker publish: **32,500 msg/s** (>2.8B msg/day) | N+1 row-by-row publishing/updating, 70 ms poll queries lacking covering index, and single-worker serialization | Covering index (poll query dropped from ~70 ms to 1 ms), batched SQL updates/deletes, 5 parallel `SKIP LOCKED` workers, and batched broker publishing | https://milanjovanovic.tech/blog/scaling-the-outbox-pattern |
| **GitLab (Subtransactions)** | Production PostgreSQL cluster under high concurrency with nested `SAVEPOINT` / subtransactions | **`PGPROC_MAX_CACHED_SUBXIDS = 64`** hard per-backend cache threshold | Exceeding 64 subtransactions overflows per-backend cache to `pg_subtrans`, causing `SubtransSLRU` / `SubtransControlLock` stalls across the cluster | Audited and eliminated subtransactions (`SAVEPOINT` / ORM nested transactions / PL/pgSQL `EXCEPTION` blocks) on hot write paths | https://about.gitlab.com/blog/2021/09/29/why-we-spent-the-last-month-eliminating-postgresql-subtransactions/ |
| **Sentry (XID Wraparound)** | Production primary PostgreSQL cluster (July 20, 2015 outage) | Hard write shutdown at 32-bit XID limit (**~2.14B** transactions; shutdown triggered ~1M XIDs before wraparound) | High write volume outpaced autovacuum freezing of `relfrozenxid`, triggering protective read-only stop | Aggressive per-table autovacuum/freeze tuning, `age(datfrozenxid)` alerting (>200M warn / >500M crit), and `VACUUM FREEZE` recovery | https://blog.sentry.io/transaction-id-wraparound-in-postgres/ |
| **PgQue (PgQ Rotating Tables) vs `SKIP LOCKED`** | Held `xmin` horizon stress test (`benchmark/xmin-horizon/`; 800–2,000 events/s, 30-min held `xmin`) | Under held `xmin`: `SKIP LOCKED` dead tuples grew **~14×**, table size **~15×**, dequeue throughput fell **~35%** (55–87% CPU at 2k/s). PgQue stayed at **`n_dead_tup = 0`**, full throughput, **~14% CPU**. Peak harness batch-ack: **47,282 jobs/s** | Pinned `xmin` prevents autovacuum from reclaiming dead tuples created by `UPDATE`/`DELETE` in `SKIP LOCKED` queues | Append-only rotating child tables reclaimed via `TRUNCATE` once all consumers pass a tick boundary (tradeoff: one stalled consumer pins rotation) | https://pgque.dev |
| **`pg-queue-pubsub-benchmark`** | AWS `c7i.xlarge` (4 vCPU), 1 KB payload, 4 partitions, 10 writers (batch 100), 5 consumer groups × 4 readers (batch 200) | Single-node pub-sub: **5,037 msg/s** write (4.92 MiB/s; p50 5.28 ms, p99 38.66 ms), **25,183 msg/s** read (24.59 MiB/s; p50 3.54 ms, p99 27.13 ms), E2E p50 8.76 ms / p99 60.09 ms. 3-node sync replication: **2,397 msg/s** (2.34 MiB/s), E2E p95 **536 ms** / p99 **920 ms** | Synchronous replication RTT multiplies commit latency and halves sustainable throughput | Batch reads/writes, partition queues, and budget explicitly for sync-replication latency overhead | https://github.com/stanislavkozlovski/pg-queue-pubsub-benchmark |
| **Sequin vs Debezium** | Single PG logical replication slot (`pgoutput`) → AWS MSK Kafka, 16 vCPU / 32 GiB, ~200 B rows | **Sequin**: **58,000 ops/s** (~10.64 MB/s; up to 40 MB/s on larger rows; avg ~55 ms, p99 ~253 ms). **Debezium Server**: **20,000 ops/s** (~4 MB/s). **Debezium MSK Connect** (8 MCUs / 32 GiB): **~6,000 ops/s** (avg ~258 ms, p99 ~499 ms) | Polling queues and single-threaded CDC connectors bottleneck on DB round-trips, table churn, and snapshotting | Stream directly from PG WAL (`pgoutput`), buffer in memory, advance `confirmed_flush_LSN`, hash-partition by PK, and keep hot delivery/dedup state in Redis sorted sets (poison pills isolated in PG) | https://sequinstream.com |
| **Tansu (Kafka-on-SQLite/PG)** | `kafka-producer-perf-test`, 1 KB records, SQLite backend & Proxy mode | SQLite on AWS `t3.micro` (1 vCPU, 1 GB): **~7,000 msg/s** (~6.8 MB/s, ~35 ms avg, 206 ms max, 27 MB RSS). SQLite on Mac M4 NVMe: **~50,000 msg/s** (~48.8 MB/s, p50 2 ms, p95 4 ms, p99 89 ms, p99.9 108 ms, 20 MB RSS). Proxy mode: **~60,000 rec/s** sub-ms p99 | Disk `fsync`/EBS credit exhaustion on constrained VMs; single-row transaction overhead on PG | Batch Kafka record sets into single DB transactions (`COPY FROM` on PG) and keep RSS minimal in async Rust | https://github.com/tansu-io/tansu |
| **Watermill SQL (PostgreSQL)** | `ThreeDotsLabs/watermill-benchmark`, 16–256 B payloads | Publish: **~2,500–3,000 msg/s**. Subscribe `batch=1`: **~100–130 msg/s**. Subscribe `batch=100`: **7,800–9,500 msg/s** | Unbatched `batch=1` polling incurs severe per-message round-trip and transaction locking overhead | Increase subscriber batch size to 100+ and add partial indexes for pending messages | https://github.com/ThreeDotsLabs/watermill-benchmark |
| **Stephen Margheim (SQLite WAL)** | Rails + Puma load-tested with `hey -z 10s -m POST` on Apple M1 Max MacBook Pro | 1 conn: **750 RPS** (1.33 ms avg); 4 conns: **1,889 RPS** (2.10 ms); 8 conns: **2,572 RPS** (3.10 ms); 10 conns: **2,730 RPS** (3.67 ms); **16 conns: cliff drop to 633 RPS** (26.4 ms avg, **5.4 s** slowest) | Writer lock contention cliff when concurrent write requests exceed worker pool / serialization point | Enable WAL + `BEGIN IMMEDIATE` + `busy_timeout`, match concurrency to serialization sweet spot, and batch writes in explicit transactions | https://fractaledmind.github.io/2023/12/05/sqlite-myths-linear-writes-dont-scale/ |
| **Cloudflare D1** | Serverless single-threaded SQLite backed by one Durable Object; production SSR case study (1M-row table, 60k req/mo) | Formula: `Max QPS ≈ 1 / avg_query_duration_sec` (~1,000 QPS @ 1 ms, ~10 QPS @ 100 ms); **10 GB** hard cap/DB; **100 KB** max SQL. Unindexed CTE case study: 71k queries scanned **61.69B rows**, P50 **>5,000 ms** | Single-threaded execution queue overload (`D1_ERROR: D1 DB is overloaded`), full-table scan billing/latency spikes, and 10 GB cap | Mandatory indexed queries + precomputed summary tables (cut reads by 99.999%), `db.batch()` (counts as 1 Worker API call), Read Replication, and deterministic manual sharding across D1 DBs | https://developers.cloudflare.com/d1/platform/limits/ |
| **Cloudflare Durable Objects (SQLite)** | Colocated `ctx.storage.sql` inside single-threaded edge actors | Soft limit **~1,000 RPS** per DO; sub-ms local SQL; **10 GB**/DO; **8 MB** max row/BLOB; **100 KB** max SQL; **100** bound params/query | Single-threaded "God Object" DO throws `overloaded` beyond ~1k RPS; long cursors stall WAL checkpointing | Shard horizontally across per-tenant/per-entity DOs; run atomic local transactional outbox flushed via `ctx.storage.setAlarm()` | https://developers.cloudflare.com/durable-objects/platform/limits/ |

---

## 1. PostgreSQL Queue Scaling Case Studies & Postmortems

### 1.1 Hatchet: From Direct `SKIP LOCKED` Polling to the V1 Orchestrator Engine

Hatchet's engineering team documented why a textbook `SELECT ... FOR UPDATE SKIP LOCKED` table works cleanly up to roughly 100–500 tasks/second but hits hard walls when workflows scale to thousands of tasks/second (producing bursts of 25,000+ database transactions/second due to state transitions, step dependencies, logs, and metadata multiplying per logical task). Three structural bottlenecks forced their V1 engine re-architecture:

1. **Direct Worker Polling Contention:** Hundreds of distributed workers long-polling the central tasks table simultaneously contended on the same leading index pages and drove sharp DB CPU spikes.
2. **Mixing Hot Queue State with History & Monitoring:** Keeping high-churn queue rows in the same tables as long-lived audit, monitoring, and history rows caused severe table and index bloat, degrading `SKIP LOCKED` scans.
3. **Multi-Tenant Fairness Limits:** Attempting fair multi-tenant scheduling with SQL window functions (`PARTITION BY`) fails directly in Postgres (`ERROR: FOR UPDATE is not allowed with window functions`) and degrades index scan paths on hot queues.

**Mitigations & Measured V1 Benchmarks** (https://docs.hatchet.run/self-hosting/benchmarking, https://hatchet.run/blog/fastest-postgres-inserts, https://hatchet.run/blog):
Hatchet V1 introduced a centralized orchestrator service to buffer writes, pool connections, and coordinate flow rather than letting workers hammer Postgres directly; strictly separated hot queue tables from monitoring/history tables; and used partitioned tables so expired data is dropped instead of vacuumed. Published V1 benchmarks on AWS RDS `m7g.2xlarge` (8 vCPU) show predictable scaling:
- **100 runs/sec:** ~15% DB CPU, ~400 IOPS, ~2.5 ms write latency, ~40 ms avg execution time.
- **500 runs/sec:** ~60% DB CPU, ~600 IOPS, ~2.6 ms write latency, ~48 ms avg execution time.
- **2,000 runs/sec:** ~83% DB CPU, ~800 IOPS, ~5.7 ms write latency, ~220 ms avg execution time.
- **`m7g.8xlarge` cluster:** Validated past **10,000 tasks/sec** without exhausting database resources.

### 1.2 incident.io: How `SAVEPOINT` Quietly Throttled a Postgres Queue (3.5× Capacity Recovery)

In a landmark production postmortem (https://incident.io/blog/how-savepoints-quietly-throttled-our-postgres-queue), incident.io load-tested their on-call escalation "ticker" queue running inside a ~900-table primary Postgres database and discovered negative scaling: adding more worker goroutines *reduced* throughput.

- **Root Cause 1 (`SAVEPOINT` + `LWLock:MultiXact`):** Claiming a batch with `UPDATE ... RETURNING ... SKIP LOCKED` and wrapping each item in a `SAVEPOINT` (subtransaction) caused every locked row to generate a **MultiXact ID**. Concurrent `SKIP LOCKED` scans then had to look up those MultiXact IDs through a lock-gated shared cache (`LWLock:MultiXact`), turning worker concurrency into a serialization bottleneck.
- **Root Cause 2 (Bloated Parent Table & Indexed Status Column):** Polling and updating rows directly on the wide `escalations` table created large dead tuples and forced secondary index rewrites on every claim.
- **Root Cause 3 (Claimer Storm):** Every worker goroutine on every Kubernetes pod issued its own `SKIP LOCKED` claim query (`Workers × Pods` concurrent scanners).

**Mitigations & Measured Result:**
1. Eliminated `SAVEPOINT` completely and decoupled claiming (`UPDATE ... SET claimed_until`) from per-tick isolated transactions.
2. Extracted a lean `escalation_jobs` queue table, shrinking row size **15× to 60× on disk**.
3. Kept the updated `claimed_until` column **out of every index** and set **`fillfactor = 85`** (leaving 15% free space per 8 KB page) so updates execute as in-page **HOT (Heap-Only Tuple)** updates without touching indexes.
4. Replaced per-worker polling with **one claimer goroutine per Kubernetes pod** feeding local workers through an in-memory buffered channel, reducing concurrent DB claim queries from `Workers × Pods` to `Pods`.
5. Combined result: **3.5× increase in peak throughput capacity**.

### 1.3 Brandur Leach & River: From "Failure by MVCC" (2015) to 46,000 Jobs/s (2023+)

Brandur Leach's 2015 essay *"Postgres Job Queues & Failure By MVCC"* (https://brandur.org/postgres-queues) documented the classic relational queue death spiral: high-churn `INSERT`/`UPDATE`/`DELETE` tables accumulate millions of dead tuples whenever a long-running transaction (such as a slow analytical query or replica with `hot_standby_feedback`) pins the cluster `xmin` horizon. Autovacuum cannot reclaim dead tuples newer than that horizon, causing workers to scan bloated indexes, spiking CPU, and snowballing backlogs. He later advocated **transactionally staged job drains** to isolate business mutations from queue churn.

In 2023, Brandur built **River** (https://brandur.org/river, https://riverqueue.com/docs/benchmarks) to capture transactional job atomicity without repeating legacy queue mistakes, combining `pgx` binary protocol, `COPY FROM` bulk inserts, batched completions, minimal round-trips, and disciplined transaction lifecycles:
- **PostgreSQL synthetic benchmark (`river bench`):** **~46,000 no-op jobs/s** on an 8-core 2022 Apple M2 MacBook Air with 2,000 worker goroutines.
- **SQLite driver comparison:** On an Apple M4 MacBook Pro, River on SQLite achieved roughly **~10,000 jobs/s** (~¼ the speed of PostgreSQL on the same hardware) for synthetic no-op jobs, and **1,400–2,100 tasks/s** for complex workflow tasks.
- **Caveat highlighted by River's docs:** Synthetic benchmarks on clean tables overstate sustained multi-month production capacity; autovacuum throughput and IOPS govern long-horizon stability.

### 1.4 Tembo / `pgmq`: 30,000+ msg/s, FIFO Grouped Reads, and `pg_partman`

`pgmq` (https://github.com/pgmq/pgmq) is a Rust/SQL PostgreSQL extension modeling SQS-like visibility timeouts (`vt`) over per-queue tables (`pgmq.q_{name}`) claimed via `FOR UPDATE SKIP LOCKED` CTEs.

- **Sustained Benchmark (PGConf EU / Tembo):** On a **16 vCPU, 32 GB RAM** instance over a **1-hour sustained test window** using a non-partitioned queue with 22-byte and 1 KB payloads (tested with 5 producers + 40 consumers at batch size 10, and 10 producers at batch size 1 + 30 consumers at batch size 10), `pgmq` sustained **>30,000 msg/s**. Local micro-benchmarks of `send_pgmq` also report ~9,600 TPS with sub-millisecond average transaction latency under multi-client local load.
- **FIFO Grouped Reads:** To avoid single-queue head-of-line blocking under multi-tenant FIFO requirements, `pgmq` implements three distinct grouped-read queries: `pgmq.read_grouped` (SQS FIFO style, fills batch from earliest eligible group), `pgmq.read_grouped_rr` (round-robin fairness across groups), and `pgmq.read_grouped_head` (fetches one head message per distinct group via `FOR UPDATE SKIP LOCKED` for maximum cross-group parallelism).
- **Bloat Mitigation:** Moving completed messages to archive tables (`pgmq.archive()`) and using **`pg_partman`** via `pgmq.create_partitioned()` (by `enqueued_at` time interval or `msg_id` count) lets operators drop old partitions cleanly instead of running continuous large `DELETE` + `VACUUM` cycles.

### 1.5 `pg-boss` v10/v11, `Graphile Worker`, and `BullMQ`

Node.js Postgres queues illustrate the exact schema and batching evolution required to survive production churn:

- **`pg-boss` v10 and v11 Architecture Shifts** (https://github.com/timgit/pg-boss):
  - **v10** introduced native partitioned job tables (`partition: true`), explicit queue registration (`createQueue`), and queue policies (`singleton`, `short`, `express`) to isolate high-volume queues and allow instant partition cleanup instead of scanning one monolithic `job` table.
  - **v11** **removed the separate `pgboss.archive` table entirely**. Copying every completed job out of `job` into `archive` doubled write amplification and MVCC churn; v11 keeps finished jobs in their partitioned `pgboss.job` tables until retention expiry cleans them up. Both v10 and v11 required non-automatic schema migrations due to the partitioning layout change.
- **`Graphile Worker` Batching vs Unbatched Throughput** (https://worker.graphile.org/docs/performance):
  - Historical single-job baselines on modest hardware sit around ~10,000 jobs/s, and unbatched polling degrades throughput by orders of magnitude.
  - With local queue batching enabled (`concurrentJobs: 24`, `maxPoolSize: 25`, `localQueue.size: 500`, `completeJobBatchDelay: 0`, `failJobBatchDelay: 0`), official docs report **~183,000 jobs/s** executed (scaling to **~196,000 jobs/s** across 4 Graphile Worker instances), **~202,000 jobs/s** queued in a single `add_jobs` batch call (~172,000 jobs/s from a single client), **4.16 ms** average job pickup latency (13.84 ms max) via `LISTEN/NOTIFY`, and 68 ms worker startup/shutdown. Graphile Worker deletes completed jobs immediately (retaining only permanently failed rows) to keep active indexes memory-resident.
- **Comparison with Redis (`BullMQ`):** Redis/Valkey-backed BullMQ sustains >10k+ jobs/s easily on modest instances (e.g., AWS Graviton) without impacting primary DB IOPS or MVCC bloat, and offers rich workflow DAGs, rate limiters, and parent-child flows; Postgres queues win when transactional atomicity with domain writes and zero extra broker infrastructure outweigh isolating extreme sustained queue churn.

### 1.6 37signals / Rails `Solid Queue`: 20M Jobs/Day & SQLite Lock Contention Lessons

Created by 37signals and shipped as Rails 8's default Active Job backend, **Solid Queue** processes **~20 million jobs per day** in production for HEY (https://dev.37signals.com/solid-queue-1-0-released/).

- **MySQL 8+ / PostgreSQL Path:** Hundreds of workers poll `solid_queue_ready_jobs` concurrently using `SELECT ... FOR UPDATE SKIP LOCKED`, claiming distinct jobs in microseconds without Redis/Sidekiq.
- **SQLite `SQLITE_BUSY` Reality:** SQLite does **not** support `FOR UPDATE SKIP LOCKED` and serializes writes at the database-file level. Running Solid Queue workers alongside web traffic against a single SQLite file quickly raises `SQLite3::BusyException` (`SQLITE_BUSY`). Production mitigations documented by Rails/37signals are mandatory: (1) isolate Solid Queue into its own dedicated SQLite database file (`storage/production_queue.sqlite3`) separate from the primary app DB, (2) enable WAL mode (`journal_mode=WAL`), and (3) configure `timeout: 5000` (`PRAGMA busy_timeout = 5000`) or higher so competing writers wait cleanly instead of failing immediately. Workloads exceeding single-file write serialization graduate to PostgreSQL or MySQL.

### 1.7 .NET Outboxes (Milan Jovanović, MassTransit, Wolverine, Marten)

Published PostgreSQL outbox benchmarks and .NET production tuning guides expose how quickly naive outbox dispatchers hit I/O and pool ceilings:

- **Milan Jovanović's "Scaling the Outbox Pattern"** (https://milanjovanovic.tech/blog/scaling-the-outbox-pattern) measured a PostgreSQL outbox over 1-minute runs with batch size 1,000:
  - **Baseline (sequential read, row-by-row publish & update):** **1,350 msg/s** (81,000 messages/min).
  - **Covering index + batched SQL updates (single worker):** **2,700 msg/s** (2× gain; covering index cut the poll query from **~70 ms to 1 ms**).
  - **5 parallel workers (`FOR UPDATE SKIP LOCKED`) + MassTransit batch publishing:** **32,500 msg/s** (equivalent to **>2.8 billion messages/day**).
- **Wolverine / Marten / MassTransit Production Pitfalls:**
  - **ADO.NET Connection Pool Starvation:** Aggressive concurrent inbox/outbox worker threads opening simultaneous DB transactions exhaust Npgsql's `Maximum Pool Size` and cause timeout cascades under traffic spikes.
  - **`OutboxState` Contention:** In MassTransit's EF Core/PostgreSQL outbox, multiple threads updating delivery state rows for the same delivery ID contend heavily on row locks and bloat `OutboxMessage`/`OutboxState` unless aggressive per-table autovacuum (`autovacuum_vacuum_scale_factor = 0.05`, `autovacuum_analyze_scale_factor = 0.02`) and bulk deletes (`DELETE FROM outbox_messages WHERE id = ANY(@ids)`) are applied.
  - **Marten Event Append Overhead:** Combining inline projections with heavy outbox dispatch lengthens transaction durations and holds row locks longer; Marten's `EventAppendMode.Quick` reduces per-append metadata overhead on high-write event streams.

### 1.8 Core PostgreSQL Engine Pitfalls & Storage Mitigations

Production postmortems and database engineering benchmarks across GitLab, Sentry, Cybertec, Depesz, Haki Benita, and Timescale converge on six recurring PostgreSQL queue failure modes:

1. **`SKIP LOCKED` $O(W \cdot K)$ Head-of-Queue Scanning Cliff:** `SKIP LOCKED` avoids *waiting* on locked rows, not *visiting* them. When $W$ workers concurrently scan the head of a queue with $K$ locked leading rows, each worker traverses and skips rows locked by earlier workers, turning an $O(1)$ pop into quadratic/multiplicative index and heap churn. **Fix:** One claimer per pod with an in-memory channel (incident.io), jittered exponential backoff on empty polls, or hash-bucketed queue partitions (`queue_id % N`).
2. **Subtransaction Cache Overflow (`SubtransSLRU` / `SubtransControlLock`):** Documented in GitLab's 2021 postmortem (https://about.gitlab.com/blog/2021/09/29/why-we-spent-the-last-month-eliminating-postgresql-subtransactions/), each Postgres backend caches at most **`PGPROC_MAX_CACHED_SUBXIDS = 64`** subtransaction IDs locally. Exceeding 64 `SAVEPOINT`s or PL/pgSQL `EXCEPTION` blocks per transaction overflows into `pg_subtrans`, triggering global `SubtransSLRU` lightweight lock contention that stalls the cluster. **Fix:** Zero savepoints/subtransactions on hot queue paths.
3. **32-Bit XID Burn & Wraparound Shutdown:** Documented in Sentry's July 20, 2015 outage postmortem (https://blog.sentry.io/transaction-id-wraparound-in-postgres/), high-churn queue transactions burn through PostgreSQL's 32-bit XID space (~2.14 billion usable XIDs). If autovacuum fails to freeze `relfrozenxid` (often blocked by idle-in-transaction sessions or stalled replication slots), Postgres forces a hard write shutdown ~1M XIDs before wraparound (`database is not accepting commands to avoid wraparound data loss`). **Fix:** Alert on `max(age(datfrozenxid))` at >200M (warn) and >500M (critical), enforce `idle_in_transaction_session_timeout`, and lower `autovacuum_freeze_max_age` on high-churn tables.
4. **`fillfactor` + HOT Updates:** Detailed by Cybertec (https://www.cybertec-postgresql.com/en/hot-updates-in-postgresql-for-better-performance/), setting `fillfactor = 80` to `90` leaves room on each 8 KB heap page for new tuple versions. When an `UPDATE` modifies no B-tree indexed columns (and on PG 16+, BRIN-indexed columns still permit HOT), Postgres performs an in-page Heap-Only Tuple update, skipping all index writes and dramatically cutting write amplification and index bloat.
5. **TOAST Compression (`LZ4` vs `pglz`):** Benchmarked by Depesz (https://www.depesz.com/2021/03/22/waiting-for-postgresql-14-allow-configurable-lz4-toast-compression/) and EDB/Cybertec after PostgreSQL 14 introduced configurable `LZ4` TOAST compression: for queues carrying large JSONB/TEXT/BYTEA payloads that spill to TOAST, `LZ4` cuts CPU overhead significantly—delivering **up to ~80% faster inserts** and near-uncompressed read speeds compared to legacy `pglz`, trading only a slight compression-ratio difference.
6. **`DETACH PARTITION CONCURRENTLY` vs `DELETE`:** Dropping expired queue partitions avoids generating dead tuples and vacuum debt, while `ALTER TABLE ... DETACH PARTITION ... CONCURRENTLY` (PG 14+) takes only a non-blocking `SHARE UPDATE EXCLUSIVE` lock on the parent table rather than an `ACCESS EXCLUSIVE` lock that halts concurrent queue producers and consumers.

---

## 2. Kafka-on-PostgreSQL & Append-Only Log Case Studies

### 2.1 PgQ / PgQue: Append-Only Rotating `TRUNCATE` vs `SKIP LOCKED` Under Held `xmin`

Originally pioneered by Skype's PgQ (Skytools) and benchmarked against modern `SKIP LOCKED` queues by **PgQue** (`benchmark/xmin-horizon/`, https://pgque.dev), the rotating-table pattern replaces per-row `UPDATE`/`DELETE` mutations with lock-free inserts into 3+ rotating child tables. Consumers track independent tick/offset pointers, and once all consumers advance past a child table, maintenance reclaims the entire table with `TRUNCATE`—bypassing MVCC dead tuples and autovacuum completely.

**Published Stress-Test Numbers (Held `xmin` Horizon, 800–2,000 events/s, 30-min `xmin` hold):**
- **`SKIP LOCKED` Queue:** Dead tuples expanded **~14×**, physical table size bloated **~15×**, dequeue throughput dropped **~35%**, CPU spiked to **55–87%** under 2,000 events/s, and bystander queries suffered elevated latency from buffer-cache pollution.
- **PgQue (Rotating `TRUNCATE`):** Hot event tables stayed at **`n_dead_tup = 0`**, physical storage stayed flat, producer/consumer throughput remained unaffected, and CPU stayed around **~14%**.
- **Peak Harness Throughput:** Tuned batch-ack configurations in the PgQue benchmark harness reached **47,282 jobs/s**.
- **Operational Tradeoffs:** (1) A single stalled or slow consumer pins the lowest tick and prevents rotation/truncation until it catches up or is dropped; (2) `TRUNCATE` takes an `ACCESS EXCLUSIVE` lock on the rotated child table (isolated from the active write table, but still sensitive to long analytical queries reading that child).

### 2.2 `pg-queue-pubsub-benchmark`: Single-Node vs Synchronous Replication Reality

Published at https://github.com/stanislavkozlovski/pg-queue-pubsub-benchmark, this benchmark tests an append-only partitioned PostgreSQL pub-sub log on AWS `c7i.xlarge` (4 vCPU) with 1 KB payloads, 4 partitions, 10 writers (batch size 100), and 5 consumer groups × 4 readers = 20 readers (batch size 200):

- **Single-Node `c7i.xlarge` (4 vCPU):**
  - **Write Throughput:** **5,037 msg/s** (4.92 MiB/s); latency p50 **5.28 ms**, p95 **6.22 ms**, p99 **38.66 ms**.
  - **Read Throughput:** **25,183 msg/s** (24.59 MiB/s); latency p50 **3.54 ms**, p95 **4.67 ms**, p99 **27.13 ms**.
  - **End-to-End Latency:** p50 **8.76 ms**, p95 **10.65 ms**, p99 **60.09 ms**.
- **3-Node Synchronously Replicated `c7i.xlarge`:**
  - **Sustained Rate:** Drops more than 2× to **2,397 msg/s** (2.34 MiB/s).
  - **End-to-End Latency:** Jumps dramatically to p95 **536 ms** and p99 **920 ms**.

This result highlights a critical sizing rule: local or single-node async benchmarks drastically overstate HA multi-AZ synchronous-replication throughput and tail latency.

### 2.3 Sequin: WAL Logical Replication, In-Memory Buffering, and Moving Hot Delivery State Out of Postgres

Sequin (https://sequinstream.com, https://github.com/sequinstream/sequin) streams changes from PostgreSQL into sinks (Kafka, SQS, Redis, webhooks) without polling queue tables:

- **Architecture:** Connects directly to a PostgreSQL logical replication slot (`pgoutput`), streams row mutations ordered by LSN into **in-memory buffers**, and periodically advances `confirmed_flush_LSN` so Postgres can prune WAL segments. Historical backfills crawl source tables in primary-key/CTID batches coordinated with the WAL stream.
- **Hot Delivery State & Ordering:** To scale across CPU cores while preserving per-entity order, Sequin consistent-hashes messages by primary key. Crucially, rather than hammering Postgres tables with hot delivery-state updates, Sequin tracks delivery state and deduplication at the delivery leaf in **Redis sorted sets** and writes only failed "poison pill" messages back to a Postgres table so they cannot stall healthy partitions.
- **Measured Benchmarks vs Debezium (16 vCPU / 32 GiB, ~200 B row size, single PG replication slot → AWS MSK Kafka):**
  - **Sequin:** **58,000 ops/s** (~10.64 MB/s; >50,000 ops/s and up to **40 MB/s** on larger payloads), average end-to-end latency **~55 ms**, p99 **~253 ms**.
  - **Debezium Server (16 vCPU / 32 GiB):** **20,000 ops/s** (~4 MB/s).
  - **Debezium on MSK Connect (max 8 MCUs / 32 GiB):** Hard ceiling at **~6,000 ops/s**, average latency **~258 ms**, p99 **~499 ms** due to single-threaded snapshotting/connector bottlenecks.

### 2.4 Tansu (ex-Nisshi) & Watermill SQL: Batching Determines Whether SQL Brokers Break

- **Tansu** (https://github.com/tansu-io/tansu), an async Rust Kafka-protocol broker backed by SQLite, PostgreSQL, or S3, published `kafka-producer-perf-test` benchmarks with **1 KB records**:
  - **SQLite on AWS `t3.micro` (1 vCPU, 1 GB RAM, EBS):** **~7,000 msg/s** (~6.8 MB/s), ~35 ms avg latency (max ~206 ms under EBS/credit limits), **~27 MB RSS**.
  - **SQLite on Apple Mac M4 (NVMe SSD):** **~50,000 msg/s** (~48.8 MB/s), latency p50 **2 ms**, p95 **4 ms**, p99 **89 ms**, p99.9 **108 ms**, max **~114 ms**, **~20 MB RSS**.
  - **PostgreSQL Backend:** Relies on Kafka record-batch framing mapped into bulk SQL operations (`COPY FROM`) to amortize per-transaction WAL commit cost.
  - **Kafka Proxy Mode:** **~60,000 records/s** with sub-millisecond p99 latency on modest hardware.
- **Watermill SQL (PostgreSQL)** (https://github.com/ThreeDotsLabs/watermill-benchmark) provides a stark measurement of why unbatched SQL subscribers collapse:
  - **Publish (16–256 B payloads):** **~2,500–3,000 msg/s**.
  - **Subscribe unbatched (`batch size = 1`):** Collapses to **~100–130 msg/s** due to per-message polling round-trips and row locking.
  - **Subscribe batched (`batch size = 100`):** Recovers ~70× to **7,800–9,500 msg/s**.

---

## 3. SQLite, Cloudflare D1, and Durable Objects Queue & Outbox Performance

### 3.1 SQLite WAL Write Throughput, `BEGIN IMMEDIATE`, and the Concurrency Cliff

SQLite allows only **one active writer at a time** per database file. In WAL mode (`PRAGMA journal_mode = WAL`), readers no longer block writers and vice versa, but two distinct traps cause sudden latency cliffs and `SQLITE_BUSY` failures:

1. **The Deferred Transaction Upgrade Trap** (https://tenthousandmeters.com/blog/sqlite-concurrent-writes-and-database-is-locked-errors/): Default `BEGIN` transactions are `DEFERRED`—they start as read transactions and upgrade to write locks on the first mutating statement. If two concurrent transactions both hold read snapshots and attempt to upgrade, SQLite **immediately returns `SQLITE_BUSY` and ignores `busy_timeout`** to prevent deadlock. Opening write transactions with **`BEGIN IMMEDIATE`** acquires the write lock upfront so competing writers queue cleanly inside `PRAGMA busy_timeout = 5000`.
2. **The `fsync` & Concurrency Cliff:** Auto-commit single-row inserts incur one `fsync` per row (~500–1,500 writes/s). Batching 500–5,000 rows inside a single `BEGIN IMMEDIATE ... COMMIT` transaction with `PRAGMA synchronous = NORMAL` amortizes `fsync` overhead and reaches **50,000–200,000+ rows/s** on local NVMe.
3. **Measured Write-Concurrency Cliff (Stephen Margheim, Apple M1 Max MacBook Pro, Rails + Puma, `hey -z 10s -m POST`)** (https://fractaledmind.github.io/2023/12/05/sqlite-myths-linear-writes-dont-scale/):
   - **1 concurrent request:** **750 write RPS** (1.33 ms avg).
   - **2 concurrent requests:** **1,080 write RPS** (1.83 ms avg).
   - **4 concurrent requests:** **1,889 write RPS** (2.10 ms avg).
   - **8 concurrent requests:** **2,572 write RPS** (3.10 ms avg).
   - **10 concurrent requests (matching Puma workers):** **2,730 write RPS** (3.67 ms avg) — peak sweet spot (~35M+ write req/day capacity).
   - **16 concurrent requests:** **Cliff drop to 633 write RPS** (26.4 ms avg, tail jumping to **5.4 seconds**) as write-lock queuing and busy-handler retry contention thrash CPU.

### 3.2 SQLite Freelist Bloat, `auto_vacuum = INCREMENTAL`, and WAL Checkpoint Starvation

High-churn SQLite queues (constant `INSERT` + `DELETE`) hit a maintenance trap when reclaiming disk space in WAL mode:

- **Freelist Accumulation:** Deleted pages move to an internal freelist rather than shrinking the file. `auto_vacuum = FULL` shifts trailing pages and truncates on *every* commit, causing unpredictable write amplification and write-lock stalls.
- **`auto_vacuum = INCREMENTAL` + WAL Interaction:** Running `PRAGMA incremental_vacuum(N)` writes page-relocation frames into the `-wal` file rather than directly shrinking the main `.db` file while readers are active. Physical disk space is **not** returned to the OS until a WAL checkpoint (`PRAGMA wal_checkpoint(TRUNCATE)`) completes.
- **Checkpoint Starvation:** Default automatic `PASSIVE` checkpoints trigger at 1,000 WAL pages, but any **long-running read transaction or unclosed cursor** pins an older snapshot and prevents checkpoints from resetting/truncating the WAL. Under continuous queue writes, both the `-wal` file and freelist grow without bound.
- **Mitigations:** Keep all read transactions short; run paced chunked reclamation (`PRAGMA incremental_vacuum(200)` to `500` during idle ticks instead of an unbounded call that blocks writers for hundreds of ms); explicitly coordinate `TRUNCATE` checkpoints when readers drain; or disable auto-vacuum (`auto_vacuum = 0`) and run periodic `VACUUM INTO` + atomic file swaps during maintenance windows.

### 3.3 Cloudflare D1: Single-Threaded QPS Ceiling, Batch Limits, and Production Traps

Cloudflare D1 (https://developers.cloudflare.com/d1/platform/limits/) runs serverless SQLite backed by a **single Durable Object** per database (with optional Read Replicas hosted on separate DOs for regional read scaling).

- **Hard Throughput Bound:** Because each primary D1 database executes SQL strictly one statement at a time, maximum throughput follows `Max QPS ≈ 1 / avg_query_duration_sec` (**~1,000 QPS** at 1 ms/query; **~10 QPS** at 100 ms/query). Excess concurrent traffic queues internally until D1 rejects requests with `D1_ERROR: D1 DB is overloaded. Requests queued for too long`.
- **Latency Profile:** Same-region / Smart Placement SQL execution is sub-ms to low tens of ms (`queryBatchTimeMs`), while cross-continent round-trips to the primary without Read Replication reach **200–400 ms+**.
- **Platform Limits & Batching:** **10 GB** hard storage cap per database (non-increasable); **100 KB** max SQL statement length. The **`db.batch([...])`** API sends multiple statements in one network hop and counts as **1 Worker API invocation** (avoiding *"Too many API requests by single Worker invocation"* errors when executing hundreds or thousands of writes).
- **Published Production Case Studies:**
  - *Unindexed Full-Scan Crisis:* A production SSR app (~60k req/mo) ran unindexed CTE aggregations on a 1M-row table per request; **71,000 queries scanned 61.69 billion rows**, pushing P50 latency past **5,000 ms** and inflating row-read billing. Precomputed summary tables and proper indexes cut rows read by **99.999%**.
  - *Bypassing the 10 GB Ceiling:* Multi-tenant SaaS event-log workloads hash tenant/user IDs deterministically across **50+ separate D1 database bindings** to scale past the 10 GB per-DB limit.

### 3.4 Cloudflare Durable Objects (SQLite Storage): Local Outbox Architecture & Limits

SQLite-backed Durable Objects (https://developers.cloudflare.com/durable-objects/platform/limits/) colocate SQLite on the same host and runtime memory as the actor (`ctx.storage.sql`), removing network round-trips for local queries.

- **Measured Throughput & Production Limits:**
  - **Soft Throughput Limit:** **~1,000 RPS** per individual DO instance (strictly single-threaded; heavier JSON serialization or wide scans reduce this ceiling; overload throws `overloaded`).
  - **Storage & Query Caps:** **10 GB** storage per DO (unlimited per account on Workers Paid), **8 MB** max string/BLOB/row size, **100 KB** max SQL statement, **100** max columns per table, **100** max bound parameters per query, **30 s** default CPU time per invocation (configurable up to **5 minutes**), **32 MiB** incoming WebSocket message size.
- **Transactional Outbox Pattern:** Because compute and SQLite live together inside one actor, domain mutations and outbox inserts execute atomically in sub-millisecond local transactions without distributed locks. A **DO Alarm (`ctx.storage.setAlarm`)** wakes the object to batch-read pending outbox rows, dispatch them downstream (HTTP or Cloudflare Queues), and mark them sent.
- **Critical Production Guardrails:** (1) Wrap constructor schema migrations in `blockConcurrencyWhile()` (and avoid `PRAGMA user_version`, which DO SQLite does not support); (2) keep cursors short so internal WAL checkpointing is not starved; (3) never route global traffic through a single "God Object" DO—shard horizontally by tenant, aggregate, or partition key to multiply the ~1,000 RPS per-DO limit across thousands or millions of instances.

---

## 4. Cross-Cutting Engineering Takeaways for Emmett

1. **Batching Is Non-Negotiable (10×–70× Swing):** Across every measured backend—Watermill SQL (100–130 → 7,800–9,500 msg/s), Milan Jovanović's PG outbox (1,350 → 32,500 msg/s), Graphile Worker (~10k → ~183k jobs/s), SQLite WAL (~1k → 50k–200k rows/s), and Cloudflare D1 (`db.batch()`)—unbatched per-message commits and polls collapse throughput by one to two orders of magnitude.
2. **Decouple Claiming from Worker Concurrency:** Having every worker thread issue `SKIP LOCKED` polls creates $O(W \cdot K)$ head-of-queue contention in Postgres (incident.io, Hatchet V1) and triggers the writer lock cliff above ~10 concurrent writers in SQLite (Margheim). Use **one batch claimer per process/pod** feeding an in-memory channel, or an orchestrator/WAL-tailing relay.
3. **Never Use Savepoints/Subtransactions on Hot Queue Paths:** Both GitLab (64-subxid `SubtransSLRU` overflow) and incident.io (`LWLock:MultiXact` on `SKIP LOCKED` rows, 3.5× capacity loss) prove that ORM savepoints inside queue claim/process loops silently destroy Postgres scalability.
4. **Design Storage for Zero-Bloat Lifecycle from Day One:**
   - **PostgreSQL `SKIP LOCKED`:** Isolate hot queue tables from wide domain/history tables (15×–60× smaller rows), keep frequently updated lease/visibility columns out of all indexes + set `fillfactor = 80–85` for HOT updates, set `LZ4` TOAST compression on large JSONB/BYTEA payloads, avoid double-writing to archive tables (`pg-boss` v11), and partition by time/ID with `DETACH PARTITION CONCURRENTLY` for high-volume retention.
   - **PostgreSQL Append-Only / Outbox Logs:** For workloads exposed to long-running queries or lagging replicas (held `xmin`), PgQ-style rotating `TRUNCATE` tables or WAL logical replication (`pgoutput` like Sequin) stay immune to autovacuum starvation where `SKIP LOCKED` degrades 35%+.
   - **SQLite:** Always isolate high-churn queues to a dedicated DB file (`WAL` + `synchronous=NORMAL` + `busy_timeout >= 5000` + `BEGIN IMMEDIATE`), keep read transactions short to avoid WAL checkpoint starvation, and pace `PRAGMA incremental_vacuum(N)` (or rotate/swap files) so freelist reclamation never spikes latency.
5. **Budget for Synchronous Replication & Edge Single-Thread Caps:** Moving PostgreSQL from single-node to 3-node synchronous replication cut throughput >2× and increased p99 E2E latency ~15× (60 ms → 920 ms in `pg-queue-pubsub-benchmark`). On Cloudflare D1 and Durable Objects, design sharding early around the **~1,000 QPS/RPS** single-threaded ceiling and **10 GB** per-instance cap.
