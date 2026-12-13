# Primary Source Code Audit: Production PostgreSQL & SQLite Queue Engines

This audit inspects the downloaded primary source code of four production queue engines in `specs/transactional-outbox-and-queues/research-source-code-audit/sources/`: **PGMQ** (`pgmq/pgmq`, branch `main`), **pg-boss** (`timgit/pg-boss`, branch `master`), **Graphile Worker** (`graphile/worker`, branch `main`), and **River** (`riverqueue/river`, branch `master`, covering both the PostgreSQL `riverpgxv5` and SQLite `riversqlite` drivers). Every structural, indexing, and SQL claim below is verified directly from the downloaded files with exact GitHub URLs, local paths, and line numbers. Where upstream files were unavailable at fetch time (recorded in `sources/_fetch_summary.json`, notably `graphile-worker`'s `src/sql/getJob.ts`, `src/sql/addJob.ts`, and `website/docs/perf.md`, plus `river`'s intermediate migrations `003`/`004`/`007`/`008`), this audit states the gap explicitly rather than extrapolating from memory.

---

## Executive Comparison Matrix

| Dimension | PGMQ (`pgmq/pgmq`) | pg-boss (`timgit/pg-boss`) | Graphile Worker (`graphile/worker`) | River (`riverqueue/river` — PG & SQLite) |
| :--- | :--- | :--- | :--- | :--- |
| **Table Topology** | **Per-queue table pair:** `pgmq.q_<name>` + `pgmq.a_<name>` + `pgmq.meta` + `pgmq.topic_bindings` + `UNLOGGED pgmq.notify_insert_throttle` | **Hybrid LIST-partitioned:** `pgboss.job` (`PARTITION BY LIST (name)`) → `job_common` (`DEFAULT`) + optional per-queue `j<sha224(name)>` (`partition: true`). No `archive` table (removed in v11+). | **Normalized 3-table flat schema:** `_private_jobs`, `_private_job_queues`, `_private_tasks` (no FKs, integer surrogate IDs, RLS enabled, read-only `jobs` view). | **Single flat table:** `river_job` + `river_queue` + `UNLOGGED` coordination tables (`river_leader`, `river_client`, `river_client_queue` on PG; regular tables on SQLite). |
| **Primary Key & `Don't Do This` / Column Tetris** | `msg_id BIGINT GENERATED ALWAYS AS IDENTITY` (non-part); `BY DEFAULT` with **no PK** when partitioned. `read_ct INT` sits between `BIGINT` & `TIMESTAMPTZ` (4B pad). `VARCHAR` in `meta`. Default `fillfactor=100`. | `PRIMARY KEY (name, id)` with random `UUID` (`gen_random_uuid()`). `singleton_on timestamp without time zone` (exception to `timestamptz`). 38 columns, mixed widths/varlenas, no Column Tetris packing, default `fillfactor=100`. | `id BIGINT GENERATED ALWAYS AS IDENTITY` (upgraded from `bigserial` in `000011.sql`). `smallint` for `priority`/`attempts`/`max_attempts`; `json` (not `jsonb`) for `payload`; stored `is_available` boolean. Partial alignment padding around `priority`/`revision`. Default `fillfactor=100`. | **PG:** Textbook **Column Tetris** comments packing `state` (4B) + `attempt` (2B) + `max_attempts` (2B) = 8B; all varlenas last. Uses `bigserial` + `nextval()` and `varchar(255)[]` (`Don't Do This` nits). **SQLite:** `id integer PRIMARY KEY AUTOINCREMENT`, SQLite `jsonb(...)`, `text` ISO timestamps. |
| **Hot-Path Indexes** | Non-part: PK `(msg_id)` + `(vt ASC)` (not partial, not composite). Partitioned: only `(partition_col)` (no `vt` index!). FIFO helper creates `GIN (headers)` despite queries using `headers->>'x-pgmq-group'`. | Up to **17 partial/unique secondary indexes** (`job_i1`–`job_i18`), led by `job_i11 (name, priority DESC, created_on, start_after) WHERE state < 'active' AND NOT blocked`, `job_i8`/`job_i10 INCLUDE (start_after)` for FIFO, `job_i18` for group hop. | **2 partial covering indexes:** `jobs_main_index (priority, run_at) INCLUDE (id, task_id, job_queue_id) WHERE is_available` and `jobs_no_queue_index (priority, run_at) INCLUDE (id, task_id) WHERE is_available AND job_queue_id IS NULL`, plus `UNIQUE (key)`. | Full B-tree `(state, queue, priority, scheduled_at, id)` (not partial), partial `(state, finalized_at) WHERE finalized_at IS NOT NULL`, `btree(kind)`, `GIN(args)`, `GIN(metadata)`, and bitmask-predicated partial unique `river_job_unique_idx (unique_key)`. |
| **Claim SQL** | `CTE SELECT ... WHERE vt <= clock_timestamp() ORDER BY msg_id LIMIT $1 FOR UPDATE SKIP LOCKED` → `UPDATE SET vt = ..., read_ct += 1`. | `CTE SELECT ... ORDER BY priority DESC, created_on LIMIT N FOR UPDATE OF j SKIP LOCKED` → `UPDATE SET state = 'active'`. (`noSkipLocked` fallback for CockroachDB.) | `000001.sql` locked `job_queues` via `FOR UPDATE OF job_queues SKIP LOCKED`; `000011.sql` moved claim to client SQL (`src/sql/getJob.ts` not fetched). | **PG:** `CTE SELECT ... WHERE state='available' AND queue=... ORDER BY priority, scheduled_at, id LIMIT N FOR UPDATE SKIP LOCKED` → `UPDATE SET state='running'`. **SQLite:** single `UPDATE river_job SET state='running' WHERE id IN (SELECT ... LIMIT N) RETURNING ...` (no `SKIP LOCKED`). |
| **Ack / Complete** | Hard `DELETE` (`pgmq.delete`) or CTE `DELETE ... RETURNING` + `INSERT INTO a_<name>` (`pgmq.archive`). | **`UPDATE`** (`state='completed'`, `completed_on=job_now()`) with hashed `attemptFence` (`(id::text \|\| ':' \|\| retry_count::text) = ANY(...)`). | **Hard `DELETE`** (`DELETE FROM _private_jobs USING unnest($1::bigint[])`) + CTE unlocking `_private_job_queues` for named queues. | **`UPDATE`** (`JobSetStateIfRunningMany` via `unnest` arrays on PG; single-row `JobSetStateIfRunning` on SQLite because SQLite lacks `UPDATE` in CTEs). |
| **Retry / Backoff / DLQ** | Implicit via `vt` expiry or manual `set_vt()`. **No retry limit, no backoff, no DLQ.** | `failJobsBody`: `DELETE ... RETURNING` → `INSERT` as `'retry'` (with jittered exp backoff) or `'failed'` + `INSERT` into `dead_letter` queue with `source_root_id` lineage. | Exp backoff `exp(least(attempts, 10))` (`000001.sql`). No DLQ table: exhausted jobs stay in `_private_jobs` with `attempts = max_attempts` (`is_available = false`). | Two-phase: workers set `'retryable'` + future `scheduled_at`; leader's `JobSchedule` promotes due rows to `'available'`. Exhausted jobs stay as `'discarded'` with `errors jsonb[]` until pruned. |
| **FIFO / Concurrency / Uniqueness** | 3 FIFO readers (`read_grouped`, `read_grouped_rr`, `read_grouped_head`) scanning full `q_<name>` with `GROUP BY COALESCE(headers->>'x-pgmq-group', ...)`; `read_grouped_rr` uses `pg_try_advisory_xact_lock`. No uniqueness. | 6 queue policies via partial unique indexes (`short`, `singleton`, `stately`, `exclusive`, `key_strict_fifo` via `job_i8`+`job_i10` `DISTINCT ON`, `standard`) + `groupConcurrency` window & `WITH RECURSIVE` hop (`job_i18`) + `singletonSeconds` throttling (`job_i4`). | Named queue = serial `concurrency=1` lock on `_private_job_queues` row; unqueued (`job_queue_id IS NULL`) = parallel. Unique `key` upsert (`replace` / `preserve_run_at` / `unsafe_dedupe`, concatenates JSON arrays). | Priority+FIFO per queue; no built-in per-group FIFO. Queue concurrency tracked in `river_client_queue`. Per-job state-subset uniqueness via **bitmask** (`unique_states bit(8)` PG / `integer` SQLite) in 1 partial unique index. |
| **Cleanup / Retention** | `DELETE` on ack, `TRUNCATE` on `purge_queue`, or `pg_partman` range partition drop on `q_`/`a_` (`retention_keep_table = false`). | No `archive` table. Keyset-walked `deleteJobsBatch` (10k PKs/tx via `edge` CTE) + auto `REINDEX INDEX CONCURRENTLY` bloat detection + `xmin_horizon` / `autovacuum` monitoring. | Completed jobs hard-deleted immediately; failed jobs kept until manual delete/reschedule. | `JobDeleteBefore` batched `DELETE ... WHERE id IN (SELECT id ... ORDER BY id LIMIT @max)` backed by partial index `(state, finalized_at) WHERE finalized_at IS NOT NULL`. |
| **RDS Proxy Safety** | **Mixed:** Core `read`/`send`/`delete` & `pg_try_advisory_xact_lock` are safe, **but** `*_with_poll` loops hold connections open with `pg_sleep`, `notify_insert_throttle` uses `LISTEN/NOTIFY`, and install uses `set_config('search_path', ..., false)`. | **High (when `supervise`/`notify` isolated):** Uses `pg_advisory_xact_lock` + `SET LOCAL` inside `BEGIN...COMMIT`. Avoids session locks. `LISTEN/NOTIFY` is opt-in per queue. | **Hazard if defaults kept:** `src/sql/completeJobs.ts` uses **named prepared statements** (`preparedStatements: true` default) and `jobs:insert` uses `LISTEN/NOTIFY`; both pin/break RDS Proxy transaction pooling unless disabled. | **High on core DML; watch `LISTEN/NOTIFY`:** Core queries use `FOR UPDATE SKIP LOCKED` & plain SQL (no session advisory locks); `river_notify` trigger uses `pg_notify` (requires separate listener or polling fallback). |

---

## 1. PGMQ (`pgmq/pgmq`, branch `main`)

**Audited source files:**
- `sources/pgmq/pgmq-extension__sql__pgmq.sql` → [`pgmq-extension/sql/pgmq.sql`](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql)
- `sources/pgmq/pgmq-extension__README.md` → [`pgmq-extension/README.md`](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/README.md)

### 1.1 Exact Table Structures & Column Types (vs. `Don't Do This` & `Column Tetris`)

PGMQ creates **two tables per queue** (`pgmq.q_<queue_name>` and `pgmq.a_<queue_name>`), plus three shared metadata/routing tables: `pgmq.meta` ([`pgmq.sql` L40-45](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L40-L45)), `UNLOGGED TABLE pgmq.notify_insert_throttle` ([`pgmq.sql` L60-67](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L60-L67)), and `pgmq.topic_bindings` with a `GENERATED ALWAYS AS (...) STORED` `compiled_regex` column ([`pgmq.sql` L73-94](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L73-L94)). Queue names are capped at 47 characters so `template_pgmq_q_<name>` stays within PostgreSQL's 63-byte `NAMEDATALEN` ([`pgmq.sql` L1201-1212](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L1201-L1212)).

```sql
-- Non-partitioned queue table (pgmq-extension/sql/pgmq.sql L1246-1254; unlogged variant at L1334-1342)
CREATE TABLE IF NOT EXISTS pgmq.q_<name> (
    msg_id       BIGINT PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
    read_ct      INT DEFAULT 0 NOT NULL,
    enqueued_at  TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
    last_read_at TIMESTAMP WITH TIME ZONE,
    vt           TIMESTAMP WITH TIME ZONE NOT NULL,
    message      JSONB,
    headers      JSONB
);
```

Archive tables `pgmq.a_<name>` ([`pgmq.sql` L1261-1270](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L1261-L1270)) add `archived_at TIMESTAMPTZ DEFAULT now() NOT NULL` and keep `msg_id BIGINT PRIMARY KEY` (without identity). Partitioned queue tables ([`pgmq.sql` L1483-1491](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L1483-L1491)) switch to `msg_id BIGINT GENERATED BY DEFAULT AS IDENTITY`, **drop the `PRIMARY KEY` completely**, and append `PARTITION BY RANGE (msg_id | enqueued_at)` (managed by `pg_partman`).

**Audit against PostgreSQL `Don't Do This` & `Column Tetris`:**
- **Good:** Uses `BIGINT GENERATED ALWAYS AS IDENTITY` instead of `bigserial` ([`pgmq.sql` L1247](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L1247)); uses `TIMESTAMP WITH TIME ZONE` everywhere; uses `JSONB` and `UNLOGGED` for ephemeral notification throttling.
- **Misses:** Placing 4-byte `read_ct INT` directly between 8-byte `msg_id BIGINT` and 8-byte `enqueued_at TIMESTAMPTZ` wastes **4 bytes of alignment padding per tuple** (Column Tetris). `pgmq.meta` and `pgmq.notify_insert_throttle` use bare `VARCHAR` instead of `TEXT` ([`pgmq.sql` L41, L61](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L41-L61)). No `fillfactor` is configured (defaults to 100%), and because `vt` is indexed, every `read()` update is non-HOT anyway.

### 1.2 Exact Indexes

- **Non-partitioned & unlogged queues** ([`pgmq.sql` L1278-1294, L1366-1382](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L1278-L1294)): Primary key on `(msg_id)` plus single-column B-tree `q_<name>_vt_idx ON (vt ASC)` — **neither partial nor composite `(vt, msg_id)`**, even though `read()` orders by `msg_id ASC`. Archive table gets `archived_at_idx_<name> ON (archived_at)`.
- **Partitioned queues** ([`pgmq.sql` L1518-1523, L1609-1614](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L1518-L1523)): Creates `q_<name>_part_idx ON (partition_col)` on `q_<name>` and `archived_at_idx_<name> ON (archived_at)` on `a_<name>`, and **omits both the primary key and the `vt` index** on partitioned `q_<name>`.
- **FIFO index pitfall** ([`pgmq.sql` L1652-1666](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L1652-L1666)): `pgmq.create_fifo_index()` executes `CREATE INDEX IF NOT EXISTS q_<name>_fifo_idx ON pgmq.q_<name> USING GIN (headers);`. However, all three FIFO read functions filter and group by the text expression `COALESCE(headers->>'x-pgmq-group', '_default_fifo_group')` ([`pgmq.sql` L178, L297, L433](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L178)) — PostgreSQL's `jsonb_ops` GIN index supports `@>`, `?`, `?|`, `?&` and **does not accelerate `->>` equality or `GROUP BY`**.
- **Topic routing covering index** ([`pgmq.sql` L98](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L98)): `CREATE INDEX idx_topic_bindings_covering ON pgmq.topic_bindings (pattern) INCLUDE (queue_name, compiled_regex)` plus partial index `idx_notify_throttle_active ON pgmq.notify_insert_throttle (queue_name, last_notified_at) WHERE throttle_interval_ms > 0` ([`pgmq.sql` L69-71](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L69-L71)).

### 1.3 Exact Hot-Path SQL

- **Enqueue (single & batch):** `send` ([`pgmq.sql` L737-739](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L737-L739)) inserts one row `RETURNING msg_id`. `_send_batch` ([`pgmq.sql` L825-827](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L825-L827)) batches in one statement via parallel `unnest`:
  ```sql
  INSERT INTO pgmq.q_<name> (vt, message, headers)
  SELECT $2, unnest($1), unnest(coalesce($3, ARRAY[]::jsonb[]))
  RETURNING msg_id;
  ```
- **Claim (`read`)** ([`pgmq.sql` L388-407](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L388-L407)): Uses `clock_timestamp()` (not `now()`) and optional JSONB containment filter `message @> $conditional`:
  ```sql
  WITH cte AS (
      SELECT msg_id FROM pgmq.q_<name>
      WHERE vt <= clock_timestamp() AND /* optional message @> filter */
      ORDER BY msg_id ASC LIMIT $1 FOR UPDATE SKIP LOCKED
  )
  UPDATE pgmq.q_<name> m
  SET last_read_at = clock_timestamp(), vt = clock_timestamp() + $vt_interval, read_ct = read_ct + 1
  FROM cte WHERE m.msg_id = cte.msg_id
  RETURNING m.msg_id, m.read_ct, m.enqueued_at, m.last_read_at, m.vt, m.message, m.headers;
  ```
- **Destructive pop (`pop`)** ([`pgmq.sql` L1027-1038](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L1027-L1038)): Same `FOR UPDATE SKIP LOCKED` CTE piped into `DELETE FROM pgmq.q_<name> WHERE msg_id IN (SELECT msg_id FROM cte) RETURNING ...`.
- **Ack / Complete:** `delete` hard-deletes single (`WHERE msg_id = $1`, [`pgmq.sql` L690-692](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L690-L692)) or batch (`WHERE msg_id = ANY($1)`, [`pgmq.sql` L714-716](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L714-L716)). `archive` atomically moves rows via `WITH archived AS (DELETE FROM pgmq.q_<name> WHERE msg_id = ANY($1) RETURNING ...) INSERT INTO pgmq.a_<name> SELECT ... FROM archived RETURNING msg_id` ([`pgmq.sql` L628-636, L660-668](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L628-L636)).
- **Retry / Backoff / Nack / DLQ:** None built in. Visibility timeout (`vt`) expiry is the only automatic retry mechanism; manual lease extension or nack uses `set_vt` (`UPDATE pgmq.q_<name> SET vt = $1 WHERE msg_id = $2 / ANY($2)`, [`pgmq.sql` L1056-1092](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L1056-L1092)), which has **no lease-token or `read_ct` fence**.
- **Cleanup / Partitioning:** `purge_queue` runs `SELECT count(*)` then `TRUNCATE TABLE` (acquiring `ACCESS EXCLUSIVE` lock, [`pgmq.sql` L997-1000](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L997-L1000)). Partitioned queues rely on `pg_partman` (`create_parent` with `retention_keep_table = false`, default interval `'10000'` msgs, retention `'100000'`, [`pgmq.sql` L1499-1538, L1626-1631](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L1499-L1538)).

### 1.4 Exact FIFO, Ordering & Concurrency Mechanisms

PGMQ implements **three distinct SQL FIFO readers** keyed by `COALESCE(headers->>'x-pgmq-group', '_default_fifo_group')`:
1. **`read_grouped` (SQS FIFO batch-fill)** ([`pgmq.sql` L418-513](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L418-L513)): Computes `MIN(msg_id)` per visible group, locks heads with `FOR UPDATE SKIP LOCKED`, filters with `NOT EXISTS (... m2.vt > clock_timestamp() AND m2.msg_id < gp.min_msg_id)` so no earlier message in the group is in flight, then `CROSS JOIN LATERAL (... ORDER BY msg_id LIMIT $1)` to pack consecutive messages from the oldest group first, and locks again with `FOR UPDATE SKIP LOCKED`.
2. **`read_grouped_rr` (layered round-robin across groups)** ([`pgmq.sql` L163-244](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L163-L244)): Computes absolute `MIN(msg_id)` per group regardless of `vt`, joins visible heads (`h.vt <= clock_timestamp()`), acquires a per-group transaction advisory lock `pg_try_advisory_xact_lock(pg_catalog.hashtextextended(g.fifo_key, 0))` ([`pgmq.sql` L193](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L193)) to stop concurrent readers from interleaving inside the same group, ranks by `(msg_rank_in_group, group_priority)`, locks with `FOR UPDATE OF m SKIP LOCKED`, and guards the `UPDATE` with `AND m.vt <= clock_timestamp()`.
3. **`read_grouped_head` (1 head message per group)** ([`pgmq.sql` L282-325](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L282-L325)): Computes absolute `MIN(msg_id)` per group, joins `q.vt <= clock_timestamp()`, orders by `q.msg_id LIMIT $1 FOR UPDATE SKIP LOCKED`, and updates `vt`.

All three execute an **unfiltered full-table `GROUP BY`** over `pgmq.q_<name>` on every call, making FIFO read latency scale linearly with total queue depth.

### 1.5 Explicitly Documented Performance Tricks & Pitfalls

- **Lock-free idempotent `CREATE INDEX` guard** ([`pgmq.sql` L1275-1285](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L1275-L1285)): Documents that `CREATE INDEX IF NOT EXISTS` acquires a `SHARE` lock *before* checking existence, stalling behind all open writers; checking `to_regclass(...) IS NULL` first takes zero table locks.
- **Default partition spill detection via `pg_class.reltuples`** ([`pgmq.sql` L918-930](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L918-L930)): `metrics()` estimates rows spilled into `_default` partitions using catalog stats rather than `COUNT(*)` so a `pg_partman` failure does not hang metrics scrapes.
- **Security-pinned `search_path` + column-level `pg_monitor` grants** ([`pgmq.sql` L47-57, L139-149, L1306-1317](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L139-L149)): Every function pins `SET search_path = pg_catalog, pg_temp`, and `pg_monitor` only receives `SELECT (vt, enqueued_at)` so monitoring cannot read payloads.
- **Pitfalls visible in source:** (1) `*_with_poll` functions ([`pgmq.sql` L248-278, L329-359, L517-610](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L551-L610)) spin in a PL/pgSQL `LOOP` calling `pg_sleep()` inside a single DB call — holding a connection/transaction open up to `max_poll_seconds` (5s default). (2) `notify_queue_listeners` ([`pgmq.sql` L1805-1872](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L1805-L1872)) is a `FOR EACH ROW` trigger updating a single hot row in `notify_insert_throttle` per queue. (3) `create_fifo_index` creates a GIN index that does not match the `->>` FIFO query predicates.

---

## 2. pg-boss (`timgit/pg-boss`, branch `master`)

**Audited source files:**
- `sources/pg-boss/src__plans.ts` → [`src/plans.ts`](https://github.com/timgit/pg-boss/blob/master/src/plans.ts)
- `sources/pg-boss/src__boss.ts` → [`src/boss.ts`](https://github.com/timgit/pg-boss/blob/master/src/boss.ts)
- `sources/pg-boss/src__manager.ts` → [`src/manager.ts`](https://github.com/timgit/pg-boss/blob/master/src/manager.ts)
- `sources/pg-boss/README.md` → [`README.md`](https://github.com/timgit/pg-boss/blob/master/README.md)

### 2.1 Exact Table Structures & Column Types (vs. `Don't Do This` & `Column Tetris`)

Modern `pg-boss` (v11+/v12+ on `master`) **completely eliminated the legacy `archive` table** (zero references to an archive table remain in `src/plans.ts`, `src/boss.ts`, or `src/manager.ts`). Completed, cancelled, and failed jobs remain in-place in `pgboss.job` until deleted by `deletion()` according to `deletion_seconds` (default 7 days) or `keep_until` (`start_after + retention_seconds`, default 14 days, [`src/plans.ts` L32-33, L117-126, L4659-4668](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L117-L126)).

`pgboss.job` is `PARTITION BY LIST (name)` by default ([`src/plans.ts` L960-1014](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L960-L1014)):
- Unpartitioned queues share `pgboss.job_common`, attached as `DEFAULT` partition ([`src/plans.ts` L1050-1078](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L1050-L1078)).
- Queues created with `partition: true` get a dedicated leaf table `'j' || encode(sha224(queue_name::bytea), 'hex')` (57 chars, fitting 63-byte `NAMEDATALEN` with suffix room), cloned via `LIKE job INCLUDING DEFAULTS`, constrained with `CHECK (name = <queue_name>)`, and attached via `ALTER TABLE job ATTACH PARTITION ... FOR VALUES IN (...)` ([`src/plans.ts` L1162-1251](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L1162-L1251)). Notably, partitioned queues only build the **policy-specific indexes** matching their queue policy ([`src/plans.ts` L1235-1247](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L1235-L1247)).
- `noTablePartitioning: true` makes `pgboss.job` a plain table (for CockroachDB / Citus profiles, [`src/plans.ts` L185-270](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L185-L270)).

```sql
-- Core columns of pgboss.job (src/plans.ts L974-1012, 38 columns total; PK (name, id) at L1373)
CREATE TABLE pgboss.job (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  priority integer NOT NULL DEFAULT(0),
  data jsonb,
  state pgboss.job_state NOT NULL DEFAULT 'created', -- ENUM: created < retry < active < completed < cancelled < failed
  retry_limit integer NOT NULL DEFAULT 2, retry_count integer NOT NULL DEFAULT 0,
  retry_delay integer NOT NULL DEFAULT 0, retry_backoff boolean NOT NULL DEFAULT false,
  retry_delay_max integer, expire_seconds int NOT NULL DEFAULT 900, deletion_seconds int NOT NULL DEFAULT 604800,
  singleton_key text, singleton_on timestamp without time zone,
  group_id text, group_tier text,
  start_after timestamptz NOT NULL DEFAULT now(), created_on timestamptz NOT NULL DEFAULT now(),
  started_on timestamptz, completed_on timestamptz, keep_until timestamptz NOT NULL DEFAULT now() + interval '1209600',
  output jsonb, dead_letter text, policy text, heartbeat_on timestamptz, heartbeat_seconds int,
  blocked boolean NOT NULL DEFAULT false, blocking boolean NOT NULL DEFAULT false, pending_dependencies int NOT NULL DEFAULT 0,
  source_name text, source_id uuid, source_created_on timestamptz, source_retry_count int,
  source_output jsonb, source_root_id uuid, trace_context jsonb, upsert_by_key bool
) PARTITION BY LIST (name);
```

Auxiliary tables: `version` (single-row interval claims + `monitor_backoff_on`, [`src/plans.ts` L380-391](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L380-L391)), `queue` (settings + cached gauges/histograms + `paused_on`, [`src/plans.ts` L417-463](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L417-L463)), `schedule`, `subscription`, `bam` (background async migrations for `CREATE INDEX CONCURRENTLY`), `warning`, `queue_stats` (time-partitioned), `job_dependency`, and `instance` (heartbeat + crash-restart streak registry).

**Audit against PostgreSQL `Don't Do This` & `Column Tetris`:**
- **ENUM ordering trick** ([`src/plans.ts` L276-289](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L276-L289)): `job_state` ENUM is deliberately ordered `created < retry < active < completed < cancelled < failed` so range predicates `state < 'active'` match `created` and `retry`, and `ORDER BY state DESC` puts `retry` ahead of `created`.
- **`Don't Do This` / Column Tetris misses:** (1) `singleton_on` is `timestamp without time zone` ([`src/plans.ts` L988](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L988)). (2) Random `uuid` v4 (`gen_random_uuid()`) in `PRIMARY KEY (name, id)` causes random B-tree page splits and forces pg-boss to exclude `id` from `job_i11` ([`src/plans.ts` L1413-1419](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L1413-L1419)). (3) 38 columns interleave `boolean`, `int`, `timestamptz`, `uuid`, and `text`/`jsonb` freely without Column Tetris alignment, and no `fillfactor` is set.

### 2.2 Exact Indexes (`job_i1` through `job_i18`)

`pg-boss` builds up to **17 partial/unique secondary indexes + PK** on `job_common` ([`src/plans.ts` L1054-1075, L1372-1519](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L1372-L1519)):

| Index | Definition (`src/plans.ts` L1386-1519) | Purpose & Documented Tradeoff |
| :--- | :--- | :--- |
| **`job_i11`** (main fetch) | `(name, priority DESC, created_on, start_after) WHERE state < 'active' AND NOT blocked` | Trailing `start_after` KEY (not `INCLUDE`, because `FOR UPDATE` forces Index Scan, never Index Only Scan); `id` omitted so random UUIDs don't defeat B-tree deduplication (`19 MB` vs `24 MB` at 500k rows) and eliminates Incremental Sort (`0.097 -> 0.031 ms`, `50 -> 5` buffers). |
| **`job_i8`** (`key_strict_fifo` gate) | `UNIQUE (name, singleton_key) WHERE state IN ('active', 'retry', 'failed') AND policy = 'key_strict_fifo'` | Hard DB-level mutex guaranteeing at most one active/retrying/failed job per `(name, singleton_key)`. |
| **`job_i10`** (`key_strict_fifo` heads) | `(name, singleton_key, state DESC, created_on, id) INCLUDE (start_after) WHERE state < 'active' AND NOT blocked AND policy = 'key_strict_fifo'` | `INCLUDE (start_after)` IS load-bearing here because `strict_fifo_heads` uses non-locking `DISTINCT ON` → **Index Only Scan** (`111 ms -> 47 ms`, ~400k fewer buffer hits at 200k rows / 2k keys). |
| **`job_i18`** (group hop) | `(name, group_id, priority DESC, created_on, start_after) WHERE state < 'active' AND NOT blocked AND group_id IS NOT NULL` | Enables `WITH RECURSIVE` loose index scan (`fetchGroupHop`) to jump over saturated groups in O(1) seek per group. |
| **`job_i1`/`i2`/`i3`/`i6`** | Partial `UNIQUE` on `(name, [state,] COALESCE(singleton_key, ''))` per policy | Enforces `short`, `singleton`, `stately`, `exclusive` concurrency/dedup policies. |
| **`job_i4`** (throttle) | `UNIQUE (name, singleton_on, COALESCE(singleton_key, '')) WHERE state <> 'cancelled' AND singleton_on IS NOT NULL` | Time-bucketed throttling (`singletonSeconds`). |
| **`job_i7`/`i9`/`i12`/`i13`** | Partial indexes for active `group_id` counts, completed `blocking` flow parents, `source_root_id` DLQ lineage, and `upsert_by_key` | Empty (near-zero cost) on queues that don't use those features. |
| **`job_i14`/`i15`/`i16`/`i17`** | Monitor live gauges (`WHERE state IN ('created','retry','active','failed')`), `(name, created_on)`, `(name, completed_on) WHERE completed_on IS NOT NULL`, queued `singleton_key` | Avoids full-table scans during monitoring/deltas; `job_i15` is **non-partial** (every job ever retained enters it). |

### 2.3 Exact Hot-Path SQL

- **Enqueue (batch)** ([`src/plans.ts` L3650-3703](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L3650-L3703)): Unpacks JSON via `json_to_recordset($1::text::json)`, `LEFT JOIN`s `queue` defaults, sorts `ORDER BY "singletonKey"` (**explicitly to prevent unique-index deadlocks across concurrent batches, #1015**), runs `ON CONFLICT DO NOTHING`, and optionally fires a single transactional `pg_notify` via `FROM ins WHERE start_after <= job_now() LIMIT 1`.
- **Claim (`fetchNextJob`)** ([`src/plans.ts` L2710-2750, L3041-3277](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L2710-L2750)):
  ```sql
  WITH next AS (
    SELECT j.id FROM pgboss.<table> j
    WHERE j.name = '<name>' AND j.state < 'active' AND NOT j.blocked
      AND NOT EXISTS (SELECT 1 FROM pgboss.queue pq WHERE pq.name = '<name>' AND pq.paused_on IS NOT NULL)
      AND j.start_after <= pgboss.job_now()
    ORDER BY j.priority DESC, j.created_on LIMIT <N>
    FOR UPDATE OF j SKIP LOCKED
  )
  UPDATE pgboss.<table> j
  SET state = 'active', started_on = pgboss.job_now(), heartbeat_on = pgboss.job_now(),
      retry_count = CASE WHEN started_on IS NOT NULL THEN retry_count + 1 ELSE retry_count END
  FROM next WHERE name = '<name>' AND j.id = next.id
  RETURNING ...;
  ```
- **Ack / Complete** ([`src/plans.ts` L3297-3348](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L3297-L3348)): **`UPDATE` (not `DELETE`)** setting `state = 'completed', completed_on = job_now(), output = $3::jsonb`, fenced against stale workers after expiry/heartbeat loss via **`attemptFence`**: `AND state = 'active' AND (id::text || ':' || retry_count::text) = ANY($4::text[])`. Benchmarked in comments at 5,000 jobs: `58 ms` fenced vs `54 ms` unfenced, versus `149 ms` (`array_position`) and `1063 ms` (`unnest()` join)!
- **Fail / Retry / Backoff / Dead-Lettering (`failJobsBody`)** ([`src/plans.ts` L3938-4165](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L3938-L4165)): Uses an atomic 4-CTE `DELETE` → `INSERT` pattern (rather than `UPDATE`) so policy/singleton unique index conflicts on retry fall back cleanly to `failed`!
  1. `deleted_jobs`: `DELETE FROM pgboss.<table> WHERE ... RETURNING *`
  2. `retried_jobs`: `INSERT INTO pgboss.<table> ... ON CONFLICT DO NOTHING RETURNING *`, computing `state = retry | failed` and jittered exponential backoff `LEAST(retry_delay_max, GREATEST(retry_delay, 1) * (2^LEAST(16, retry_count+1)/2 + 2^LEAST(16, retry_count+1)/2 * random())) * interval '1s'`, while sliding `keep_until` by the original retention window.
  3. `failed_jobs`: `INSERT` any `deleted_jobs` whose `id NOT IN (SELECT id FROM retried_jobs)` as `'failed'`.
  4. `dlq_jobs`: `INSERT INTO pgboss.job` for all `'failed'` rows into `r.dead_letter`, stamping `source_name`, `source_id`, `source_created_on`, `source_retry_count`, `source_output`, and `COALESCE(r.source_root_id, r.id)` for multi-hop redrive lineage.
- **Timeout & Heartbeat Expiry** ([`src/plans.ts` L3838-3896](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L3838-L3896)): `failJobsByTimeout` and `failJobsByHeartbeat` run in bounded batches of `EXPIRY_BATCH_SIZE = 1000` under `pg_advisory_xact_lock`; `touchJobs` updates `heartbeat_on = job_now()` with `attemptFence`.
- **Cleanup / Retention (`deletion` / `deleteJobsBatch`)** ([`src/plans.ts` L4650-4755](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L4650-L4755)): Keyset-walks the PK `(name, id)` in `DELETION_BATCH_SIZE = 10000` key chunks using an `edge` CTE (`ORDER BY id OFFSET 9999 LIMIT 1`), deleting expired rows within `(after, edge]` per transaction so it never rescans dead tuples or holds a long `xmin` horizon.

### 2.4 Exact FIFO, Concurrency & Group-Hop Mechanisms

- **`key_strict_fifo`** ([`src/plans.ts` L1434-1456, L3115-3193](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L3115-L3193)): Enforced by three cooperating mechanisms: (1) `CHECK (NOT (policy = 'key_strict_fifo' AND singleton_key IS NULL))`; (2) `UNIQUE INDEX job_i8` allowing at most one `active`/`retry`/`failed` job per key (even a `failed` job halts the key until resolved/redriven!); (3) `strict_fifo_heads AS MATERIALIZED (SELECT DISTINCT ON (h.singleton_key) h.id ... ORDER BY h.singleton_key, h.state DESC, h.created_on, h.id)` served via Index Only Scan on `job_i10`, plus `NOT EXISTS (... b.state IN ('active','retry','failed'))`. Putting `state DESC` ahead of `created_on` prevents a newly-due deferred sibling from deadlocking behind a `retry` job!
- **Per-group concurrency & starvation avoidance (`fetchGroupWindow` + `fetchGroupHop`)** ([`src/plans.ts` L2753-3012](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L2753-L3012)): Step 1 (`fetchGroupWindow`) scans a bounded window of waiting jobs in priority order using a materialized JSONB map of active group counts (`active_group_count_map`, avoiding planner nested-loop blowup). If saturated groups starve the window, Step 2 (`fetchGroupHop`) runs a `WITH RECURSIVE` loose index scan over `job_i18` starting from a rotating `cursor`, skipping saturated groups in **1 index seek regardless of backlog depth**.

### 2.5 Explicitly Documented Performance Tricks & Pitfalls

- **MVCC `xmin` horizon & autovacuum starvation defenses** ([`src/plans.ts` L1558-1600, L5610-5643, L6570-6735](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L1558-L1600); [`src/boss.ts` L781-860](https://github.com/timgit/pg-boss/blob/master/src/boss.ts#L781-L860)):
  - `setMonitorBackoff` defers stats aggregates for `max(2 * autovacuum_naptime, elapsed)` whenever a scan exceeds `10%` of `autovacuum_naptime`, guaranteeing autovacuum gets a horizon-free window to compute `OldestXmin`.
  - `tryAdvisoryLock` uses `pg_try_advisory_xact_lock` (never blocking `pg_advisory_xact_lock`) for stats scans because a blocked backend already advertises `backend_xmin` while waiting!
  - `getJobTableGarbage` + `getXminHorizon` inspect `n_dead_tup` against each table's `autovacuum_vacuum_threshold + scale_factor * n_live_tup` across consecutive passes to detect pinned `xmin` holders (`pg_stat_activity`, replication slots, standbys, prepared xacts) or disabled autovacuum.
- **Automated index bloat detection & `REINDEX INDEX CONCURRENTLY`** ([`src/plans.ts` L6370-6763](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L6370-L6763)): Detects bloated leaf indexes via `pg_class.relpages`/`reltuples` + `pg_stats.avg_width` (without requiring `pgstattuple`), drops orphaned `_ccnew*` invalid stubs (checking `pg_stat_progress_create_index` so live rebuilds are never dropped), and emits `REINDEX INDEX CONCURRENTLY`.
- **Deadlock-free partition drop (`deleteQueue`)** ([`src/plans.ts` L1336-1370](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L1336-L1370)): Locks `job_common`, the partition, and `job` in fixed order with `IN ACCESS EXCLUSIVE MODE NOWAIT` before `DROP TABLE`, avoiding AB/BA deadlocks.
- **Explicit transaction timeouts & `job_now()` inlining** ([`src/plans.ts` L291-302, L5582-5592](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L5582-L5592)): Wraps locked batches with `SET LOCAL lock_timeout = 30000; SET LOCAL idle_in_transaction_session_timeout = 30000;` and uses a `LANGUAGE sql STABLE` `job_now()` wrapper with no `SET` clause so PostgreSQL inlines it identically to `pg_catalog.now()`.
- **Pitfall:** Carrying up to 17 indexes on `job_common` (and ~12–14 even on partitioned queues) causes substantial write amplification and index bloat — which is precisely why `pg-boss` had to build an entire automated `REINDEX CONCURRENTLY` and vacuum-monitoring subsystem!

---

## 3. Graphile Worker (`graphile/worker`, branch `main`)

**Audited source files:**
- `sources/graphile-worker/sql__000001.sql` → [`sql/000001.sql`](https://github.com/graphile/worker/blob/main/sql/000001.sql)
- `sources/graphile-worker/sql__000011.sql` through `sql__000017.sql` → [`sql/000011.sql`](https://github.com/graphile/worker/blob/main/sql/000011.sql) – [`sql/000017.sql`](https://github.com/graphile/worker/blob/main/sql/000017.sql)
- `sources/graphile-worker/src__sql__completeJobs.ts` → [`src/sql/completeJobs.ts`](https://github.com/graphile/worker/blob/main/src/sql/completeJobs.ts)

*(Fetch gap per `sources/_fetch_summary.json` L45-58: `src/sql/getJob.ts`, `src/sql/addJob.ts`, and `website/docs/perf.md` returned HTTP 404 and were not downloaded, nor were migrations `000002`–`000010` and `000018`–`000020`. All claims below are strictly from the fetched migrations and `src/sql/completeJobs.ts`.)*

### 3.1 Exact Table Structures & Column Types (vs. `Don't Do This` & `Column Tetris`)

In migration `000011.sql` (renamed to `_private_*` in `000016.sql` with a public read-only view `jobs` omitting `payload` in `000017.sql`), Graphile Worker radically normalized its schema into three unpartitioned tables ([`sql/000011.sql` L35-69](https://github.com/graphile/worker/blob/main/sql/000011.sql#L35-L69); [`sql/000016.sql` L2-5](https://github.com/graphile/worker/blob/main/sql/000016.sql#L2-L5); [`sql/000017.sql` L1-23](https://github.com/graphile/worker/blob/main/sql/000017.sql#L1-L23)):

```sql
-- Normalized schema (sql/000011.sql L35-69; renamed to _private_* in sql/000016.sql L2-5)
CREATE TABLE _private_job_queues (
  id           int PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  queue_name   text NOT NULL UNIQUE CHECK (length(queue_name) <= 128),
  locked_at    timestamptz,
  locked_by    text,
  is_available boolean GENERATED ALWAYS AS ((locked_at IS NULL)) STORED NOT NULL
);

CREATE TABLE _private_tasks (
  id         int PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  identifier text NOT NULL UNIQUE CHECK (length(identifier) <= 128)
);

CREATE TABLE _private_jobs (
  id           bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  job_queue_id int NULL, -- not adding 'references' to eke out more performance
  task_id      int NOT NULL,
  payload      json DEFAULT '{}'::json NOT NULL,
  priority     smallint DEFAULT 0 NOT NULL,
  run_at       timestamptz DEFAULT now() NOT NULL,
  attempts     smallint DEFAULT 0 NOT NULL,
  max_attempts smallint DEFAULT 25 NOT NULL CHECK (max_attempts >= 1),
  last_error   text,
  created_at   timestamptz DEFAULT now() NOT NULL,
  updated_at   timestamptz DEFAULT now() NOT NULL,
  key          text UNIQUE CHECK (length(key) > 0 AND length(key) <= 512),
  locked_at    timestamptz,
  locked_by    text,
  revision     integer DEFAULT 0 NOT NULL,
  flags        jsonb,
  is_available boolean GENERATED ALWAYS AS (((locked_at IS NULL) AND (attempts < max_attempts))) STORED NOT NULL
);
```

**Audit against PostgreSQL `Don't Do This` & `Column Tetris`:**
- **Notable optimizations:** Upgraded `id` from `bigserial` (`000001.sql` L12) to `bigint GENERATED ALWAYS AS IDENTITY` (`000011.sql` L51). Replaced repeated `queue_name text` and `task_identifier text` with 4-byte `int` surrogate IDs (`job_queue_id`, `task_id`). **Deliberately omitted `FOREIGN KEY` constraints** (`-- not adding 'references' to eke out more performance`, [`sql/000011.sql` L52](https://github.com/graphile/worker/blob/main/sql/000011.sql#L52)) to eliminate FK trigger overhead and `FOR KEY SHARE` locks on parent rows during bulk inserts/deletes. Shrunk `priority`, `attempts`, `max_attempts` from `int` to `smallint` (`int2`) while keeping `int` on SQL function signatures (`000014.sql` L2). Stores `payload` as raw `json` (not `jsonb`) to skip parse/re-encode overhead on insert. Uses `STORED` generated `is_available` boolean for minimal partial-index predicates. Enables Row-Level Security (`ENABLE ROW LEVEL SECURITY`) with no policies as default-deny.
- **Misses:** Column order in `_private_jobs` places `payload` (varlena) before `priority` (2B) and `run_at` (8B), creating alignment padding gaps; no `fillfactor` is set; no table partitioning.

### 3.2 Exact Indexes

Only **two partial covering indexes** on `_private_jobs` (plus PK `id` and `UNIQUE (key)`, [`sql/000011.sql` L71-81](https://github.com/graphile/worker/blob/main/sql/000011.sql#L71-L81)):
```sql
CREATE INDEX jobs_main_index
  ON _private_jobs USING btree (priority, run_at)
  INCLUDE (id, task_id, job_queue_id)
  WHERE (is_available = true);

CREATE INDEX jobs_no_queue_index
  ON _private_jobs USING btree (priority, run_at)
  INCLUDE (id, task_id)
  WHERE (is_available = true AND job_queue_id IS NULL);
```
Because locked and permanently failed (`attempts >= max_attempts`) jobs have `is_available = false`, they automatically fall out of **both** hot indexes. Separating `jobs_no_queue_index` lets parallel unqueued workers do an Index Only Scan without touching named-queue rows or `_private_job_queues`.

### 3.3 Exact Hot-Path SQL

- **Enqueue (batch `add_jobs` & single `add_job`)** ([`sql/000016.sql` L8-173](https://github.com/graphile/worker/blob/main/sql/000016.sql#L8-L173)):
  1. Upserts distinct `identifier`s into `_private_tasks` (`ON CONFLICT DO NOTHING`) and distinct non-null `queue_name`s into `_private_job_queues`.
  2. Clears `key = null, attempts = max_attempts` on any locked/exhausted job (`is_available IS NOT TRUE`) matching an incoming `job_key`, so a new job takes the key while the in-flight run will not retry.
  3. Bulk inserts from `unnest(specs)` with `ON CONFLICT (key) DO UPDATE ... WHERE jobs.locked_at IS NULL`, incrementing `revision`, resetting `attempts = 0, last_error = null`, and **concatenating JSON array payloads** (`(jobs.payload::jsonb || excluded.payload::jsonb)::json`, introduced in [`sql/000012.sql` L69-75](https://github.com/graphile/worker/blob/main/sql/000012.sql#L69-L75)).
  4. `add_job` supports `job_key_mode`: `'replace'`, `'preserve_run_at'`, and `'unsafe_dedupe'` (which comments: *"If in doubt, DO NOT USE THIS"*, [`sql/000016.sql` L42-48](https://github.com/graphile/worker/blob/main/sql/000016.sql#L42-L48)).
  5. Fires a **statement-level** trigger `_900_after_insert AFTER INSERT ... FOR EACH STATEMENT` calling `pg_notify('jobs:insert', '')` ([`sql/000011.sql` L267-277](https://github.com/graphile/worker/blob/main/sql/000011.sql#L267-L277)) — one notification per batch instead of per row.
- **Claim:** Original `000001.sql` ([`sql/000001.sql` L91-131](https://github.com/graphile/worker/blob/main/sql/000001.sql#L91-L131)) ran `SELECT job_queues.queue_name, jobs.id ... INNER JOIN job_queues USING (queue_name) WHERE (locked_at IS NULL OR locked_at < now() - job_expiry) AND run_at <= now() AND attempts < max_attempts ORDER BY priority ASC, run_at ASC, id ASC LIMIT 1 FOR UPDATE OF job_queues SKIP LOCKED`, then locked `job_queues` and incremented `jobs.attempts`. Migration `000011.sql` ([`sql/000011.sql` L19-21](https://github.com/graphile/worker/blob/main/sql/000011.sql#L19-L21)) dropped `get_job`, `complete_job`, and `fail_job` in favor of client-side SQL (`src/sql/getJob.ts` was 404 during fetch, so the modern client claim query itself was not inspected).
- **Ack / Complete (`batchCompleteJobs`)** ([`src/sql/completeJobs.ts` L6-92](https://github.com/graphile/worker/blob/main/src/sql/completeJobs.ts#L6-L92)): **Hard `DELETE`** (zero retention!), split by whether jobs belong to a named queue:
  ```sql
  -- Named-queue batch completion (src/sql/completeJobs.ts L35-44)
  WITH j AS (
    DELETE FROM _private_jobs AS jobs
    USING unnest($1::bigint[]) n(n)
    WHERE id = n
    RETURNING *
  )
  UPDATE _private_job_queues AS job_queues
  SET locked_by = NULL, locked_at = NULL
  FROM j
  WHERE job_queues.id = j.job_queue_id AND job_queues.locked_by = $2::text;
  ```
  Unqueued single jobs run `DELETE FROM _private_jobs WHERE id = $1::bigint`; unqueued batches run `DELETE FROM _private_jobs USING unnest($1::bigint[]) n(n) WHERE id = n` ([`src/sql/completeJobs.ts` L52-86](https://github.com/graphile/worker/blob/main/src/sql/completeJobs.ts#L52-L86)). After unlocking named queues, it calls `workerPool.nudge(jobIdsWithQueue.length)` to wake workers immediately ([`src/sql/completeJobs.ts` L88-91](https://github.com/graphile/worker/blob/main/src/sql/completeJobs.ts#L88-L91)).
- **Retry / Backoff / Failure / Stale Lock Recovery:** Original `fail_job` ([`sql/000001.sql` L151-168](https://github.com/graphile/worker/blob/main/sql/000001.sql#L151-L168)) backed off by `exp(least(attempts, 10))` seconds (`e^1`..`e^10` ≈ 2.7s to 6.1h) and unlocked `job_queues`. Permanently failed jobs stay in `_private_jobs` with `attempts = max_attempts` (`is_available = false`), managed via `permanently_fail_jobs`, `reschedule_jobs`, `remove_job`, and `force_unlock_workers(worker_ids text[])` ([`sql/000015.sql` L7-14](https://github.com/graphile/worker/blob/main/sql/000015.sql#L7-L14); [`sql/000016.sql` L189-268](https://github.com/graphile/worker/blob/main/sql/000016.sql#L189-L268)).

### 3.4 Exact FIFO / Ordering / Concurrency Mechanism

Graphile Worker separates **parallel work** (`job_queue_id IS NULL`) from **strictly serial queues** (`job_queue_id IS NOT NULL`). Each named queue has a single row in `_private_job_queues` carrying `locked_at` and `locked_by` ([`sql/000011.sql` L35-41](https://github.com/graphile/worker/blob/main/sql/000011.sql#L35-L41)); claiming a job in that queue locks the queue row (so at most 1 job per named queue runs at a time), and `batchCompleteJobs` unlocks the queue row atomically with deleting the job ([`src/sql/completeJobs.ts` L41-44](https://github.com/graphile/worker/blob/main/src/sql/completeJobs.ts#L41-L44)).

### 3.5 Explicitly Documented Performance Tricks & Pitfalls

- **Eliminating row-level queue-count triggers:** `000001.sql` maintained `job_queues.job_count` via 4 `FOR EACH ROW` triggers plus a `BEFORE UPDATE` timestamp trigger ([`sql/000001.sql` L29-68](https://github.com/graphile/worker/blob/main/sql/000001.sql#L29-L68)), creating severe lock contention on `job_queues` under concurrent inserts/deletes. `000011.sql` + `000015.sql` **removed `job_count` and all 5 row-level triggers entirely** ([`sql/000015.sql` L1-4](https://github.com/graphile/worker/blob/main/sql/000015.sql#L1-L4)).
- **No FKs, `smallint` fields, raw `json` payloads, `USING unnest(...)` deletes, 2 covering partial indexes:** Every schema decision in `000011.sql` targets minimal tuple width, minimal index maintenance, and Index Only Scans.
- **Prepared-statement & `LISTEN/NOTIFY` pitfall:** `src/sql/completeJobs.ts` passes named prepared statements (`name: 'complete_job_q/...'`, [`src/sql/completeJobs.ts` L46-48, L59, L80-82](https://github.com/graphile/worker/blob/main/src/sql/completeJobs.ts#L46-L48)) whenever `preparedStatements` is enabled. Under AWS RDS Proxy or PgBouncer transaction pooling, session-level named prepared statements cause connection pinning or protocol errors unless explicitly disabled (`preparedStatements: false`).

---

## 4. River (`riverqueue/river`, branch `master` — PostgreSQL & SQLite)

**Audited source files:**
- **PG schema:** `sources/river/riverdriver__riverpgxv5__migration__main__002_initial_schema.up.sql` ([`002_initial_schema.up.sql`](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/migration/main/002_initial_schema.up.sql)), `005_migration_unique_client.up.sql` ([`005`](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/migration/main/005_migration_unique_client.up.sql)), `006_bulk_unique.up.sql` ([`006`](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/migration/main/006_bulk_unique.up.sql))
- **PG queries:** `sources/river/riverdriver__riverpgxv5__internal__dbsqlc__river_job.sql` ([`riverpgxv5/river_job.sql`](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/internal/dbsqlc/river_job.sql)), `river_queue.sql` ([`riverpgxv5/river_queue.sql`](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/internal/dbsqlc/river_queue.sql))
- **SQLite schema & queries:** `sources/river/riverdriver__riversqlite__migration__main__002_initial_schema.up.sql` ([`sqlite/002`](https://github.com/riverqueue/river/blob/master/riverdriver/riversqlite/migration/main/002_initial_schema.up.sql)), `sources/river/riverdriver__riversqlite__internal__dbsqlc__river_job.sql` ([`riversqlite/river_job.sql`](https://github.com/riverqueue/river/blob/master/riverdriver/riversqlite/internal/dbsqlc/river_job.sql)), `river_queue.sql` ([`riversqlite/river_queue.sql`](https://github.com/riverqueue/river/blob/master/riverdriver/riversqlite/internal/dbsqlc/river_queue.sql))

*(Fetch note: intermediate migrations `003`/`004`/`007`/`008` were not fetched; the full current `river_job` and `river_queue` schemas and all `dbsqlc` hot-path queries for both PG and SQLite are present in the fetched `dbsqlc/*.sql` files.)*

### 4.1 Exact Table Structures & Column Types (PG vs. SQLite)

**PostgreSQL (`002_initial_schema.up.sql` L11-48, `005` L42-43, `006` L25):** Single unpartitioned `river_job` table, `river_queue` ([`riverpgxv5/river_queue.sql` L1-7](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/internal/dbsqlc/river_queue.sql#L1-L7)), plus three **`UNLOGGED`** coordination tables (`river_leader`, `river_client`, `river_client_queue`, [`002` L85-96](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/migration/main/002_initial_schema.up.sql#L85-L96); [`005` L55-79](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/migration/main/005_migration_unique_client.up.sql#L55-L79)). River is the **only audited engine that explicitly applies PostgreSQL Column Tetris** with byte-alignment comments right in its DDL:

```sql
-- riverdriver/riverpgxv5/migration/main/002_initial_schema.up.sql L11-41 (+ 005 L43, 006 L25)
CREATE TABLE river_job (
  -- 8 bytes
  id           bigserial PRIMARY KEY,
  -- 8 bytes (4 bytes + 2 bytes + 2 bytes)
  state        river_job_state NOT NULL DEFAULT 'available',
  attempt      smallint NOT NULL DEFAULT 0,
  max_attempts smallint NOT NULL,
  -- 8 bytes each (no alignment needed)
  attempted_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT NOW(),
  finalized_at timestamptz,
  scheduled_at timestamptz NOT NULL DEFAULT NOW(),
  -- 2 bytes (some wasted padding probably)
  priority     smallint NOT NULL DEFAULT 1,
  -- types stored out-of-band
  args jsonb, attempted_by text[], errors jsonb[], kind text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}', queue text NOT NULL DEFAULT 'default', tags varchar(255)[]
  -- later migrations add: unique_key bytea, unique_states bit(8)
);
```

- **Audit vs. `Don't Do This` & `Column Tetris`:** Excellent 8-byte packing and `UNLOGGED` tables for ephemeral leader/client state; all timestamps are `timestamptz`; strict `CHECK` constraints enforce state/finalization invariants. Minor `Don't Do This` nits: uses `bigserial` (and explicit `nextval('river_job_id_seq'::regclass)` in `JobInsertFastMany`, [`riverpgxv5/river_job.sql` L310](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/internal/dbsqlc/river_job.sql#L310)) instead of `GENERATED ALWAYS AS IDENTITY`, uses `varchar(255)[]` instead of `text[]`, and sets no `fillfactor`.

**SQLite (`riversqlite/internal/dbsqlc/river_job.sql` L1-29):** Mirrors the logical schema with concrete SQLite adaptations:
- **`id integer PRIMARY KEY AUTOINCREMENT`** ([`riversqlite/river_job.sql` L2-3](https://github.com/riverqueue/river/blob/master/riverdriver/riversqlite/internal/dbsqlc/river_job.sql#L2-L3)), explicitly commented: `-- AUTOINCREMENT prevents SQLite from reusing the IDs of deleted jobs.`
- **SQLite binary `jsonb(...)`** (SQLite 3.45+) for `args`, `attempted_by`, `errors`, `metadata`, `tags` (emulating PG `jsonb` and arrays).
- **`state text`** with `CHECK (state IN (...))`, ISO-8601 text timestamps via `datetime('now', 'subsec')`, `unique_key blob`, and **`unique_states integer`** (integer bitmask replacing PG's `bit(8)`).

### 4.2 Exact Indexes (PostgreSQL)

From [`002_initial_schema.up.sql` L52-60](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/migration/main/002_initial_schema.up.sql#L52-L60) and [`006_bulk_unique.up.sql` L30-40](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/migration/main/006_bulk_unique.up.sql#L30-L40):
- `river_job_prioritized_fetching_index ON river_job USING btree(state, queue, priority, scheduled_at, id)` — **intentionally non-partial** so it serves `JobGetAvailable` (`state='available'`), `JobSchedule` (`state IN ('retryable','scheduled')`), and `JobCountByQueueAndState` (`state='running'/'available'`), at the cost of indexing retained completed/discarded rows until pruned.
- `river_job_state_and_finalized_at_index ON river_job USING btree(state, finalized_at) WHERE finalized_at IS NOT NULL` — partial index driving `JobDeleteBefore` retention sweeps.
- `river_job_kind ON river_job USING btree(kind)`, `river_job_args_index USING GIN(args)`, and `river_job_metadata_index USING GIN(metadata)` (two GIN indexes on the hot job table in migration 002!).
- **`river_job_unique_idx`** ([`006_bulk_unique.up.sql` L1-33](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/migration/main/006_bulk_unique.up.sql#L1-L33)): A single partial unique index using an `IMMUTABLE` SQL bitmask helper:
  ```sql
  CREATE UNIQUE INDEX IF NOT EXISTS river_job_unique_idx ON river_job (unique_key)
    WHERE unique_key IS NOT NULL AND unique_states IS NOT NULL
      AND river_job_state_in_bitmask(unique_states, state);
  ```

### 4.3 Exact Hot-Path SQL: PostgreSQL vs. SQLite Side-by-Side

| Operation | PostgreSQL (`riverpgxv5/internal/dbsqlc/river_job.sql`) | SQLite (`riversqlite/internal/dbsqlc/river_job.sql`) |
| :--- | :--- | :--- |
| **Batch Enqueue (`JobInsertFastMany`)** | Parallel `unnest(@args::jsonb[], ...)` CTE → `INSERT ... ON CONFLICT (unique_key) WHERE ... river_job_state_in_bitmask(...) DO UPDATE SET kind = river_job.kind RETURNING *, (xmax != 0) AS unique_skipped_as_duplicate` ([L278-336](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/internal/dbsqlc/river_job.sql#L278-L336)). Uses `pgx` `CopyFrom` when no returning/unique is needed ([L366](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/internal/dbsqlc/river_job.sql#L366)). | **Single JSON blob via `FROM json_each(cast(@jobs AS blob)) WHERE true`** (bypasses SQLite bound-param limits!), `unhex(...)` for `unique_key`, inline `CASE state WHEN 'available' THEN unique_states & (1 << 0) ... END >= 1` predicate (`ON CONFLICT ... DO UPDATE SET kind = river_job.kind RETURNING *`; no `xmax`, [L297-346](https://github.com/riverqueue/river/blob/master/riverdriver/riversqlite/internal/dbsqlc/river_job.sql#L297-L346)). |
| **Claim (`JobGetAvailable`)** | `WITH locked_jobs AS (SELECT * FROM river_job WHERE state='available' AND queue=@queue AND scheduled_at <= coalesce(@now, now()) ORDER BY priority ASC, scheduled_at ASC, id ASC LIMIT @max_to_lock FOR UPDATE SKIP LOCKED) UPDATE river_job SET state='running', attempt=attempt+1, attempted_at=..., attempted_by=... FROM locked_jobs WHERE river_job.id = locked_jobs.id RETURNING river_job.*` ([L203-241](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/internal/dbsqlc/river_job.sql#L203-L241)). | **Single `UPDATE ... WHERE id IN (SELECT id ...) RETURNING ...`** — **no `FOR UPDATE SKIP LOCKED`** (SQLite has a single writer at a time) and **no writable CTE**. Explicitly guards every JSON column with `CASE WHEN typeof(col)='text' AND NOT json_valid(col) THEN col ELSE json(col) END` ([L129-188](https://github.com/riverqueue/river/blob/master/riverdriver/riversqlite/internal/dbsqlc/river_job.sql#L129-L188)). |
| **Ack / Fail / Retry (`JobSetStateIfRunning*`)** | **Batched (`JobSetStateIfRunningMany`)** via parallel `unnest()` arrays + boolean `*_do_update` masks, honoring in-flight `metadata ? 'cancel_attempted_at'` and falling back to return unmodified rows in one round trip ([L643-722](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/internal/dbsqlc/river_job.sql#L643-L722)). | **Per-job (`JobSetStateIfRunning`)** + separate `JobSetMetadataIfNotRunning` fallback query because SQLite lacks `UPDATE` in CTEs and array `unnest()` ([L698-791](https://github.com/riverqueue/river/blob/master/riverdriver/riversqlite/internal/dbsqlc/river_job.sql#L698-L791)). |
| **Delayed / Retry Promotion (`JobSchedule`)** | **Single 5-CTE writable statement** (`FOR UPDATE` on `retryable`/`scheduled`, `ROW_NUMBER() OVER (PARTITION BY unique_key)` conflict resolution, `UPDATE` to `'available'` or `'discarded'` with `{"unique_key_conflict": "scheduler_discarded"}`, [L562-641](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/internal/dbsqlc/river_job.sql#L562-L641)). | **Split into 4 separate queries:** `JobScheduleGetEligible`, `JobScheduleGetCollision`, `JobScheduleSetAvailable`, `JobScheduleSetDiscarded` ([L611-696](https://github.com/riverqueue/river/blob/master/riverdriver/riversqlite/internal/dbsqlc/river_job.sql#L611-L696)). |
| **Stuck Rescue (`JobGetStuck` + `JobRescue*`)** | Keyset scan `WHERE state='running' AND id > @after_id AND attempted_at < @stuck_horizon ORDER BY id LIMIT @max` ([L269-276](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/internal/dbsqlc/river_job.sql#L269-L276)) + batched `JobRescueMany` via `unnest()` ([L494-521](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/internal/dbsqlc/river_job.sql#L494-L521)). | Same keyset `JobGetStuck` ([L221-246](https://github.com/riverqueue/river/blob/master/riverdriver/riversqlite/internal/dbsqlc/river_job.sql#L221-L246)) + **per-job loop** `JobRescue` ([L534-574](https://github.com/riverqueue/river/blob/master/riverdriver/riversqlite/internal/dbsqlc/river_job.sql#L534-L574)). |
| **Retention Prune (`JobDeleteBefore`)** | `DELETE FROM river_job WHERE id IN (SELECT id FROM river_job WHERE (state='completed' AND finalized_at < ...) OR ... ORDER BY id LIMIT @max)` ([L158-178](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/internal/dbsqlc/river_job.sql#L158-L178)). | Identical `DELETE ... WHERE id IN (SELECT id ... ORDER BY id LIMIT @max)` using `json_each` for queue include/exclude filters ([L95-115](https://github.com/riverqueue/river/blob/master/riverdriver/riversqlite/internal/dbsqlc/river_job.sql#L95-L115)). |

### 4.4 Exact Ordering, Concurrency & Uniqueness Mechanisms

- **Ordering:** Strict `(priority ASC, scheduled_at ASC, id ASC)` per queue (`priority` constrained `1..4`, [`002` L45](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/migration/main/002_initial_schema.up.sql#L45)). No built-in per-group FIFO exists in the audited OSS SQL.
- **Uniqueness:** River's standout innovation is its **bitmask-predicated partial unique index** (`006_bulk_unique.up.sql` L1-33; `riversqlite/river_job.sql` L278-291). Each job encodes which subset of the 8 states participate in uniqueness into 8 bits (`unique_states`), allowing arbitrary per-job uniqueness rules across bulk inserts with **one** partial unique index and zero application locks. Notice `(xmax != 0)` on PG ([`riverpgxv5/river_job.sql` L336](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/internal/dbsqlc/river_job.sql#L336)) cleanly reports which rows in a bulk insert were duplicates vs. newly inserted.
- **Two-phase scheduling:** Rather than letting `JobGetAvailable` scan future-scheduled and retrying rows directly, River puts delayed/retrying rows in `'scheduled'`/`'retryable'` and has the elected leader (`river_leader`) run `JobSchedule` to promote due rows to `'available'`.

### 4.5 Explicitly Documented Performance Tricks & Pitfalls

- **Avoiding ENUM array OID registration (`pgx` / pooler ergonomics)** ([`riverpgxv5/river_job.sql` L657-659](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/internal/dbsqlc/river_job.sql#L657-L659)): Passes `@state::text[]` and casts `unnest(@state::text[])::river_job_state` so clients do not need to fetch custom ENUM array OIDs on connect.
- **Out-of-band `CREATE INDEX CONCURRENTLY` migration support** ([`005` L39-41](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/migration/main/005_migration_unique_client.up.sql#L39-L41); [`006` L27-29](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/migration/main/006_bulk_unique.up.sql#L27-L29)): Uses `ADD COLUMN IF NOT EXISTS` and `CREATE UNIQUE INDEX IF NOT EXISTS` so operators with large tables can pre-build indexes concurrently before running migrations.
- **SQLite poison-JSON hazard** ([`riversqlite/river_job.sql` L133-143](https://github.com/riverqueue/river/blob/master/riverdriver/riversqlite/internal/dbsqlc/river_job.sql#L133-L143)): Because SQLite does not reject malformed text written out-of-band into a `jsonb` column, calling `json(...)` via `RETURNING *` crashes the *entire* queue fetch on a single corrupt row; River defensively wraps every JSON column with `CASE WHEN typeof(col) = 'text' AND NOT json_valid(col) ...`.
- **SQLite `UPDATE`/`DELETE` CTE absence** ([`riversqlite/river_job.sql` L31-34, L83-86, L536-543, L730-732](https://github.com/riverqueue/river/blob/master/riverdriver/riversqlite/internal/dbsqlc/river_job.sql#L536-L543)): Forces River to split PG's single-roundtrip writable-CTE queries (`JobCancel`, `JobDelete`, `JobSchedule`, `JobSetStateIfRunningMany`, `JobRescueMany`) into multi-query transactions or per-row loops on SQLite.
- **Pitfalls:** (1) `river_job` is unpartitioned and carries two `GIN` indexes (`args`, `metadata`) plus a non-partial 5-column fetching index in migration `002`, increasing write amplification and table bloat on high-volume queues. (2) `river_notify` is a `FOR EACH ROW` trigger calling `pg_notify` ([`002` L80-83](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/migration/main/002_initial_schema.up.sql#L80-L83)) — even though PG coalesces identical payloads per transaction, a `FOR EACH STATEMENT` trigger (as in Graphile Worker) avoids per-row PL/pgSQL dispatch overhead on bulk inserts.

---

## 5. Direct Concrete Comparison to Emmett's Requirements

Mapping the verified source-code evidence from all four engines directly against Emmett's four core architectural constraints (from `specs/transactional-outbox-and-queues/architecture-analysis.md`):

### 5.1 Serverless Lambda Parallel Drain (e.g., 50k Backlog, Burst Fan-Out)

- **What to adopt:**
  - **Batch `FOR UPDATE SKIP LOCKED` claim in a short lease transaction** (all 4 PG engines converge on this; `pg-boss` `job_i11` proves why ordering without random `uuid` and keeping `visible_at`/`start_after` as a trailing index KEY column prevents `0.04 ms -> 18 ms` deferred-backlog cliffs).
  - **Per-queue `PARTITION BY LIST (queue_name)`** (`pg-boss` `partition: true` / `job_common` model) beats PGMQ's separate-table-per-queue DDL sprawl and River/Graphile Worker's single unpartitioned table (which suffers noisy-neighbor vacuum/bloat across queues).
  - **Minimal index count** (Graphile Worker's 2 partial covering indexes + River's Column Tetris) — avoid `pg-boss`'s 17 indexes and River's `GIN(args)`/`GIN(metadata)` on the hot queue table so Lambda bursts don't drown in index write amplification and bloat.
  - **Fenced ack/settle** (`pg-boss`'s `attemptFence` via `(id::text || ':' || retry_count::text) = ANY(...)`, or Emmett's `lease_token` UUID check) is essential so a timed-out Lambda that finishes late cannot delete or overwrite a newer attempt's lease (`pgmq.set_vt` and `pgmq.delete` lack this fence!).
  - **Statement-level or application-level notifications only** (Graphile Worker `FOR EACH STATEMENT` or `pg-boss` CTE `LIMIT 1` `pg_notify`), never `FOR EACH ROW` triggers (`pgmq.notify_queue_listeners` row-lock hotspot; `river_notify` per-row PL/pgSQL call).
- **What to avoid:**
  - **PGMQ's `*_with_poll` `pg_sleep()` loops** waste Lambda execution billing and hold DB connections open.
  - **PGMQ's full-table `GROUP BY` FIFO scans** (`read_grouped*`) degrade linearly with backlog depth; for per-`stream_id` FIFO at scale, follow `pg-boss`'s `job_i10` (`(queue_name, stream_id, seq) INCLUDE (visible_at)`) Index-Only Scan + `pg_try_advisory_xact_lock` (or `job_i8`-style partial unique gate if strict head-of-line halt-on-error is desired).

### 5.2 AWS RDS Proxy & PgBouncer Transaction Pooling Safety

- **Safe patterns proven in source:**
  - `FOR UPDATE SKIP LOCKED` inside explicit `BEGIN ... COMMIT` (PGMQ, pg-boss, River).
  - Transaction-scoped `pg_advisory_xact_lock` / `pg_try_advisory_xact_lock` (`pgmq.read_grouped_rr`, `pg-boss` `locked()` and `tryAdvisoryLock`) — **never** session-level `pg_advisory_lock`.
  - `SET LOCAL lock_timeout` / `SET LOCAL idle_in_transaction_session_timeout` inside transactions (`pg-boss` `transaction()`, [`src/plans.ts` L5585-5591](https://github.com/timgit/pg-boss/blob/master/src/plans.ts#L5585-L5591)).
  - `clock_timestamp()` for lease expiry comparisons (`pgmq.read`, avoiding transaction-start freezing under `now()`).
  - Plain parameterized single-CTE SQL (River, Graphile Worker v0.16+, pg-boss) rather than PL/pgSQL wrappers that hide session state from RDS Proxy (`pgmq.sql` L15-25 uses session `set_config('search_path', ..., false)` during install, and `pg_partman` mutates session `search_path`, [`pgmq.sql` L1455-1456](https://github.com/pgmq/pgmq/blob/main/pgmq-extension/sql/pgmq.sql#L1455-L1456)).
- **Hazards proven in source that Emmett must avoid:**
  - **Named prepared statements** (`graphile-worker` `src/sql/completeJobs.ts` L46-48) pin or break RDS Proxy transaction pooling.
  - **`LISTEN/NOTIFY` on the main pool** (PGMQ, Graphile Worker, River) pins connections in RDS Proxy — must be optional and isolated from the main pool.
  - **Explicit `nextval()` / `bigserial`** (River `JobInsertFastMany` L310) — prefer `BIGINT GENERATED ALWAYS AS IDENTITY` (PGMQ non-part, Graphile Worker `000011.sql`).

### 5.3 SQLite, Cloudflare D1 & Durable Objects Compatibility

River's `riversqlite` driver provides direct, battle-tested proof of every SQLite/D1 constraint Emmett faces:
1. **`INTEGER PRIMARY KEY AUTOINCREMENT` is mandatory** ([`riversqlite/river_job.sql` L2-3](https://github.com/riverqueue/river/blob/master/riverdriver/riversqlite/internal/dbsqlc/river_job.sql#L2-L3)) so emptying a queue never recycles `rowid` and breaks monotonic offsets/cursors.
2. **Single-statement `UPDATE ... WHERE id IN (SELECT id ... LIMIT ?) RETURNING *`** ([`riversqlite/river_job.sql` L145-188](https://github.com/riverqueue/river/blob/master/riverdriver/riversqlite/internal/dbsqlc/river_job.sql#L145-L188)) cleanly replaces PostgreSQL's `CTE + FOR UPDATE SKIP LOCKED` claim on SQLite, D1, and Durable Objects (zero `SKIP LOCKED`, zero writable CTEs).
3. **Batch enqueue via `FROM json_each(?) WHERE true`** ([`riversqlite/river_job.sql` L327-328](https://github.com/riverqueue/river/blob/master/riverdriver/riversqlite/internal/dbsqlc/river_job.sql#L327-L328)) packs an arbitrary batch into **1 bound parameter**, solving Cloudflare D1's 100-parameter-per-statement ceiling.
4. **No writable CTEs (`UPDATE`/`DELETE` inside `WITH`) on SQLite/D1** ([`riversqlite/river_job.sql` L31-34, L536-543, L730-732](https://github.com/riverqueue/river/blob/master/riverdriver/riversqlite/internal/dbsqlc/river_job.sql#L730-L732)): Any multi-table atomic mutation (such as Candidate B's 2-table enqueue or ack) cannot use a PG writable CTE on D1 and must be sent as multiple statements inside `DB.batch([...])` (with client-generated IDs). Candidate A's single-table claim stays 1 statement on D1.
5. **No `pg_notify`, no PG ENUMs, no custom SQL functions in partial indexes:** River replaces PG ENUMs with `TEXT + CHECK`, `bit(8)` with `INTEGER` bitwise expressions, and `pg_notify` with polling/notification table (on Cloudflare DO, Emmett can use `storage.setAlarm()` instead).

### 5.4 Retention, Archival & Rewinding Limits Across All 4 Engines

None of the four audited queue engines supports **simultaneous competing-consumer delivery and Kafka-style multi-consumer offset rewinding on the same stream**:
- **Graphile Worker:** Hard-deletes on completion (`src/sql/completeJobs.ts` L36) — **zero retention, zero rewind**.
- **PGMQ:** Either hard-deletes or copies the full row into `a_<name>` via `DELETE ... INSERT` (doubling WAL and heap writes); `a_<name>` is a static archive table, not an offset-indexed replay log with consumer checkpoints.
- **pg-boss (v11+/v12+):** Removed `archive` specifically to avoid row-copy WAL doubling, keeping completed rows in `job` until `deleteJobsBatch` removes them — **but** keeping completed rows in the active queue table forces complex non-partial/partial index gymnastics, `REINDEX CONCURRENTLY` bloat recovery, and `xmin_horizon` watchdog code, and still models single-consumer job state rather than multi-consumer offset replay.
- **River:** Keeps finalized rows in `river_job` until `JobDeleteBefore` prunes them (same single-consumer job retention; `river_job_prioritized_fetching_index` stays non-partial and holds retained rows until pruned).

**Architectural takeaway for Emmett:**
- For **work queues / transactional outbox** (`work_queue` retention): follow **Graphile Worker + PGMQ** (hard `DELETE` on ack — zero dead-row retention inside the hot queue table) combined with **pg-boss's** `PARTITION BY LIST (queue_name)`, `job_i11`/`job_i10` index discipline, `attemptFence` (lease token), and **River's** Column Tetris + `riversqlite` (`AUTOINCREMENT`, `UPDATE ... RETURNING`, `json_each(?)`).
- For **retained, rewindable streams & multi-consumer fan-out**: do **not** keep completed rows in a mutable queue table (`pg-boss`/`River` bloat trap) and do **not** copy rows to an archive table on ack (`PGMQ` 2× WAL trap). Either rely on Emmett's immutable `emt_messages` (Candidate A) or separate an append-only partitioned `emt_stream_messages` log from a narrow, hard-deleted `emt_stream_deliveries` pointer table (Candidate B).
