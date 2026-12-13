# Source Code & Benchmark Audit: Kafka-on-DB & Append-Only Log Engines

Primary-source audit of five real-world database-backed event log, queue, and CDC engines: **`pg_broker`** (`justusepostgres/pg_broker`, `main`), **`Tansu` / `Nisshi`** (`tansu-io/tansu` -> `nisshi-io/solace-nisshi`, `main`), **`PGQ`** (`pgq/pgq`, `master`), **`Kafgres`** (`RayElg/kafgres`, `main`), and **`Sequin`** (`sequinstream/sequin`, `main`). Every benchmark number, SQL pattern, and architectural claim below is verified directly against the downloaded source files.

---

## 1. `pg_broker` (`justusepostgres/pg_broker`, branch `main`)

**Architecture:** Rust/`pgrx` PostgreSQL 17 extension paired with a stateless Rust Kafka TCP gateway (`pg-broker-gateway`). All topics, partition counters, magic-2 record batches, classic consumer groups, and committed offsets live in ordinary WAL-logged PostgreSQL heap tables with `fsync=on`, `full_page_writes=on`, and `synchronous_commit=on`. Per-partition `next_offset` counters are allocated transactionally via `SELECT ... FOR UPDATE` (no sequences, so rollback never creates offset gaps), fetches execute in a single `REPEATABLE READ` snapshot with commit-time `NOTIFY` wakeups and a 25 ms poll fallback, and it includes both a transactional outbox table (`broker.outbox` + `LISTEN pg_broker_outbox` + atomic batch relay) and inline `public.broker_publish(...)`.
- Sources: [README.md](https://github.com/justusepostgres/pg_broker/blob/main/README.md) (`sources/pg-broker/README.md` L30-L94, L188-L221).

### 1.1 Real OpenMessaging Benchmark (OMB) Progression (10k -> 100k msg/s)

All OMB trials used the unmodified upstream Java Kafka `3.6.1` driver (pinned OMB commit `5b1fa70951a323da26bd587174b58bb2c65b0b5c`), `1` topic, `16` partitions, `1 KiB` payloads, `acks=all`, `compression.type=none`, `linger.ms=5`, `batch.size=256 KiB`, `max.in.flight.requests.per.connection=1`, RF=1 on an isolated OCI ARM64 host (Ampere Altra, server capped to `2 CPUs` + `9 GiB` RAM, PostgreSQL `fsync=on`, `full_page_writes=on`, `synchronous_commit=on`).

#### Fixed 10,000 msg/s Optimization Ladder (Loopback, 80 GiB Volume, Kafka `flush.messages=1`)

| Variant | Mean Pub (msg/s) | Publish p99 | E2E p99 | Max / Final Backlog | Key Engineering Change |
| --- | ---: | ---: | ---: | ---: | --- |
| Apache Kafka 3.6.1 (`flush.messages=1`) | 10,007 | 9.205 ms | 10.000 ms | 46 / 0 | Reference baseline |
| `pg_broker` ext `0.1.1` (initial) | 10,007 | 52.095 ms | 563.003 ms | 6,381 / 1,079 | Per-partition queries, unindexed offset filter |
| `pg_broker` ext `0.1.1` (batched fetch) | 10,007 | 43.232 ms | 216.000 ms | 1,437 / 640 | Batched multi-partition fetches |
| `pg_broker` ext `0.1.2` (indexed + `NOTIFY`) | 10,007 | 42.448 ms | 60.000 ms | 268 / 230 | Single `REPEATABLE READ` fetch tx, indexed seek, commit-time `NOTIFY` |
| `pg_broker` ext `0.1.3` (SQL bulk fetch) | 10,006 | 33.563 ms | 44.000 ms | 215 / 116 | Permissioned SQL bulk read path |
| `pg_broker` ext `0.1.3` (parallel produce) | 10,006 | 27.765 ms | 39.000 ms | 198 / 85 | Up to 4 concurrent partition commits per Produce |
| `pg_broker` ext `0.1.4` (binary fetch) | 10,006 | 24.505 ms | 30.000 ms | 189 / 117 | `bytea` rows instead of hex/JSON encoding |
| `pg_broker` ext `0.1.5` (binary read/write) | 10,008 | 10.595 ms | 16.000 ms | 108 / 51 | `bytea` write entry point + typed SPI params |
| `pg_broker` ext `0.1.5` (prepared stmts) | 10,007 | 10.126 ms | 15.000 ms | 103 / 53 | Per-connection `deadpool-postgres` statement cache |

- Sources: [2026-11-02/README.md](https://github.com/justusepostgres/pg_broker/blob/main/benchmarks/omb/results/2026-11-02/README.md) (`sources/pg-broker/benchmarks__omb__results__2026-11-02__README.md` L16-L56, L234-L363).

#### Higher-Load Matched Trials (20k -> 100k msg/s)

| Load & Setup | Kafka 3.6.1 E2E p99 (p99.9) | `pg_broker` E2E p99 (p99.9) | Achieved Rate & Critical Finding |
| --- | ---: | ---: | --- |
| **20k**, serial produce (`0.1.3`) | *(unpaired)* | 3,555 ms | **Overloaded** at 13,995 msg/s; 60s producer-delay cap hit |
| **20k**, 4-way parallel produce (`0.1.3` JSON fetch) | *(unpaired)* | 5,046 ms | Sustained 20,014 msg/s, but JSON/hex fetch caused 50,238 peak backlog |
| **20k**, binary fetch (`0.1.4`) | *(unpaired)* | 88.0 ms | Eliminating hex/JSON fetch cut E2E p99 **57x** (5,046 -> 88 ms) |
| **20k**, binary write (`0.1.5`) | *(unpaired)* | 20.0 ms | Eliminating JSON/SPI write cut E2E p99 **4.4x** (88 -> 20 ms) |
| **32k**, PGLZ vs LZ4 (`0.1.5`, same image) | *(PGLZ: 44.0 ms)* | **LZ4: 20.0 ms** | LZ4 cut E2E p99 by **54.5%** & shrank relation (251.6 vs 304.5 MB) |
| **32k**, 3x matched (`0.1.7` + LZ4, 160 GiB, Kafka per-append flush) | 14, 13, 13 ms (82, 29, 28 ms) | **13, 12, 12 ms** (61, 60, 61 ms) | Beat Kafka on p99 across all 3 trials, but broker p99.9 was ~2x Kafka |
| **32k**, 3x matched (`0.1.7`, `wal_init_zero=off`) | 19, 13, 13 ms (107, 31, 41 ms) | **14, 13, 13 ms** (40, 30, 28 ms) | Cut broker p99.9 in half (60 -> 28–40 ms) |
| **32k**, external client, Kafka **default background flush** | 1,192 ms (2,098 ms) | **14 ms** (38 ms) | Kafka hit 1,085 throttled disk ops on 160 GiB vol; broker had 0 throttles |
| **50k**, 15-min matched (`0.1.7`, 160 GiB, loopback) | 41 ms (208 ms) | **40 ms** (304 ms) | Sustained 50,020 msg/s; 24 windows had >100 ms publish spikes |
| **75k**, 320 GiB, external client (before commit batching) | 615 ms (1,073 ms) | 712 ms (843 ms) | **32,987 client offset-commit failures** despite 0 publish errors |
| **75k**, 320 GiB, external client (**offset-commit batching**) | 725 ms (1,104 ms) | 677 ms (966 ms) | **0 offset-commit failures**; broker sched-delay p99 still 3.018 s |
| **75k**, 640 GiB, external client (before Produce batching) | 208 ms (490 ms) | 659 ms (809 ms) | 0 disk throttles on broker; sched-delay p99 1.382 s (commit overhead) |
| **75k**, 640 GiB, external client (**multi-partition Produce batching**) | 188 ms / 206 ms / 220 ms | **148 ms / 96 ms / 127 ms** | Single PG tx per Produce request cut E2E p99 **4.5x** & sched-delay p99 to 421–537 µs |
| **85k**, 1024 GiB, SQL `0.1.18` (3x matched, Java 17.0.21) | 235, 231, 234 ms | 224, 198, **500 ms** | Trial 3 had 1.38–1.62 s startup/warmup sched-delay -> repeatability failed |
| **90k**, 1024 GiB, SQL `0.1.18` | 286 ms | **597 ms** (2.09x) | Latency target missed; broker sched-delay p99 = **14.83 s** |
| **100k**, 1024 GiB, SQL `0.1.18` | 363 ms (100,062 msg/s) | **606 ms** (91,379 msg/s) | **Overloaded**; hit OMB's 60 s producer-delay histogram cap |

- Sources: [2026-11-02/README.md](https://github.com/justusepostgres/pg_broker/blob/main/benchmarks/omb/results/2026-11-02/README.md) (`sources/pg-broker/benchmarks__omb__results__2026-11-02__README.md` L133-L202, L250-L314, L459-L485), [2026-11-03/README.md](https://github.com/justusepostgres/pg_broker/blob/main/benchmarks/omb/results/2026-11-03/README.md) (`sources/pg-broker/benchmarks__omb__results__2026-11-03__README.md` L13-L46, L330-L355, L651-L716), [benchmarks/omb/README.md](https://github.com/justusepostgres/pg_broker/blob/main/benchmarks/omb/README.md) (`sources/pg-broker/benchmarks__omb__README.md` L637-L670, L681-L728, L830-L948, L980-L997, L1115-L1170, L1284-L1366, L1424-L1449, L1509-L1538), [README.md](https://github.com/justusepostgres/pg_broker/blob/main/README.md) (`sources/pg-broker/README.md` L111-L114).

### 1.2 PostgreSQL Profiling & SQL Bottlenecks: What Actually Made PG Fast (and What Didn't)

1. **JSON/Hex Serialization Across the App-DB Boundary Was a Massive Bottleneck (`profile-write.sql`):** Copying 100 batches via `broker_call(jsonb)` hex-encoded payloads took 338.398 ms total (204.859 ms self time in pgrx `broker_call`, 132.546 ms in nested `broker.dispatch`); 10 bulk tail fetches spent 414.705 ms of 527.429 ms assembling JSON/hex responses. Switching reads (`0.1.4`) and writes (`0.1.5`) to raw `bytea` cut 20k E2E p99 from **5,046 ms -> 88 ms -> 20 ms**.
   - Sources: [profile-write.sql](https://github.com/justusepostgres/pg_broker/blob/main/benchmarks/omb/profile-write.sql) (`sources/pg-broker/benchmarks__omb__profile-write.sql` L12-L28), [2026-11-02/README.md](https://github.com/justusepostgres/pg_broker/blob/main/benchmarks/omb/results/2026-11-02/README.md) (`sources/pg-broker/benchmarks__omb__results__2026-11-02__README.md` L213-L221, L250-L310).

2. **TOAST Compression: LZ4 Crushes Both PGLZ and Uncompressed `EXTERNAL` (`profile-toast.sql`):**
   - Microbenchmark on 100 real OMB batches (17,606,837 logical bytes; forced fresh datum via `data || ''::bytea` so PG cannot reuse already-TOASTed pointers): **PGLZ** took `121.788 ms` insert / `2.174 ms` reconstruct / `483,328 bytes` relation size (~54:1 compression); **EXTERNAL (uncompressed)** took `42.207 ms` insert / `10.415 ms` reconstruct / `18,374,656 bytes` relation size (**38x larger** on disk/WAL!).
   - Controlled same-image 32k OMB pair (`compression32k-1`): switching the `bytea` column from `pglz` to **`lz4`** cut publish p99 from `17.557 ms -> 12.238 ms`, cut E2E p99 from **`44.0 ms -> 20.0 ms`** (54.5% faster), AND produced a smaller batch relation (`251.6 MB` vs `304.5 MB`), avoiding the ~18-38x I/O/WAL explosion of `EXTERNAL`.
   - Sources: [profile-toast.sql](https://github.com/justusepostgres/pg_broker/blob/main/benchmarks/omb/profile-toast.sql) (`sources/pg-broker/benchmarks__omb__profile-toast.sql` L9-L44), [2026-11-02/README.md](https://github.com/justusepostgres/pg_broker/blob/main/benchmarks/omb/results/2026-11-02/README.md) (`sources/pg-broker/benchmarks__omb__results__2026-11-02__README.md` L209-L212, L419-L426, L459-L484).

3. **Indexed Batch Seek + Caught-Up Tail Early Exit (`0.1.2` & `0.1.6--0.1.7.sql`):**
   - Filtering only on `base_offset + record_count > off` scanned 99,999 earlier batches on a 100k-batch partition; seeking first via `base_offset >= coalesce((SELECT base_offset ... WHERE base_offset <= off ORDER BY base_offset DESC LIMIT 1), off)` reduced a tail read to 8 buffer hits (`0.1.2`).
   - Adding a single-line caught-up guard in `public.broker_fetch_binary` (`IF off=part.next_offset THEN CONTINUE; END IF;`) skipped both tail index probes when a consumer is at the exclusive high watermark. Native diagnostic across 16 partitions (16,000-batch fixture): median latency dropped `0.440 -> 0.190 ms` and buffer hits dropped **`112 -> 16`** (all caught up) and `112 -> 64` (half caught up).
   - Sources: [benchmarks/omb/README.md](https://github.com/justusepostgres/pg_broker/blob/main/benchmarks/omb/README.md) (`sources/pg-broker/benchmarks__omb__README.md` L146-L151), [pg_broker--0.1.6--0.1.7.sql](https://github.com/justusepostgres/pg_broker/blob/main/benchmarks/omb/results/2026-11-03/background32k-1/pg_broker--0.1.6--0.1.7.sql) (`sources/pg-broker/benchmarks__omb__results__2026-11-03__background32k-1__pg_broker--0.1.6--0.1.7.sql` L30-L43), [2026-11-03/README.md](https://github.com/justusepostgres/pg_broker/blob/main/benchmarks/omb/results/2026-11-03/README.md) (`sources/pg-broker/benchmarks__omb__results__2026-11-03__README.md` L496-L517).

4. **Retention Sweep No-Op Early Exit (`profile-retention.sql` & `0.1.5--0.1.6.sql`):**
   - Previously, every 30-second retention sweep scanned and aggregated 4,096 batches per partition even when row 1 was still live (hitting `2,063` buffers in `6.465 ms` per partition).
   - Because retention is strictly prefix-only, checking only the oldest batch (`ORDER BY base_offset LIMIT 1`) before scanning 4,096 rows cut the microbenchmark to **`4` buffer hits / `0.032 ms`** (200x less work), and cut warm dispatcher calls from `9.531 ms / 2,636 hits` to `2.968 ms / 527 hits`. It also safely handles wall-clock rollbacks without creating log holes.
   - Sources: [profile-retention.sql](https://github.com/justusepostgres/pg_broker/blob/main/benchmarks/omb/profile-retention.sql) (`sources/pg-broker/benchmarks__omb__profile-retention.sql` L7-L21), [pg_broker--0.1.5--0.1.6.sql](https://github.com/justusepostgres/pg_broker/blob/main/benchmarks/omb/results/2026-11-03/background32k-1/pg_broker--0.1.5--0.1.6.sql) (`sources/pg-broker/benchmarks__omb__results__2026-11-03__background32k-1__pg_broker--0.1.5--0.1.6.sql` L85-L101), [2026-11-03/README.md](https://github.com/justusepostgres/pg_broker/blob/main/benchmarks/omb/results/2026-11-03/README.md) (`sources/pg-broker/benchmarks__omb__results__2026-11-03__README.md` L433-L486).

5. **Batching Commits Across Partitions & Offsets Was the Single Biggest 75k Win:**
   - Unbatched offset commits at 75k triggered **32,987 client commit failures**; batching offset commits eliminated all of them.
   - Committing all partitions in a Produce request inside **one PostgreSQL transaction** (locking partition rows in sorted `(topic, partition)` order to prevent deadlocks) slashed 75k E2E p99 from **`659 ms -> 148 ms`** (and 96 ms / 127 ms on repeats) and dropped producer scheduling delay from `1.382 s -> 537 µs` by amortizing `synchronous_commit` fsyncs!
   - Sources: [benchmarks/omb/README.md](https://github.com/justusepostgres/pg_broker/blob/main/benchmarks/omb/README.md) (`sources/pg-broker/benchmarks__omb__README.md` L681-L727, L843-L942).

6. **WAL Commit Stalls & Non-Wins (Negative Results Worth Remembering!):**
   - **All 46 slow SQL statements (>10 ms) at 32k were `COMMIT`**, clustering every `21.1 s` — matching the `22.7 s` rate of creating a new 16 MiB WAL segment (`wal_init_zero=on`). Turning `wal_init_zero=off` reduced p99.9 (`59 -> 33 ms`, `59 -> 41 ms`) and `>40 ms` commits (`24 -> 0`, `21 -> 5`), but increased cumulative WAL sync time (`100.8 s -> 138.8 s`), increased `>10 ms` commits, and still saw a 212 ms burst in trial 2.
   - **`wal_sync_method=open_datasync` regressed real throughput/tail:** Even though `pg_test_fsync` showed 1x8 KiB faster (`500 vs 680 µs`), 2x8 KiB reversed (`1,022 vs 680 µs`), and at 85k `open_datasync` worsened E2E p99 from `202 ms -> 292 ms` (1.45x worse; peak backlog `8,108 vs 1,937`).
   - **SPI append-plan caching (`SPI_keepplan`) did NOT pay off:** Only 1.4–4.0% faster in a synthetic 2,000-append/tx microbenchmark; across 3 controlled 85k trials, default vs cached E2E p99 was `615/203`, `247/200`, and `230/558 ms`, with no DB CPU savings (`0.908 vs 0.828` cores). Rejected as default.
   - **HOT updates on partition metadata:** At 32k, ~72k updates to `broker.partitions` were **100% HOT** with 6 autovacuums — proving small mutable cursor/counter tables stay fast when indexed columns are untouched.
   - Sources: [2026-11-03/README.md](https://github.com/justusepostgres/pg_broker/blob/main/benchmarks/omb/results/2026-11-03/README.md) (`sources/pg-broker/benchmarks__omb__results__2026-11-03__README.md` L192-L295, L424-L431), [benchmarks/omb/README.md](https://github.com/justusepostgres/pg_broker/blob/main/benchmarks/omb/README.md) (`sources/pg-broker/benchmarks__omb__README.md` L1227-L1264, L1566-L1624, L1698-L1858).

---

## 2. `Tansu` / `Nisshi` (`tansu-io/tansu` / `nisshi-io/solace-nisshi`, branch `main`)

**Architecture:** Stateless Rust Kafka-protocol broker (originally Tansu, now Solace Nisshi) with pluggable storage backends: PostgreSQL, SQLite/libSQL, S3, and memory. Supports Kafka 3.9.1 wire protocol, classic consumer groups (including static membership KIP-345), idempotent producers, schema validation, Iceberg/Delta Lake/Parquet export, and transactional outbox on PostgreSQL (`example-pg-tx-outbox`).
- Sources: [README.md](https://github.com/tansu-io/tansu/blob/main/README.md) (`sources/tansu/README.md` L3-L41, L82, L120-L124), [docs/consumer-groups.md](https://github.com/tansu-io/tansu/blob/main/docs/consumer-groups.md) (`sources/tansu/docs__consumer-groups.md` L20-L52, L152-L194).

### 2.1 Dual PostgreSQL + SQLite Schema & Query Portability

Tansu/Nisshi maintains **one core relational schema** and **one shared SQL query folder (`sql/`)** across PostgreSQL and SQLite/libSQL:

- **Shared normalized schema (`nisshi-storage-sql/src/ddl/`):**
  - `topic` (`020-topic.sql` L15-L26): `(id, cluster, name, uuid, partitions, replication_factor, is_internal, ...)` with `unique(cluster, name)`.
  - `topition` (`030-topition.sql` L15-L22): surrogate `id` for `(topic, partition)` with `unique(topic, partition)` so hot tables (`record`, `watermark`, `consumer_offset`) join/index on a narrow integer FK rather than `(text, int)`!
  - `record` (`040-record.sql` L15-L27): stores **one row per Kafka record** (`topition`, `offset_id`, `attributes`, `producer_id`, `producer_epoch`, `timestamp`, `v blob`, `k blob`, `primary key (topition, offset_id)`). Storing individual records rather than opaque compressed batches enables SQL key-based log compaction, virtual keyed topics (`topic/key`), and lakehouse ingestion, at the cost of per-record insert/row overhead.
  - `watermark` (`040-watermark.sql` L15-L22): `(id, topition, low, high, ...)` decouples mutable log bounds from the append-only `record` table.
  - `consumer_offset` (`040-consumer-offset.sql` L15-L26): `(consumer_group, topition)` unique pair storing `committed_offset` (= next record to read), `leader_epoch`, `timestamp`, `metadata`.
  - Sources: [020-topic.sql](https://github.com/tansu-io/tansu/blob/main/nisshi-storage-sql/src/ddl/020-topic.sql), [030-topition.sql](https://github.com/tansu-io/tansu/blob/main/nisshi-storage-sql/src/ddl/030-topition.sql), [040-record.sql](https://github.com/tansu-io/tansu/blob/main/nisshi-storage-sql/src/ddl/040-record.sql), [040-watermark.sql](https://github.com/tansu-io/tansu/blob/main/nisshi-storage-sql/src/ddl/040-watermark.sql), [040-consumer-offset.sql](https://github.com/tansu-io/tansu/blob/main/nisshi-storage-sql/src/ddl/040-consumer-offset.sql) (`sources/tansu/nisshi-storage-sql__src__ddl__*.sql`).

- **How one SQL query set runs on both PostgreSQL and SQLite (`lite.rs`):**
  - All shared SQL queries are written with PostgreSQL `$1`, `$2`, ... placeholders; SQLite rewrites them once at startup into `?1`, `?2`, ... via regex (`fix_parameters`, L1997-L2011).
  - Queries requiring PostgreSQL-only syntax (specifically `SELECT ... FOR UPDATE` on `watermark_select_for_write`, `txn_detail_select_status_for_update`, and `txn_detail_select_timed_out`) are explicitly overridden by SQLite-specific queries (`lite/watermark_select_for_write.sql`, `lite/policy_delete.sql`, `lite/policy_compact_*.sql`), and an automated contract test (`every_row_query_returns_the_columns_of_its_row`, L7823-L7862) prepares every SQLite-reachable query against a real SQLite DB and verifies its column names/types!
  - Schema bootstrapping (`ensure_schema`, L1913-L1985) sets `busy_timeout`, opens a `BEGIN IMMEDIATE` transaction (acquiring the write lock *before* reading `nisshi_schema_version`), checks version compatibility (`SCHEMA_VERSION` / `OLDEST_COMPATIBLE_SCHEMA_VERSION`), and applies the ordered `DDL` table map (`010-cluster.sql` .. `060-txn-produce-offset.sql`).
  - Sources: [lite.rs](https://github.com/tansu-io/tansu/blob/main/nisshi-storage-sql/src/lite.rs) (`sources/tansu/nisshi-storage-sql__src__lite.rs` L1832-L2011, L7820-L7862).

### 2.2 SQLite Pragmas, Write Serialization, Compaction & Freelist Handling (`lite.rs`)

1. **Connection Pragmas & Pool Safety (`PoolConnection::init`, `ConnectionManager::recycle`):**
   - Every new SQLite connection runs `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = normal`, `PRAGMA foreign_keys = ON`, sets `busy_timeout` (default `5s`), and logs `PRAGMA wal_autocheckpoint` and `PRAGMA journal_size_limit` (`lite.rs` L311-L371, L756, L2734).
   - Every write transaction uses `TransactionBehavior::Immediate` (`BEGIN IMMEDIATE`, L460-L462) to avoid SQLite's deferred-upgrade `SQLITE_BUSY` deadlock (where two readers try to upgrade to writers and `busy_timeout` is NOT even invoked!).
   - **Critical pool-recycle safeguard (L763-L783):** `recycle()` checks `obj.connection.is_autocommit()`. If a connection is returned to the pool still inside an open transaction (e.g., failed rollback on drop), it rejects and closes the connection immediately so it cannot hold SQLite's single write lock forever!

2. **Explicit Single-Writer Concurrency (`lite.rs` L2688-L2905, L3128-L3139):**
   - `produce_concurrency()` returns `1` and `delete_records_concurrency()` returns `DeleteRecordsConcurrency::serial()`. As the source comment explains: *"SQLite has one writer. A call that finds the write lock held waits in the connection's busy handler, after the service's deadline check, so a second call at once gains nothing."*
   - Offers three selectable concurrency frontends via storage URL `?mode=`: `semaphore` (default, `SemaphoreProxy`), `mpsc` (single-task bounded channel), or `direct`.

3. **Prepared Statement Caching Hazards in libSQL (`lite.rs` L278-L300, L392-L438, L629-L645):**
   - Caches execute-only prepared statements per connection (`CachedStatement` resets on `Drop` so an unfinished reader never holds an open read snapshot).
   - Because `sqlite3_reset` preserves previously bound parameters (including copied blobs/text), `execute()` explicitly verifies `supplied == statement.parameter_count()` before running so an unbound placeholder cannot silently reuse stale data, and excludes credential statements (`UNCACHED_PREFIXES = &["scram_credential_"]`).

4. **Chunked Multi-Query Log Compaction (`CompactionMode::Multi` default vs `Single`, `policy_compact_compaction.sql`):**
   - Instead of one massive write-locking compaction query (`CompactionMode::Single`), the default `CompactionMode::Multi` breaks compaction into tiny lock-friendly steps: list compactable topitions -> list distinct keys `k` -> fetch `max(offset_id)` per `(topition, k)` -> fetch older offsets via `policy_compact_compaction.sql` (`SELECT r.offset_id FROM record r WHERE r.topition = $1 AND r.k = $2 AND r.offset_id < $3`) -> delete each obsolete `(topition, offset_id)` individually (`lite.rs` L1494-L1643, L2670-L2674).
   - Sources: [policy_compact_compaction.sql](https://github.com/tansu-io/tansu/blob/main/nisshi-storage-sql/src/lite/policy_compact_compaction.sql) (`sources/tansu/nisshi-storage-sql__src__lite__policy_compact_compaction.sql` L16-L21), [lite.rs](https://github.com/tansu-io/tansu/blob/main/nisshi-storage-sql/src/lite.rs) (`sources/tansu/nisshi-storage-sql__src__lite.rs` L1494-L1643).

5. **Non-Blocking Maintenance, `VACUUM INTO`, and Freelist Observation (`freelist_count.sql`):**
   - `maintain()` (`lite.rs` L5411-L5448) guards against overlapping sweeps with a non-blocking `Semaphore::new(1)` (`try_acquire()`).
   - It never runs a blocking in-place `VACUUM` on live traffic. Instead, when `?vacuum_into=<path>` is configured, `vacuum_into()` (`lite.rs` L1646-L1669) writes a compacted snapshot to `<path>.temporary` via `VACUUM INTO` and atomically swaps it via `tokio::fs::rename`.
   - After `policy_delete` (by age + by bytes, L1672-L1697) and `policy_compact`, it queries `SELECT freelist_count, page_size FROM pragma_freelist_count(), pragma_page_size()` (`freelist_count.sql` L16-L20) to track reclaimable dead pages in SQLite!
   - Sources: [freelist_count.sql](https://github.com/tansu-io/tansu/blob/main/nisshi-storage-sql/src/lite/freelist_count.sql) (`sources/tansu/nisshi-storage-sql__src__lite__freelist_count.sql` L16-L20), [lite.rs](https://github.com/tansu-io/tansu/blob/main/nisshi-storage-sql/src/lite.rs) (`sources/tansu/nisshi-storage-sql__src__lite.rs` L1646-L1697, L5411-L5448).

6. **Window-Function Memory Trap in SQLite (`lite.rs` L6880-L6960):**
   - A dedicated regression test (`fetch_over_large_records_runs_within_a_small_heap`) enforces `PRAGMA temp_store = memory`, `PRAGMA cache_size = -256`, and `PRAGMA hard_heap_limit = 4000000` (4 MB) over 500 KiB records to prove that excluding `k`/`v` blobs from the byte-budget window function keeps fetch heap under 3 MB instead of spilling/exceeding 6 MB!

7. **Nisshi PostgreSQL OMB Benchmark Evidence (`benchmark/openmessaging/README.md`):**
   - On a laptop SSD running the 15-min 16-partition 1 KiB workload (45–55 GB written), PostgreSQL publish p99.9 sat near **2 seconds** because every commit waited behind periodic **200–300 ms `fsync` stalls** every few seconds.
   - Moving WAL to a RAM disk dropped p99.9 to **17–20 ms** (worst publish ~120 ms); setting `synchronous_commit=off` on the same SSD dropped p99.9 to **22–34 ms** (`19–21 ms` with `wal_buffers=128MB`), at the cost of ~600 ms crash-loss window.
   - Notably, **`wal_sync_method=fdatasync`, `commit_delay=500` (`commit_siblings=5`), and `wal_buffers=128MB` alone left the tail at 1.7–1.9 s, and `commit_delay` made it worse**.
   - Consumer `fetch.max.wait.ms` had a dramatic non-monotonic effect: `500 ms` caused a standing backlog of hundreds of thousands of records, `100 ms` kept up, and `10 ms` caused the consumer to fall far behind.
   - Sources: [benchmark/openmessaging/README.md](https://github.com/tansu-io/tansu/blob/main/benchmark/openmessaging/README.md) (`sources/tansu/benchmark__openmessaging__README.md` L34-L68).

---

## 3. `PGQ` (`pgq/pgq`, branch `master`)

**Architecture:** Skytools/Skype's battle-tested PostgreSQL transactional event queue. Solves PostgreSQL MVCC dead-tuple bloat and `VACUUM` amplification on high-churn queues by **never `DELETE`ing individual events** — instead rotating a fixed ring of append-only event tables and emptying old slots with `TRUNCATE`, decoupling per-consumer progress via lightweight transaction-snapshot **ticks**, and isolating failed events in a separate **`pgq.retry_queue`** table.

### 3.1 Core Schema (`structure/tables.sql`)

- **`pgq.queue`** (L75-L103): Queue metadata and rotation state — `queue_ntables` (default `3`), `queue_cur_table` (default `0`), `queue_rotation_period` (default `'2 hours'`), `queue_switch_step1` (`bigint`, txid when rotation happened), `queue_switch_step2` (`bigint`, txid after rotation committed), `queue_switch_time`, plus ticker batch knobs (`queue_ticker_max_count` = 500, `queue_ticker_max_lag` = 3 s, `queue_ticker_idle_period` = 1 min).
- **`pgq.tick`** (L117-L127): Per-queue MVCC snapshot markers `(tick_queue, tick_id, tick_time, tick_snapshot txid_snapshot, tick_event_seq)`.
- **`pgq.subscription`** (L150-L165): Multi-consumer cursors `(sub_queue, sub_consumer)` tracking `sub_last_tick` (committed position), `sub_next_tick` (end of active batch), and `sub_batch` (unique active batch ID from `pgq.batch_id_seq`).
- **`pgq.event_template`** (L185-L199): Parent schema inherited by `pgq.event_<queue_id>_0` .. `pgq.event_<queue_id>_2`, storing `(ev_id, ev_time, ev_txid default txid_current(), ev_owner, ev_retry, ev_type, ev_data, ev_extra1..4)`.
- **`pgq.retry_queue`** (L212-L224): Separate retry table (`like pgq.event_template`) adding `ev_retry_after timestamptz not null` (indexed via `rq_retry_idx`), `ev_queue int4 not null`, with `ev_owner` forced `NOT NULL` and PK `(ev_owner, ev_id)`.
- Sources: [structure/tables.sql](https://github.com/pgq/pgq/blob/master/structure/tables.sql) (`sources/pgq/structure__tables.sql` L5-L21, L75-L224).

### 3.2 Exact Mechanics of Zero-Dead-Tuple 3-Table Rotation (`maint_rotate_tables.sql` & `batch_event_tables.sql`)

Why 3 tables (`0`, `1`, `2`) and two rotation steps? Because concurrent producers in PostgreSQL may still have open transactions that already looked up the previous `queue_cur_table` before the switch committed:

1. **Producer Insert (`insert_event.sql` L50-L53):** Calls C function `pgq.insert_event_raw(...)` which appends directly into the active `event_<queue_id>_<queue_cur_table>` table with `ev_txid = txid_current()`. No row locks on consumers, no updates to event tables.
2. **Rotation Step 1 (`maint_rotate_tables_step1`, L23-L99):**
   - Locks `pgq.queue FOR UPDATE` only when `queue_switch_step2 IS NOT NULL` and `queue_switch_time + queue_rotation_period < current_timestamp`.
   - Computes the slowest consumer's position: `SELECT min(sub_last_tick) INTO lowest_tick_id FROM pgq.subscription WHERE sub_queue = cf.queue_id`, then looks up `txid_snapshot_xmin(tick_snapshot)` for that tick.
   - **Safety gate (L54-L56):** `IF lowest_xmin <= cf.queue_switch_step2 THEN RETURN 0; END IF;` — if the slowest consumer's snapshot could still see transactions from before the *previous* rotation finished committing, rotation is skipped so no unread table is ever truncated!
   - Computes next slot `nr = (queue_cur_table + 1) % queue_ntables` (the oldest of the 3 slots, two rotations behind!).
   - **Deadlock/backup-safe `TRUNCATE` (L70-L77):** Runs `LOCK TABLE <tbl> NOWAIT; TRUNCATE <tbl>;` inside an exception block catching `lock_not_available` so a concurrent `pg_dump` causes rotation to gracefully skip instead of blocking producers/readers!
   - Updates `pgq.queue`: `queue_cur_table = nr`, `queue_switch_time = current_timestamp`, `queue_switch_step1 = txid_current()`, `queue_switch_step2 = NULL`.
   - Cleans old ticks with `txid_snapshot_xmin(tick_snapshot) < cf.queue_switch_step2` (using the *previous* step2 txid), intentionally retaining at least one full `rotation_period` of ticks both to enable disaster-recovery replay and to keep `pgq.tick` large enough that PostgreSQL does not flip to seqscans (L87-L97).
3. **Rotation Step 2 (`maint_rotate_tables_step2`, L104-L118):**
   - Must execute in a **separate transaction** after Step 1 commits! Sets `queue_switch_step2 = txid_current()` wherever `queue_switch_step2 IS NULL`, establishing the exact txid watermark after which every new transaction is guaranteed to see the new `queue_cur_table`.
4. **Zero-Loss Table Routing During Reads (`batch_event_tables.sql`, L18-L62):**
   - Given an active batch bounded by `[last_tick, cur_tick]`, extracts `tx_min = txid_snapshot_xmin(last.tick_snapshot)` and `tx_max = txid_snapshot_xmax(cur.tick_snapshot)`.
   - If `tx_max < queue_switch_step1` -> scan **only `prev` table**.
   - Else if `queue_switch_step2 IS NOT NULL AND tx_min > queue_switch_step2` -> scan **only `cur` table**.
   - Otherwise (straddling the switch window!) -> scan **both `prev` and `cur` tables**!

- Sources: [pgq.insert_event.sql](https://github.com/pgq/pgq/blob/master/functions/pgq.insert_event.sql) (`sources/pgq/functions__pgq.insert_event.sql` L47-L53), [pgq.maint_rotate_tables.sql](https://github.com/pgq/pgq/blob/master/functions/pgq.maint_rotate_tables.sql) (`sources/pgq/functions__pgq.maint_rotate_tables.sql` L23-L118), [pgq.batch_event_tables.sql](https://github.com/pgq/pgq/blob/master/functions/pgq.batch_event_tables.sql) (`sources/pgq/functions__pgq.batch_event_tables.sql` L18-L62).

### 3.3 Multi-Consumer Cursors & Decoupled Retry Queue (`next_batch.sql`, `finish_batch.sql`, `structure/tables.sql`)

- **Idempotent batch claiming (`pgq.next_batch_custom`, L136-L216):** Joins `consumer`, `queue`, `subscription`, and `tick`. If `sub_batch IS NOT NULL` (consumer crashed mid-batch), it **returns the exact same active batch** without advancing. Otherwise it selects the next tick (optionally enforcing `i_min_count`, `i_min_interval`, or `i_min_lag`), allocates `batch_id = nextval('pgq.batch_id_seq')`, and updates only the single consumer row in `pgq.subscription`. Note the explicit warning (L20-L23): sequence deltas (`cur_tick_event_seq - prev_tick_event_seq`) are hints only and must never be used to assume a batch is empty/non-empty.
- **Batch completion (`pgq.finish_batch`, L22-L33):** Single-row `UPDATE pgq.subscription SET sub_last_tick = sub_next_tick, sub_next_tick = NULL, sub_batch = NULL WHERE sub_batch = x_batch_id`. Zero writes to event tables!
- **Separate `pgq.retry_queue` (`structure/tables.sql` L201-L224):** Because the main event ring is strictly append-only and truncated wholesale, a failing event for one consumer cannot stay in-place without stalling rotation for *every* consumer on the queue. Instead, PGQ copies the failed event into `pgq.retry_queue` stamped with `ev_owner` (the failing `sub_id`) and `ev_retry_after` (indexed). When `ev_retry_after` arrives, maintenance re-inserts the event into the active event table with `ev_owner` preserved so only that subscription processes the retry while all other consumers ignore it!
- Sources: [pgq.next_batch.sql](https://github.com/pgq/pgq/blob/master/functions/pgq.next_batch.sql) (`sources/pgq/functions__pgq.next_batch.sql` L20-L23, L136-L216), [pgq.finish_batch.sql](https://github.com/pgq/pgq/blob/master/functions/pgq.finish_batch.sql) (`sources/pgq/functions__pgq.finish_batch.sql` L21-L34), [structure/tables.sql](https://github.com/pgq/pgq/blob/master/structure/tables.sql) (`sources/pgq/structure__tables.sql` L190-L191, L201-L224).

---

## 4. `Kafgres` (`RayElg/kafgres`, `main`) & `Sequin` (`sequinstream/sequin`, `main`)

### 4.1 `Kafgres` — In-Process PostgreSQL Extension Kafka Broker + Logical CDC

- **Architecture:** A Rust/`pgrx` PostgreSQL extension loaded via `shared_preload_libraries = 'kafgres'` (PG 15–19) that listens directly on Kafka TCP port `9092` *inside* the Postgres server process (no separate gateway process). Ships two storage engines (including a disk segment engine with `.timeindex` files and segment replication).
- **Three produce paths & consistency tradeoff:**
  1. Direct Kafka wire protocol (`Produce` on port 9092).
  2. **Inline transactional SQL (`kafgres_produce()`):** Writes domain rows and Kafka records in the same `BEGIN ... COMMIT` — eliminating any outbox table, relay lag, or dual-write window, and preserving the exact transaction snapshot.
  3. **SQL-defined CDC (`kafgres_add_mapping`):** A background worker reads a logical replication slot (`wal_level = logical`) using a custom output plugin, runs SQL expressions (`value_expr`, `key_expr`, `filter_expr`, `old` via `REPLICA IDENTITY FULL`), and produces to topics. Explicitly documents an important semantic caveat: *enrichment subqueries run at render time and see current data, not the original transaction's snapshot — use `kafgres_produce()` when exact transactional state is required.*
- **Protocol & operational scope:** Conformance-tested across 5 clients (~180 scenarios), supports Kafka transactions, KIP-848 consumer groups, KIP-932 share groups, compaction, `kafgres_read()` SQL table function, SCRAM-SHA-256 against PG roles, mTLS, SQL-managed ACLs, and physical-standby promotion truncation.
- **Tradeoffs:** Requires installing a native extension in `shared_preload_libraries` (unavailable on standard managed PG like RDS/Aurora/Cloud SQL), and is licensed under **Elastic License 2.0** (source-available, not OSI Apache/MIT).
- Sources: [README.md](https://github.com/RayElg/kafgres/blob/main/README.md) (`sources/kafgres/README.md` L3-L20, L53-L64, L92-L178, L199-L214, L244-L248).

### 4.2 `Sequin` — Standalone Extension-Free Logical Replication CDC Platform

- **Architecture:** Standalone Elixir Docker container deployed alongside **any standard PostgreSQL 14+ database** ("not an extension"), streaming logical replication changes and table backfills to 16+ sinks (Kafka, SQS, SNS, Pub/Sub, Kinesis, RabbitMQ, NATS, Redis Streams/Strings, Elasticsearch, Typesense, Meilisearch, Webhooks, and Sequin Stream HTTP `GET` pull).
- **Documented benchmark performance:** Sustains **>50k ops/s (40 MB/s)** with **55 ms average** and **253 ms p99** latency — compared in their table against Debezium Server (23k ops/s, 210 ms avg, 440 ms p99) and Debezium MSK (6k ops/s, 258 ms avg, 499 ms p99).
- **Features & tradeoffs:** Provides strict ordering, partial/full backfills, Elixir transforms, dynamic routing, automatic exponential-backoff retries, and exactly-once delivery semantics via idempotency keys. Tradeoffs vs library-embedded outbox: requires operating an external CDC service, `wal_level = logical` replication slot lifecycle management, and does not provide inline SQL transactional guarantees beyond WAL visibility (which is eventual after commit).
- Sources: [README.md](https://github.com/sequinstream/sequin/blob/main/README.md) (`sources/sequin/README.md` L19-L45, L56-L99).

---

## 5. Direct Synthesis & Engineering Lessons for Emmett

| Design Dimension | Hard Evidence from Audited Engines | Concrete Recommendation for Emmett (PG + SQLite) |
| --- | --- | --- |
| **1. Payload Serialization & TOAST/WAL (`pg_broker`)** | Hex/JSON across the boundary cost **57x** on reads (5,046 -> 88 ms) and **4.4x** on writes (88 -> 20 ms). On PG, `EXTERNAL` uncompressed TOAST bloated storage **38x**, while **`lz4` TOAST** cut E2E p99 **54.5%** (`44 -> 20 ms`) vs `pglz` and reduced relation size. | Send/receive binary/typed parameters (no hex-in-JSON wrapping). On PostgreSQL 14+, set **`COMPRESSION lz4`** (when available) on large outbox/message payload columns instead of `pglz` or `EXTERNAL`. |
| **2. Commit Batching & WAL `fsync` Dominance (`pg_broker`, `Tansu`)** | In both `pg_broker` (all 46 slow stmts >10 ms were `COMMIT`) and `Tansu` (2 s SSD p99.9 -> 17 ms on RAM disk), **WAL `fsync` per transaction is the dominant latency wall**. Batching multi-partition appends into 1 PG tx cut 75k E2E p99 **4.5x** (`659 -> 148 ms`) and batching offset commits eliminated **32,987** commit failures. Conversely, `commit_delay` and `open_datasync` *regressed* tail latency. | Batch outbox publishes, consumer acknowledgments, and checkpoint updates into **single transactions** (locking rows/partitions in deterministic sorted order to prevent deadlocks). Never rely on `commit_delay` or `open_datasync` to rescue unbatched commits; keep durable defaults (`fdatasync`, `synchronous_commit=on`). |
| **3. Append-Only Retention Without MVCC Bloat (`PGQ`, `pg_broker`)** | `PGQ` achieves zero dead tuples by rotating 3 tables + `LOCK TABLE ... NOWAIT; TRUNCATE` using a two-tx `txid_current()` barrier (`step1`/`step2`) and slowest-consumer `xmin` check. `pg_broker` avoids scanning live partitions by checking `ORDER BY offset LIMIT 1` first (**200x fewer buffer hits**: 2,063 -> 4). | For high-throughput PG outbox/streams, prefer **partitioned/rotating append-only tables (`DROP PARTITION` or `TRUNCATE NOWAIT`)** over per-row `DELETE`. Where prefix `DELETE` is used (e.g., SQLite or unpartitioned PG), always guard sweeps with an O(1) oldest-row check before scanning a batch, and cap batch size per transaction. |
| **4. Decouple Retries / DLQ from Append-Only Logs (`PGQ`)** | `PGQ` isolates failed messages into `pgq.retry_queue` indexed by `(ev_retry_after)` and tagged with `ev_owner`, preventing one poison message or slow retry from blocking table rotation/truncation for all other consumers. | **Do not mutate or pin rows inside an append-only event/outbox log for per-consumer retries.** Move failed/delayed messages for a specific subscription into a dedicated **side retry / scheduled-retry / DLQ table** indexed by `(deliver_after)` (and `consumer_id`), keeping the main log strictly append-only and cursor-advancing. |
| **5. Multi-Consumer Cursors & Offset Rewinding (`PGQ`, `pg_broker`, `Tansu`)** | All three keep consumer cursors in a tiny mutable table (`pgq.subscription`, `broker.offsets`, `consumer_offset`) separate from immutable message logs. `pg_broker` confirmed ~72k updates to partition metadata were **100% HOT**, and its caught-up guard (`IF offset = next_offset`) cut idle-poll buffer hits **7x** (`112 -> 16`). `PGQ` retains at least one `rotation_period` of ticks so consumers can rewind for disaster recovery. | Store per-subscription checkpoints in a narrow table with non-indexed mutable columns (maximizing PG HOT updates) and use **exclusive next-offset semantics** (`committed_offset = next to read`). Short-circuit caught-up consumers before touching the message table index. Combine `LISTEN/NOTIFY` hints with a bounded poll fallback (avoiding overly aggressive polling like Tansu's `10 ms` trap or lazy `500 ms` backlog). |
| **6. Dual PG + SQLite Portability & SQLite-Specific Guards (`Tansu`)** | One narrow surrogate-key schema (`topic` -> `topition` -> `record(topition, offset_id)`) serves both PG and SQLite by translating `$1` -> `?1` and isolating only `FOR UPDATE` / retention / compaction SQL behind backend overrides. On SQLite, `Tansu` enforces `WAL` + `synchronous=normal` + `busy_timeout`, `BEGIN IMMEDIATE`, `produce_concurrency=1`, pool `is_autocommit()` eviction, chunked multi-step compaction, `VACUUM INTO` + atomic rename, and `pragma_freelist_count()` telemetry. | For Emmett's dual PostgreSQL + SQLite outbox/queue backends: (1) use `PRAGMA journal_mode=WAL`, `synchronous=NORMAL`, `foreign_keys=ON`, `busy_timeout`; (2) **always use `BEGIN IMMEDIATE`** for SQLite write transactions and serialize writers (`concurrency = 1`) rather than letting writers thrash `busy_timeout`; (3) never run in-place `VACUUM` on live traffic — monitor `pragma_freelist_count()` and use bounded incremental deletes or `VACUUM INTO`; (4) keep large blobs out of SQLite window-function sorts; (5) verify PG-vs-SQLite SQL parity with an automated prepare/column contract test. |
| **7. Extension vs Library vs External CDC (`pg_broker`, `Kafgres`, `Sequin`)** | `Kafgres` achieves zero-lag inline publish + logical CDC inside PG, but requires `shared_preload_libraries` (blocked on RDS/Cloud SQL) and Elastic License 2.0. `Sequin` hits >50k ops/s extension-free via PG logical replication, but adds a standalone daemon and logical-slot ops. `pg_broker` shows pure SQL transactional outbox (`INSERT` into outbox in the domain tx + `LISTEN/NOTIFY` atomic relay) works without logical replication or dual-write gaps. | Emmett's sweet spot as a TypeScript/Node.js library is **zero-extension standard SQL** (works on every managed PG and embedded SQLite): transactional outbox/event-store append in the domain transaction + `LISTEN/NOTIFY` wakeup with bounded fallback polling + batched commits/checkpoints — leaving external logical-CDC relays like Sequin as optional downstream integrations rather than required core dependencies. |
