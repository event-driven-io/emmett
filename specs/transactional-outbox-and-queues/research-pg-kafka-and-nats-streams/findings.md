# Unified Stream + Queue + Kafka-Clone Foundations on PostgreSQL & SQLite

This report evaluates production log/queue engines, broker architectures, and SQLite/PostgreSQL storage mechanics to design a **single durable table foundation** for Emmett that delivers **serverless transactional outbox** in v1 (atomic with `emt_messages` or standalone, scaling across parallel Lambda/Worker instances) while cleanly supporting **offset rewinding, non-deleting retention policies, queue-as-stream OCC, RabbitMQ/SQS/Kafka shims, and pluggable locking** without rewriting the core schema.

---

## 1. Survey of PostgreSQL Kafka Clones, Log/Queue Engines & Broker Models

### 1.1 PostgreSQL Kafka Clones & SQL Log/Queue Engines

| System | Storage & Architecture | Consumer Groups / Fan-Out | Ack / Nack / Visibility Timeout | Replay / Rewinding & Retention | Key Lesson for Emmett |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`pg_kafka`** (`xstevens/pg_kafka`, `tgreiser/pg_kafka`) | Older PG C extension using `librdkafka` to *produce* out to an external Kafka cluster (`SELECT kafka.produce(...)`). Not a PG-hosted broker. | Delegated to external Kafka. | Delegated to external Kafka. | Delegated to external Kafka. | Commonly confused with PG Kafka clones; actual PG-backed Kafka brokers are `Kafgres`, `pg_broker`, and `Tansu` below. *(Similarly, `ParadeDB` is a Postgres search/analytics distro on Tantivy/`pgvector`, and `pafka` (`4paradigm/pafka`) is a tiered-storage PMem/SSD fork of Kafka — neither is a PG Kafka clone.)* |
| **`Kafgres`** (`RayElg/kafgres`) | Rust (`pgrx`) PG extension embedding a Kafka wire broker (port `9092`) as a PG background worker; exposes `kafgres_produce(...)` inside normal SQL tx. | Standard Kafka consumer groups via wire protocol. | Offset commits only (classic Kafka). | Log retention + offset seek. | Proves single-tx ACID writes + event log append removes external CDC; requires custom PG extension (unusable on RDS/Aurora/D1/SQLite). |
| **`pg_broker`** (`justusepostgres/pg_broker`) | Rust `pgrx` extension + stateless TCP gateway storing topics, partition next-offset counters, record batches, group generations, memberships, assignments, and committed offsets in **ordinary WAL-logged PG heap tables**. | Classic Kafka consumer groups (range assignment, heartbeats, transactional offsets). | Offset commits only; wakes fetchers via `NOTIFY`. | Log retention + offset seek; reads within short `REPEATABLE READ` snapshots. | Appending locks the partition counter row via `SELECT ... FOR UPDATE` (serializes writers *per partition*, not globally). |
| **`Tansu`** (`tansu-io/tansu`, now Nisshi) | Stateless Rust Kafka-wire broker with pluggable storage (**PostgreSQL**, **SQLite**, S3, memory). Core log table: `record(id, topic_id, partition, producer_id, sequence, timestamp, k, v)`. | Kafka consumer groups stored in relational tables with atomic/OCC updates. | Offset commits only. | Retention + offset seek. | Validates that the same append-only relational log table model works across **both PostgreSQL and SQLite**. |
| **`Sequin`** (`sequinstream/sequin`) | Elixir service reading PG WAL (`pgoutput` logical replication) into durable streams; separates the append-only change log from consumer delivery state. | Multiple independent consumer groups per stream, each with SQL `WHERE` filters and its own cursor/state. | **Pull + lease visibility timeout**, explicit `ack`/`nack`, redelivery, **per-key head-of-line ordering** (holds back newer changes for the same row/key while an earlier one is in-flight). | Point-in-time start (beginning, timestamp/LSN, now) + historical table backfills without disrupting live traffic. | Strongest blueprint for combining **append-only PG stream + SQS-style competing-consumer leases + per-key FIFO + rewind/backfill**. |
| **`PGQ` (Skytools) / `PgQue`** (`pgque.dev`) | **3-table rotating append-only log** (`queue_ntables = 3`: active insert table, previous read-only table, empty table) + ticker batches + independent consumer cursors. | Fan-out on read: events written **once**, independent cursor per consumer (`next_batch` / `get_batch_events` / `finish_batch`). | Batch-level retry only (no per-message `vt`/nack/DLQ). | **`TRUNCATE`** recycled table once slowest consumer cursor passes it (**zero dead tuples, zero autovacuum**). | Proves append-only + `TRUNCATE`/`DROP PARTITION` keeps PG CPU flat even under held `xmin`. Caveat: one stuck consumer pins table rotation. |
| **`Watermill SQL`** (`ThreeDotsLabs/watermill-sql`, `watermill-sqlite`) | Two-table split per topic: `watermill_<topic>` (`"offset" BIGSERIAL` on PG, `INTEGER PRIMARY KEY AUTOINCREMENT` on SQLite) + `watermill_offsets_<topic>` (`consumer_group PK, offset_acked, last_processed_transaction_id xid8`). | Independent `consumer_group` row per group; fan-out on read from shared append-only messages table. | `SELECT ... FOR UPDATE` on the consumer group's offset row (PG) or `_txlock=immediate` (SQLite); updates `offset_acked` on ack. | Messages remain in `watermill_<topic>`; rewindable by updating `offset_acked`. | Uses `xid8` on PG to prevent out-of-order commit gaps (same as Emmett's `emt_messages`). **Critical limitation:** `FOR UPDATE` on 1 offset row serializes each consumer group to **1 concurrent worker** — fails Lambda parallel drain. |
| **`Kafka Share Groups` (KIP-932)** | Keeps Kafka's immutable partitioned append-only log, adds a broker-side **sliding in-flight window `[SPSO, SPEO]`** per share-partition. | Multiple share groups and classic consumer groups share the exact same append-only log. | Per-record state machine inside `[SPSO, SPEO]`: `Available` $\rightarrow$ `Acquired` (30s lock + delivery count) $\rightarrow$ `Acknowledged` / `Archived` (max 5 deliveries) / `Released` (explicit nack or timeout) + `RENEW` (KIP-1222). | Log untouched; records `>= SPEO` need **zero** per-record state rows until fetched. | Brilliant hybrid, **but** beware the **SPSO window-pinning trap**: one low-offset poison record blocks `SPSO` until `delivery_count_limit` archives it, capping `SPEO - SPSO <= max_record_locks` (2,000). |

### 1.2 NATS JetStream Architectural Model (Best Unifying Abstraction)

NATS JetStream unifies event streams, Kafka-like topics, and SQS-like work queues under **one storage primitive (Stream)** and **one consumption primitive (Consumer)** ([nats.io](https://docs.nats.io/nats-concepts/jetstream/streams)):

1. **Stream as the Universal Log:**
   - Every topic or queue is a **Stream** with a strictly monotonic 64-bit sequence (`seq`).
   - Every message carries a **subject** (hierarchical key like `orders.us.123` — unifying Emmett `stream_id`, RabbitMQ `routing_key`, and SQS `group_id`).
   - **Optional Publish Optimistic Concurrency Control (OCC)** without global write serialization when omitted:
     - `ExpectedLastSeq` (`Nats-Expected-Last-Sequence`): checks the stream-wide last sequence (serializes writers to that stream — opt-in only).
     - `ExpectedLastSubjectSeq` (`Nats-Expected-Last-Subject-Sequence`): checks the last sequence **for that exact subject** — lets unrelated subjects (`order-1`, `order-2`) write concurrently in parallel while enforcing per-entity OCC!
     - `ExpectedLastMsgId` (`Nats-Expected-Last-Msg-Id`): checks that the previous message on the stream/subject had a specific `message_id` (causal chain / idempotency guard).
2. **Three Retention Policies on the Same Stream:**
   - **`Limits` (Kafka-like):** Retain messages until `maxAge`, `maxMsgs`, or `maxBytes` is hit (discard oldest). Enables unlimited fan-out, late-joining consumers, and arbitrary offset rewinding.
   - **`WorkQueue` (SQS / Outbox-like):** Remove a message once the first consumer acknowledges it. Enforces competing-consumer task semantics (single consumer or non-overlapping subject filters).
   - **`Interest` (PGQ / Pub-Sub-like):** Retain a message until **every** registered consumer matching its subject has acknowledged it (bounded by `Limits` safety caps).
3. **Stateful Consumers (Pull & Ordered Views over a Stream):**
   - **Deliver Policies (Offset Rewinding):** `DeliverAll` (seq 1), `DeliverLast`, `DeliverNew`, `DeliverByStartSequence(seq)`, `DeliverByStartTime(ts)`.
   - **Subject Filtering:** A consumer can subscribe to a subset of subjects (e.g., `orders.*`) on the same stream.
   - **Two Ack/Delivery Modes:**
     - *Ordered Offset Consumer:* Single sequential cursor, no per-message leases, instant rewind.
     - *Competing Pull Consumer:* Explicit `Ack`, `Nak` (immediate or with backoff delay), `InProgress` (lease heartbeat), `AckWait` visibility timeout, `MaxDeliver` dead-letter/advisory cutoff.

### 1.3 RabbitMQ: Decoupling Routing (Exchanges/Bindings) from Storage (Queues vs Streams)

RabbitMQ demonstrates why **routing topology** should be a thin layer above **storage/consumption** ([rabbitmq.com/docs/streams](https://www.rabbitmq.com/docs/streams)):

- **Routing Layer (Exchanges + Bindings + Routing Keys):** Producers publish to a named **Exchange** (`direct`, `fanout`, `topic`, `headers`) with a `routing_key`. **Bindings** match `routing_key` rules to one or more target queues or streams.
- **Target 1 — Classic / Quorum Queues:** Destructive consumption (ack deletes message), per-message visibility/redelivery, dead-letter exchanges (DLX), competing consumers. **Cannot rewind.**
- **Target 2 — RabbitMQ Streams (and Super Streams):** Non-destructive append-only log retained by `x-max-age` / `x-max-length-bytes`. Consumers track offsets (client- or server-side) and attach with `First`, `Last`, `Next`, `Offset`, or `Timestamp`. **Super Streams** hash routing keys across $P$ underlying stream partitions for Kafka-style consumer-group scaling.

**Takeaway for Emmett:** In SQL, RabbitMQ Exchanges/Bindings are simply a small routing metadata table (`emt_bindings` or in-memory/declarative routing config) evaluated at publish time to target one or more destination streams/queues — orthogonal to whether the destination uses `WorkQueue` deletion or `Limits` retention + offset rewinding.

---

## 2. Designing One Table Foundation for Emmett (PG + SQLite): Foundation X vs Foundation Y

### 2.1 Requirements to Satisfy Simultaneously

1. **Minimum v1:** Serverless transactional outbox — atomic with `emt_messages` appends OR standalone (no `emt_messages`), draining high backlogs (e.g., 50k messages) across $N$ concurrent Lambdas/Workers with zero singleton lock bottleneck and zero `pg_snapshot_xmin()` stalls.
2. **Future-proof foundation (no table rewrite later):**
   - **Offset rewinding & non-deleting retention policies** (`work_queue`, `limits`, `interest`), using instant `DETACH PARTITION CONCURRENTLY` + `DROP TABLE` on PG and bounded batch `DELETE` + `PRAGMA incremental_vacuum` on SQLite.
   - **Queue-as-stream:** `subject` (or `stream_id`) always present on every message (defaulting to the queue/stream name when not entity-scoped), plus optional NATS-style OCC (`ExpectedLastSeq` / `ExpectedLastSubjectSeq` / `ExpectedLastMsgId`) that **never** serializes writers who omit OCC checks.
   - **Multiple styles / shims** over the same core tables: RabbitMQ (exchanges/bindings/routing keys + queues/streams), SQS (standard/FIFO groups, visibility timeout, delay, DLQ), Kafka (partitioned topics, consumer groups, offset commit & rewind, Share Groups).
   - **Pluggable locking** compatible with AWS RDS Proxy, PgBouncer transaction pooling, `sqlite3`, Cloudflare D1, and Cloudflare Durable Objects (`row_locks` via `SKIP LOCKED`, `xact_advisory` via `pg_try_advisory_xact_lock`, `lease_cas` optimistic compare-and-swap on lease columns).

### 2.2 Candidate Foundations Compared

#### Foundation X — Single Mutable Table (`emt_queues`)

One table (`PARTITION BY LIST (queue_name)` on PG; flat indexed table on SQLite) holds **both** the message payload (`message_data`, `message_metadata`, etc.) and mutable delivery columns (`visible_at`, `receive_count`, `lease_token`, `status`, `completed_at`).

- **WorkQueue mode:** `INSERT` $\rightarrow$ `UPDATE visible_at` (claim) $\rightarrow$ `DELETE` (ack).
- **Retention / replay attempt:** Replace `DELETE` with soft-delete (`UPDATE SET status = 'completed', completed_at = now()`), then purge expired rows later.
- **Why Foundation X breaks under unified requirements:**
  1. **Single consumer group per row:** Mutable `visible_at`/`lease_token`/`status` columns belong to one consumer. Supporting 2 consumer groups forces duplicating the full JSONB payload $N$ times on write, and a new consumer added later **cannot** rewind already-deleted or un-fanned-out messages.
  2. **Severe PG MVCC & WAL amplification on soft-delete:** Every message creates **2–3 full-width dead tuples** (`INSERT` $\rightarrow$ `UPDATE claim` $\rightarrow$ `UPDATE complete` $\rightarrow$ eventual `DELETE`). Because `visible_at`/`status` is indexed, updates are **never HOT** — every transition dirties every index and rewrites full inline JSONB (or triggers TOAST pointer churn).
  3. **Rewind = write storm:** Rewinding a soft-deleted queue to offset 0 requires bulk-`UPDATE`ing millions of historical rows back to `'pending'`, doubling table size and triggering massive vacuum debt.
  4. **Retention partition drop blocked by stragglers:** Even if sub-partitioned by time, a single retrying/delayed message in an older partition prevents dropping it unless migrated.
  5. **SQLite bloat:** Soft-deleted payload rows bloat the B-tree and `freelist`, forcing expensive `incremental_vacuum` sweeps or blocking full `VACUUM`.

#### Foundation Y — Two-Layer Separation (Append-Only Stream Log + Consumer Delivery/State)

Separates **immutable message storage** (Layer 1) from **mutable consumer state** (Layer 2), directly implementing NATS JetStream + RabbitMQ Streams/Queues + Sequin on standard SQL:

- **Layer 1: `emt_stream_messages` (Append-Only Message Log)** — strictly `INSERT`-only on the hot path! Zero `UPDATE`s on claim, lease extend, nack, or ack.
  - PG: `PARTITION BY LIST (stream_name)` + optional sub-partition `BY RANGE (epoch_id)` (or `created`) so expired epochs drop via `DETACH PARTITION CONCURRENTLY` + `DROP TABLE` with **zero dead tuples**.
  - SQLite: `seq INTEGER PRIMARY KEY AUTOINCREMENT` (prevents `rowid` reuse on empty drain — see Section 3.3!).
  - Always carries `stream_name`, `seq`, `subject` (always non-null: `stream_id` / routing key / FIFO group key / default `stream_name`), optional `subject_seq` (populated only when OCC is requested), `transaction_id xid8` (PG only), `deliver_at`, `message_id`, `message_kind`, `message_type`, `message_schema_version`, `message_data`, `message_metadata`, `created`.
- **Layer 1b (Optional, lazy): `emt_stream_heads` (OCC Version Table)** — ONLY written when a producer passes `expectedLastSeq`, `expectedLastSubjectSeq`, or `expectedLastMsgId`. Unconstrained writers (`NO_CONCURRENCY_CHECK`, the default for high-throughput queues/outbox) **never touch `emt_stream_heads`** — preserving 100% parallel lock-free enqueues!
- **Layer 2a: `emt_consumer_offsets` (Offset / Ordered Consumers)** — 1 tiny row per `(stream_name, consumer_group, shard_key)` storing `(last_seq, last_transaction_id, owner_id, locked_until)`. Powers Kafka-style consumer groups, RabbitMQ Streams, and NATS Ordered consumers. **Rewind = 1 single `UPDATE`!**
- **Layer 2b: Competing-Consumer State (Two Sub-Variants: Y1 vs Y2):**
  - **Sub-Variant Y1 — Explicit Narrow Delivery Table (`emt_deliveries`, Sequin/Outbox-style):**
    - On enqueue (same tx as Layer 1), insert 1 **tiny fixed-width row (~80–100 bytes, zero JSONB/TOAST!)** per active competing consumer group into `emt_deliveries (stream_name, consumer_group, seq, subject, shard_id, visible_at, receive_count, lease_token)`.
    - Workers claim batches of `LIMIT B` from `emt_deliveries` (`WHERE visible_at <= now()`) using pluggable locking, then join `emt_stream_messages` by PK `(stream_name, seq)` to fetch payloads.
    - On ack: `DELETE FROM emt_deliveries WHERE ... AND lease_token = $t`.
    - Under `limits`/`interest` retention: Layer 1 is **never mutated or deleted on ack**! Under `work_queue` retention: optionally also delete from Layer 1 on ack (or let fast epoch `DROP PARTITION` wipe Layer 1 in PG with zero dead tuples).
    - Fan-out to $S$ subscriber queues writes payload **once** in Layer 1 + $S$ tiny ~90 B rows in `emt_deliveries`!
  - **Sub-Variant Y2 — Sliding Window Cursor + In-Flight Table (`emt_consumer_cursors` + `emt_in_flight`, Kafka KIP-932 style):**
    - Enqueue writes **only** to Layer 1 (`emt_stream_messages`) — zero delivery rows written on publish!
    - `emt_consumer_cursors` tracks `(spso, speo, speo_xid)` per `(stream_name, consumer_group, shard_key)`.
    - Workers first check `emt_in_flight` for expired/nacked rows, then lock the cursor row to advance `speo` across `emt_stream_messages` (`WHERE seq > speo AND transaction_id < pg_snapshot_xmin()`) and insert newly acquired rows into `emt_in_flight`.
    - **Three fatal drawbacks of Y2 for v1 serverless outbox:**
      1. **Cursor row serialization:** Advancing `speo` serializes all concurrent Lambdas on 1 cursor row per partition (unless pre-sharded into $P$ partitions).
      2. **Re-introduces `pg_snapshot_xmin()` stall:** Monotonic `speo` scanning MUST wait behind `pg_snapshot_xmin()` to avoid skipping uncommitted lower-`seq` producer transactions — a single 10-minute analytical query stalls all Lambda drains!
      3. **Delayed messages & poison pills pin `spso`:** A message with `deliver_at = now() + 1h` or a slow-retrying low-offset message pins `spso` and stalls the window cap (exact KIP-932 head-of-line window trap).

### 2.3 Rigorous Head-to-Head Comparison: X vs Y1 vs Y2

| Criterion | Foundation X (Single Mutable Table) | Foundation Y1 (Append-Only Log + Narrow `emt_deliveries`) | Foundation Y2 (Append-Only Log + KIP-932 `[SPSO, SPEO]` Window) |
| :--- | :--- | :--- | :--- |
| **XID Burn (batch size $B$)** | Enqueue: 0 extra (in event tx) or 1/batch. Claim: 1/batch. Ack: 1/batch. Retention soft-delete adds +1/batch on purge (**2–4 XIDs/batch**). | Enqueue: 0 extra (in event tx) or 1/batch. Claim: 1/batch. Ack: 1/batch. Retention via `DROP PARTITION` adds **0 XIDs/row** (**2 XIDs/batch**). | Enqueue: 0 extra or 1/batch. Claim: 1/batch. Ack: 1/batch + cursor advance (**2–3 XIDs/batch**). |
| **Dead Tuples & VACUUM (PG)** | **High:** Full-width rows (~500 B–4 KB + TOAST) become dead on every claim & ack/complete. Non-HOT updates bloat payload table + all indexes. | **Low & Isolated:** Layer 1 log has **0 dead tuples** (strictly append-only; `DROP PARTITION` clears epochs). Dead tuples exist **only** in narrow ~90 B `emt_deliveries` (~70 rows/8 KB page, zero TOAST, trivial autovacuum). | **Lowest on idle, moderate active:** Layer 1 has **0 dead tuples**. `emt_in_flight` holds only active/retrying rows (~90 B). Cursor row gets high HOT update churn. |
| **IOPS & WAL Volume** | 1 full insert + 1 full update (non-HOT) + 1 delete (or +1 soft-delete update + 1 purge delete). $S$-way fan-out = $S\times$ full payload WAL. | 1 full insert (Layer 1) + 1 tiny ~90 B insert + 1 tiny update + 1 tiny delete (`emt_deliveries`). $S$-way fan-out = **1x payload + $S\times 90$ B**. | 1 full insert (Layer 1) + cursor update + tiny `emt_in_flight` insert/delete. Best for massive $10+$ fan-out. |
| **RDS Proxy Compatibility** | 100% safe (transaction-scoped `SKIP LOCKED` / xact advisory / CAS lease; zero session state). | 100% safe (same transaction-scoped locking on `emt_deliveries`; zero session state). | Safe, but higher lock-wait times on `emt_consumer_cursors` under bursty multiplexed Lambdas. |
| **Lambda Parallel Drain (50k backlog)** | Good with `SKIP LOCKED` + batching + `shard_id`. Larger hot index/heap footprint (~4–10 rows/page). Zero `xmin` stall. | **Best:** Tiny `emt_deliveries` (~70 rows/page) stays entirely in `shared_buffers`; `SKIP LOCKED` + `shard_id` scales horizontally across 100+ Lambdas; **zero `xmin` stall**; fast PK join to hot Layer 1 pages. | **Poor without pre-sharding:** Contends on 1 `speo` cursor row per partition AND **stalls on `pg_snapshot_xmin()`** during long queries. |
| **Delayed Delivery (`deliver_at`)** | Native (`visible_at = deliver_at`). | **Native** (`emt_deliveries.visible_at = deliver_at`). | Awkward (delayed rows pin `spso` or need separate staging table). |
| **Per-Subject FIFO (`group_id`)** | Native on `(queue_name, group_id, seq)`. | **Native** on narrow `(stream_name, consumer_group, subject, seq)` index — faster scans! | Hard (blocked head-of-line subjects inflate `emt_in_flight` window). |
| **Offset Rewinding & Retention Policies** | **Broken** for multi-consumer rewind; soft-delete causes rewrite storms. | **Native:** Layer 1 stays intact (`limits`/`interest`). Offset consumers (`emt_consumer_offsets`) rewind in 1 `UPDATE`; competing groups rewind by seeding `emt_deliveries` from Layer 1; `work_queue` mode optionally deletes Layer 1 row on ack (or drops short epochs). | **Native:** Rewind = reset `(spso, speo)` + clear `emt_in_flight`. |
| **Implementation Complexity** | Lowest for v1 WorkQueue-only; **high rewrite cost** later for streams/Kafka/rewind. | **Moderate & clean:** 2 core hot tables (`emt_stream_messages` + `emt_deliveries`) + 2 tiny metadata tables (`emt_consumer_offsets` + lazy `emt_stream_heads` + `emt_queue_dlq`). Zero future rewrite! | Highest (SPSO/SPEO advancement, `xid8` gap handling, window-cap backpressure, separate delay staging). |

### 2.4 Recommended Foundation: **Foundation Y1** (with Layer 2a Offsets Built In)

**Verdict:** Adopt **Foundation Y1** as Emmett's unified messaging foundation:
- **Core tables:**
  1. `emt_stream_messages` — immutable append-only log (Layer 1).
  2. `emt_deliveries` — narrow (~90 B) competing-consumer queue/outbox state (Layer 2b, used in v1 serverless outbox!).
  3. `emt_consumer_offsets` — lightweight cursor table for Kafka-like / RabbitMQ-Stream / NATS-Ordered consumers (Layer 2a, zero runtime cost when unused, enables instant rewind!).
  4. `emt_stream_heads` — lazy per-stream/per-subject OCC version table (Layer 1b, **untouched** unless producer specifies `expectedLastSeq` / `expectedLastSubjectSeq` / `expectedLastMsgId`!).
  5. `emt_dead_letters` — DLQ table storing exhausted/rejected deliveries with failure metadata and redrive support.
- **Why this hits every goal simultaneously:**
  - In **v1 (serverless transactional outbox)**, producers append to `emt_stream_messages` + insert a narrow row into `emt_deliveries` (atomically in the event-store tx or standalone), and parallel Lambdas drain `emt_deliveries` via pluggable locking (`SKIP LOCKED` / xact advisory / lease CAS) + PK join to `emt_stream_messages`, then `DELETE` from `emt_deliveries` on ack.
  - Because `emt_stream_messages` is **strictly append-only**, turning on `limits` retention, attaching Kafka-style offset consumers (`emt_consumer_offsets`), rewinding offsets, adding RabbitMQ exchanges/bindings routing, or enabling NATS-style OCC requires **zero changes to the core tables**!
  - Even better: for users who want pure `work_queue` deletion in v1 without configuring PG epoch partition rotation yet, ack can execute a single-CTE delete of `emt_deliveries` + (when `retention = 'work_queue'`) `DELETE FROM emt_stream_messages WHERE stream_name = $1 AND seq = ANY($2)` — letting users start with zero background cron jobs and later flip a stream to `limits` + epoch partition drops!

### 2.5 Concrete SQL Sketches (Foundation Y1)

#### PostgreSQL Core Schema Sketch

```sql
-- Layer 1: Append-Only Message Log (zero UPDATEs on hot path!)
CREATE TABLE IF NOT EXISTS emt_stream_messages (
    stream_name            TEXT        NOT NULL,
    seq                    BIGINT      GENERATED ALWAYS AS IDENTITY,
    epoch_id               INT         NOT NULL DEFAULT 0, -- optional time/epoch bucket for DROP PARTITION
    subject                TEXT        NOT NULL,           -- always present (stream_id / routing_key / group_id / default stream_name)
    subject_seq            BIGINT      NULL,               -- populated ONLY when OCC (ExpectedLastSubjectSeq) is used
    transaction_id         XID8        NOT NULL DEFAULT pg_current_xact_id(),
    created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    deliver_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    message_id             TEXT        NOT NULL,
    message_kind           VARCHAR(1)  NOT NULL DEFAULT 'E',
    message_type           TEXT        NOT NULL,
    message_schema_version INT         NOT NULL DEFAULT 1,
    message_data           JSONB       NOT NULL,
    message_metadata       JSONB       NOT NULL DEFAULT '{}'::jsonb,
    PRIMARY KEY (stream_name, epoch_id, seq)
) PARTITION BY LIST (stream_name);

-- For gapless offset-based reads (Layer 2a) and idempotency/dedup
CREATE INDEX IF NOT EXISTS idx_emt_stream_messages_xid_seq
    ON emt_stream_messages (stream_name, transaction_id, seq);

-- Layer 1b: Lazy OCC Heads (ONLY touched when producer opts into ExpectedLastSeq / ExpectedLastSubjectSeq / ExpectedLastMsgId)
CREATE TABLE IF NOT EXISTS emt_stream_heads (
    stream_name   TEXT   NOT NULL,
    subject       TEXT   NOT NULL, -- '__stream__' for stream-wide ExpectedLastSeq, or actual subject for ExpectedLastSubjectSeq
    last_seq      BIGINT NOT NULL,
    last_msg_id   TEXT   NOT NULL,
    PRIMARY KEY (stream_name, subject)
) WITH (fillfactor = 80);

-- Layer 2b: Narrow Competing-Consumer Deliveries (~90 B/row, zero JSONB/TOAST)
CREATE TABLE IF NOT EXISTS emt_deliveries (
    stream_name     TEXT        NOT NULL,
    consumer_group  TEXT        NOT NULL DEFAULT 'default',
    epoch_id        INT         NOT NULL DEFAULT 0,
    seq             BIGINT      NOT NULL,
    subject         TEXT        NOT NULL,
    shard_id        SMALLINT    NOT NULL DEFAULT 0,
    visible_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    receive_count   INT         NOT NULL DEFAULT 0,
    lease_token     TEXT        NULL,
    PRIMARY KEY (stream_name, consumer_group, seq)
) PARTITION BY LIST (stream_name)
WITH (fillfactor = 80);

-- Standard unordered claim index (supports shard_id scatter to eliminate SKIP LOCKED head contention)
CREATE INDEX IF NOT EXISTS idx_emt_deliveries_ready
    ON emt_deliveries (stream_name, consumer_group, shard_id, visible_at, seq);

-- Per-subject FIFO head-of-line index
CREATE INDEX IF NOT EXISTS idx_emt_deliveries_fifo
    ON emt_deliveries (stream_name, consumer_group, subject, seq)
    INCLUDE (visible_at);

-- Layer 2a: Offset Consumers (Kafka / RabbitMQ Streams / NATS Ordered)
CREATE TABLE IF NOT EXISTS emt_consumer_offsets (
    stream_name                   TEXT        NOT NULL,
    consumer_group                TEXT        NOT NULL,
    shard_key                     TEXT        NOT NULL DEFAULT 'default',
    last_seq                      BIGINT      NOT NULL DEFAULT 0,
    last_processed_transaction_id XID8        NOT NULL DEFAULT '0'::xid8,
    owner_id                      TEXT        NULL,
    locked_until                  TIMESTAMPTZ NULL,
    updated_at                    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (stream_name, consumer_group, shard_key)
) WITH (fillfactor = 80);
```

#### PostgreSQL Pluggable Locking Claim Queries (All 1 RTT via Writable CTE!)

**Strategy 1 — Row Locks (`FOR UPDATE SKIP LOCKED`, Standard Unordered — default for PG/Lambda):**
```sql
WITH claimed AS (
    SELECT d.stream_name, d.consumer_group, d.seq
    FROM emt_deliveries d
    WHERE d.stream_name = $1
      AND d.consumer_group = $2
      AND d.shard_id = $3
      AND d.visible_at <= now()
    ORDER BY d.seq ASC
    LIMIT $4
    FOR UPDATE SKIP LOCKED
),
updated AS (
    UPDATE emt_deliveries d
    SET visible_at    = now() + make_interval(secs => $5),
        receive_count = d.receive_count + 1,
        lease_token   = $6
    FROM claimed c
    WHERE d.stream_name = c.stream_name
      AND d.consumer_group = c.consumer_group
      AND d.seq = c.seq
    RETURNING d.stream_name, d.epoch_id, d.seq, d.subject, d.receive_count, d.visible_at, d.lease_token
)
SELECT u.seq, u.subject, u.receive_count, u.visible_at, u.lease_token,
       m.message_id, m.message_kind, m.message_type, m.message_schema_version,
       m.message_data, m.message_metadata, m.created_at
FROM updated u
JOIN emt_stream_messages m
  ON m.stream_name = u.stream_name AND m.epoch_id = u.epoch_id AND m.seq = u.seq
ORDER BY u.seq ASC;
```

**Strategy 2 — Transaction Advisory Lock + Head-of-Line FIFO (`pg_try_advisory_xact_lock`, RDS Proxy safe):**
```sql
WITH subject_heads AS (
    SELECT DISTINCT ON (d.subject)
           d.stream_name, d.consumer_group, d.seq, d.subject, d.visible_at
    FROM emt_deliveries d
    WHERE d.stream_name = $1
      AND d.consumer_group = $2
    ORDER BY d.subject, d.seq ASC
),
eligible AS (
    SELECT h.stream_name, h.consumer_group, h.seq
    FROM subject_heads h
    WHERE h.visible_at <= now()
      AND pg_try_advisory_xact_lock(hashtext(h.stream_name || ':' || h.consumer_group), hashtext(h.subject))
    ORDER BY h.seq ASC
    LIMIT $3
),
updated AS (
    UPDATE emt_deliveries d
    SET visible_at    = now() + make_interval(secs => $4),
        receive_count = d.receive_count + 1,
        lease_token   = $5
    FROM eligible e
    WHERE d.stream_name = e.stream_name
      AND d.consumer_group = e.consumer_group
      AND d.seq = e.seq
      AND d.visible_at <= now()
    RETURNING d.stream_name, d.epoch_id, d.seq, d.subject, d.receive_count, d.visible_at, d.lease_token
)
SELECT u.*, m.message_id, m.message_kind, m.message_type, m.message_schema_version,
       m.message_data, m.message_metadata, m.created_at
FROM updated u
JOIN emt_stream_messages m
  ON m.stream_name = u.stream_name AND m.epoch_id = u.epoch_id AND m.seq = u.seq
ORDER BY u.seq ASC;
```

**Strategy 3 — Lease-Column Optimistic CAS (Zero Explicit Row/Advisory Locks — portable to proxies & SQLite):**
```sql
WITH candidates AS (
    SELECT stream_name, consumer_group, seq, lease_token AS prev_token
    FROM emt_deliveries
    WHERE stream_name = $1
      AND consumer_group = $2
      AND visible_at <= now()
    ORDER BY seq ASC
    LIMIT $3
),
updated AS (
    UPDATE emt_deliveries d
    SET visible_at    = now() + make_interval(secs => $4),
        receive_count = d.receive_count + 1,
        lease_token   = $5
    FROM candidates c
    WHERE d.stream_name = c.stream_name
      AND d.consumer_group = c.consumer_group
      AND d.seq = c.seq
      AND d.visible_at <= now()
      AND d.lease_token IS NOT DISTINCT FROM c.prev_token
    RETURNING d.stream_name, d.epoch_id, d.seq, d.subject, d.receive_count, d.visible_at, d.lease_token
)
SELECT u.*, m.message_id, m.message_kind, m.message_type, m.message_schema_version,
       m.message_data, m.message_metadata, m.created_at
FROM updated u
JOIN emt_stream_messages m
  ON m.stream_name = u.stream_name AND m.epoch_id = u.epoch_id AND m.seq = u.seq;
```

*(Note on `WorkQueue` single-RTT Ack + Optional Log Delete in PG:)*
```sql
WITH acked AS (
    DELETE FROM emt_deliveries
    WHERE stream_name = $1
      AND consumer_group = $2
      AND seq = ANY($3::bigint[])
      AND lease_token = $4
    RETURNING stream_name, epoch_id, seq
),
deleted_log AS (
    DELETE FROM emt_stream_messages m
    USING acked a
    WHERE $5::boolean = TRUE -- TRUE only when retention = 'work_queue' with immediate delete
      AND m.stream_name = a.stream_name
      AND m.epoch_id = a.epoch_id
      AND m.seq = a.seq
)
SELECT seq FROM acked;
```

---

## 3. SQLite Specifics (Inspecting `emmett-sqlite` & `@event-driven-io/dumbo`)

### 3.1 The Three `emmett-sqlite` Drivers & Their Real Capabilities

Inspecting `src/packages/emmett-sqlite/src/storage/` and `src/node_modules/@event-driven-io/dumbo/dist/cloudflare.{d.ts,js}` + `sqlite3.js` reveals **critical differences** across the three supported SQLite targets:

| Driver (`emmett-sqlite`) | Code Location | Transaction Mechanism in Dumbo | True Multi-Statement Atomicity | Platform Hard Limits | Concurrency & Wakeup Model |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`sqlite3`** | [sqlite3/index.ts](file:///home/oskar/repos/emmett/src/packages/emmett-sqlite/src/storage/sqlite3/index.ts) | `BEGIN IMMEDIATE TRANSACTION` ... `COMMIT`/`ROLLBACK`. Defaults: `journal_mode=WAL`, `synchronous=NORMAL`, `busy_timeout=5000`, `foreign_keys=true`, `temp_store=MEMORY`. | Full ACID across arbitrary JS calls inside `withTransaction`. | Local disk/OS limits; SQLite max 32,766 bound params (`SQLITE_MAX_VARIABLE_NUMBER`). | Single-writer file lock (WAL allows concurrent readers); polling with backoff (see [consumerLatency.results.md](file:///home/oskar/repos/emmett/src/packages/emmett-sqlite/src/storage/sqlite3/benchmarks/consumerLatency.results.md)). |
| **Cloudflare `d1`** | [d1/index.ts](file:///home/oskar/repos/emmett/src/packages/emmett-sqlite/src/storage/d1/index.ts) | **`capabilities.supportsTransactions = false`!** Sets `transactionOptions: { mode: 'session_based' }`, which opens a `D1DatabaseSession` (read-after-write replica bookmark), **NOT** an interactive SQL transaction! | **ONLY inside a single `execute.batchCommand([...])` call (`D1Database.batch`)!** Separate `execute.command()` calls inside `withTransaction` are independently auto-committed over HTTP! | **100 bound parameters per SQL statement**; **100 KB max SQL statement text**; **2 MB max row/string/BLOB**; **50 MB max query response**. | Stateless HTTP Workers; no persistent locks or `BEGIN IMMEDIATE` across requests; single primary serializes each statement/batch. |
| **Cloudflare `durableObject`** | [durableObject/index.ts](file:///home/oskar/repos/emmett/src/packages/emmett-sqlite/src/storage/durableObject/index.ts) | `capabilities.supportsTransactions = true` via `storage.transaction(...)` (atomic async transaction on local DO SQLite storage). | Full ACID inside `withTransaction` on the DO's local SQLite DB. | **100 bound parameters per SQL statement**; **100 KB max SQL statement text**; **8 MB max row/BLOB**; up to **10 GB** DB per DO (Paid). | **Single-threaded actor** (zero writer lock contention inside one DO!); native **Alarms API (`storage.setAlarm()`)** for push wakeups on next `MIN(visible_at)` (1 active alarm per DO at a time). |

### 3.2 Critical Cloudflare D1 Atomicity Trap (and Exact Fix!)

Look at [src/packages/emmett-sqlite/src/eventStore/schema/appendToStream.ts](file:///home/oskar/repos/emmett/src/packages/emmett-sqlite/src/eventStore/schema/appendToStream.ts#L241-L245):
- `appendToStreamRaw` achieves true atomicity on D1 by sending `[streamSQL, insertSQL]` in **one `execute.batchCommand([streamSQL, insertSQL], { assertChanges: true })`** call.
- **However**, `onBeforeCommit` (lines 136–140) runs **after** `appendToStreamRaw` resolves!
  - On `sqlite3` and `durableObject`, `onBeforeCommit` is still inside the open `BEGIN IMMEDIATE` / `storage.transaction(...)` — so an outbox `INSERT` inside `onBeforeCommit` IS atomic with `emt_messages`.
  - **On Cloudflare D1**, because `withTransaction` uses `mode: 'session_based'`, `appendToStreamRaw` has **already auto-committed** on D1 before `onBeforeCommit` runs! If the outbox `INSERT` fails or the Worker dies between the two HTTP calls, the event is stored in `emt_messages` with **no outbox message** — violating transactional outbox atomicity!
- **Concrete Fix for D1 Atomicity (and clean across all 3 SQLite drivers):**
  1. Allow event-store outbox hooks/extensions to contribute `SQL[]` statements into the **same `execute.batchCommand([streamSQL, insertSQL, ...outboxStatements], { assertChanges: true })`** call!
  2. **Linking Layer 1 (`emt_stream_messages`) to Layer 2 (`emt_deliveries`) inside a single `D1.batch([...])`:** Because SQLite has **no writable CTEs** (`WITH ins AS (INSERT ...) INSERT ...` is invalid in SQLite) and `D1.batch([...])` cannot pass `RETURNING seq` back to JS between statements in the batch, generate `message_id` in TypeScript before the batch (Emmett already does this in `appendToStream`!) and link via `json_each(?)`:
     ```sql
     -- Statement A in D1 batch (chunked to <= 8 rows or unpacked via json_each to stay under D1's 100-param limit!):
     INSERT INTO emt_stream_messages (
         stream_name, subject, deliver_at, message_id, message_kind,
         message_type, message_schema_version, message_data, message_metadata
     )
     SELECT
         json_extract(value, '$.streamName'),
         json_extract(value, '$.subject'),
         json_extract(value, '$.deliverAt'),
         json_extract(value, '$.messageId'),
         json_extract(value, '$.messageKind'),
         json_extract(value, '$.messageType'),
         json_extract(value, '$.messageSchemaVersion'),
         json_extract(value, '$.messageData'),
         json_extract(value, '$.messageMetadata')
     FROM json_each(?);  -- ONLY 1 bound parameter for any batch size (up to 2 MB D1 / 8 MB DO)!

     -- Statement B in the SAME D1 batch:
     INSERT INTO emt_deliveries (stream_name, consumer_group, seq, subject, visible_at)
     SELECT m.stream_name, ?, m.seq, m.subject, m.deliver_at
     FROM emt_stream_messages m
     WHERE m.stream_name = ?
       AND m.message_id IN (SELECT value FROM json_each(?));  -- ONLY 3 bound parameters!
     ```
  3. Notice the bonus win: using `json_each(?)` simultaneously solves **D1 & DO's 100-bound-parameter-per-statement limit** for batch enqueue, batch ack (`WHERE seq IN (SELECT value FROM json_each(?))`), and batch nack!

### 3.3 SQLite Storage Mechanics vs PostgreSQL

1. **`INTEGER PRIMARY KEY` (`rowid`) Reuse Trap vs `AUTOINCREMENT`:**
   - In [src/packages/emmett-sqlite/src/eventStore/schema/tables.ts](file:///home/oskar/repos/emmett/src/packages/emmett-sqlite/src/eventStore/schema/tables.ts#L39), `emt_messages.global_position` uses `INTEGER PRIMARY KEY` without `AUTOINCREMENT`. That is safe *only* because `emt_messages` never deletes rows.
   - **Critical trap for queues/streams with deletion (`work_queue` or `limits` retention):** Without `AUTOINCREMENT`, deleting the highest-`rowid` row (which happens every time a `work_queue` drains to 0 rows!) causes SQLite to **recycle that `rowid`** on the next insert. Recycled `seq` values corrupt monotonic consumer offsets (`last_seq`), break `DeliverByStartSequence` rewinding, and confuse deduplication/observability.
   - **Rule:** `emt_stream_messages.seq` on SQLite **MUST** be `INTEGER PRIMARY KEY AUTOINCREMENT`! The minor cost (1 extra `sqlite_sequence` B-tree update per insert transaction) is tiny compared to guaranteeing strictly monotonic, never-reused 64-bit offsets across empty drains and retention sweeps.
2. **Claiming Without `SKIP LOCKED`:**
   - SQLite has no `FOR UPDATE SKIP LOCKED`, no advisory locks, and no declarative partitioning.
   - Because SQLite serializes writes at the DB level (`BEGIN IMMEDIATE` on `sqlite3`, actor transaction on `durableObject`, primary serialization on `d1`), a single atomic `UPDATE ... RETURNING` (SQLite 3.35+) is 100% race-free for both **Standard** and **FIFO** queues!
   - **SQLite Standard Claim + Payload Fetch (2 statements in 1 `BEGIN IMMEDIATE` tx, or 1 `D1.batch`? Note: `UPDATE ... RETURNING` returns claimed `seq`s, or a `JOIN` in `SELECT` after `UPDATE ... SET lease_token = ?` fetches payloads cleanly with zero race because `lease_token` uniquely identifies this worker's claimed rows!):**
     ```sql
     -- Statement 1 (atomic claim via unique worker lease_token):
     UPDATE emt_deliveries
     SET visible_at    = ?,
         receive_count = receive_count + 1,
         lease_token   = ?
     WHERE (stream_name, consumer_group, seq) IN (
         SELECT stream_name, consumer_group, seq
         FROM emt_deliveries
         WHERE stream_name = ? AND consumer_group = ? AND visible_at <= ?
         ORDER BY seq ASC
         LIMIT ?
     );

     -- Statement 2 (in SAME tx or SAME D1.batch! Fetches claimed rows + payloads cleanly via unique lease_token):
     SELECT d.seq, d.subject, d.receive_count, d.visible_at, d.lease_token,
            m.message_id, m.message_kind, m.message_type, m.message_schema_version,
            m.message_data, m.message_metadata, m.created_at
     FROM emt_deliveries d
     JOIN emt_stream_messages m ON m.seq = d.seq
     WHERE d.stream_name = ? AND d.consumer_group = ? AND d.lease_token = ?
     ORDER BY d.seq ASC;
     ```
   - **SQLite Per-Subject FIFO Claim** (atomic single statement, zero advisory locks needed!):
     ```sql
     UPDATE emt_deliveries
     SET visible_at    = ?,
         receive_count = receive_count + 1,
         lease_token   = ?
     WHERE (stream_name, consumer_group, seq) IN (
         SELECT stream_name, consumer_group, seq
         FROM (
             SELECT stream_name, consumer_group, subject, seq, visible_at,
                    ROW_NUMBER() OVER (PARTITION BY subject ORDER BY seq ASC) AS rn
             FROM emt_deliveries
             WHERE stream_name = ? AND consumer_group = ?
         )
         WHERE rn = 1 AND visible_at <= ?
         ORDER BY seq ASC
         LIMIT ?
     );
     ```
     *(Because `ROW_NUMBER()` runs before filtering `visible_at <= ?`, if a subject's head message `rn = 1` has `visible_at > now`, that subject is cleanly skipped — enforcing strict head-of-line FIFO!)*
3. **Space Reclamation (`freelist`, `auto_vacuum = INCREMENTAL`, vs `VACUUM`):**
   - Deleting rows in SQLite places freed pages onto the internal **`freelist`**; the `.db` file does not shrink on disk, though subsequent `INSERT`s reuse freelist pages (meaning a steady-state WorkQueue stabilizes in size).
   - Running full `VACUUM` takes an exclusive lock and rewrites the entire database file — unacceptable for live production queues.
   - For bounded retention purges on local `sqlite3`:
     1. Run bounded batch deletes (`DELETE FROM emt_stream_messages WHERE seq IN (SELECT seq FROM emt_stream_messages WHERE stream_name = ? AND created_at < ? LIMIT 1000)`) so writer locks stay <10 ms.
     2. Recommend `PRAGMA auto_vacuum = INCREMENTAL` at DB initialization (note: Dumbo's `DEFAULT_SQLITE_PRAGMA_OPTIONS` does not currently set `auto_vacuum`, so enabling it on an existing DB requires one offline `VACUUM`) paired with periodic `PRAGMA incremental_vacuum(100)` during maintenance sweeps.
   - On Cloudflare D1 and Durable Objects, storage compaction is managed by Cloudflare; focus on bounded batch deletes to stay within Worker CPU/query time budgets.
4. **Durable Objects Special Advantage for Transactional Outbox:**
   - Inside a Durable Object, a single actor owns its SQLite database synchronously with zero cross-process write contention.
   - On enqueue inside the DO, schedule an alarm at the earliest pending `visible_at` (`const next = await storage.getAlarm(); if (!next || visibleAt < next) await storage.setAlarm(visibleAt);`). The DO's `alarm()` handler drains `emt_deliveries` and reschedules the alarm ONLY if messages remain — giving **zero idle polling cost** and native delayed-message + retry wakeup!

---

## 4. PostgreSQL Functions (PL/pgSQL) vs Plain Parameterized SQL

### 4.1 Current Usage in `emmett-postgresql` vs `emmett-sqlite`

Auditing `src/packages/emmett-postgresql/src/eventStore/schema/` shows heavy use of PL/pgSQL functions:
- `emt_append_to_stream` & `emt_append_to_stream_v_0_43_0` ([appendToStream.ts](file:///home/oskar/repos/emmett/src/packages/emmett-postgresql/src/eventStore/schema/appendToStream.ts))
- `store_processor_checkpoint` ([storeProcessorCheckpoint.ts](file:///home/oskar/repos/emmett/src/packages/emmett-postgresql/src/eventStore/schema/storeProcessorCheckpoint.ts))
- `emt_try_acquire_processor_lock`, `emt_release_processor_lock` ([processorsLocks.ts](file:///home/oskar/repos/emmett/src/packages/emmett-postgresql/src/eventStore/schema/processors/processorsLocks.ts))
- `emt_try_acquire_projection_lock` ([projectionsLocks.ts](file:///home/oskar/repos/emmett/src/packages/emmett-postgresql/src/eventStore/schema/projections/projectionsLocks.ts))
- `emt_sanitize_name`, `emt_add_table_partition`, `emt_add_partition` ([tables.ts](file:///home/oskar/repos/emmett/src/packages/emmett-postgresql/src/eventStore/schema/tables.ts))

Meanwhile, `src/packages/emmett-sqlite/src/eventStore/schema/` uses **100% plain parameterized SQL** (`appendToStream.ts`, `storeProcessorCheckpoint.ts`), because SQLite does not support stored functions (`supportsFunctions: false`).

**Three concrete friction points already visible in `emmett-postgresql`'s own migration history:**
1. **Signature evolution forces version-suffixed functions:** Changing `message_schema_version` from `text[]` to `int[]` and adding `timestamptz[]` in `0.43.0` forced creating a brand-new function name `emt_append_to_stream_v_0_43_0` while keeping the old `emt_append_to_stream` alive for blue-green compatibility.
2. **Logic changes require multi-release DB migrations:** Updating `store_processor_checkpoint` required a mixed-format fallback migration in `0.43.0` followed by a cleanup migration in `1.1.0` ([1_1_0.migration.ts](file:///home/oskar/repos/emmett/src/packages/emmett-postgresql/src/eventStore/schema/migrations/1_1_0/1_1_0.migration.ts)).
3. **Hidden session-state traps inside PL/pgSQL under RDS Proxy:** In [processorsLocks.ts](file:///home/oskar/repos/emmett/src/packages/emmett-postgresql/src/eventStore/schema/processors/processorsLocks.ts#L129), `emt_release_processor_lock` calls `PERFORM pg_advisory_unlock(p_lock_key)` (a **session-level** advisory lock function!) even though `emt_try_acquire_processor_lock` uses transaction-level `pg_try_advisory_xact_lock`. Official AWS RDS Proxy docs warn that RDS Proxy does not parse PL/pgSQL bodies for session-state side effects (so session-state leaks hide silently), whereas explicit `pg_advisory_lock`/`pg_advisory_unlock`, SQL `PREPARE`, `LISTEN`, and sequence manipulation (`nextval`/`setval`) pin connections ([AWS RDS Proxy PostgreSQL Pinning Docs](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-managing.html#rds-proxy-pinning)).

### 4.2 Side-by-Side Analysis for Queue/Stream Operations

| Dimension | PL/pgSQL Stored Functions | Plain Parameterized Single-CTE SQL |
| :--- | :--- | :--- |
| **Network RTT on AWS Lambda** | **1 RTT** for multi-step branching ops (e.g., conditional OCC insert/update + return status codes). | **Also 1 RTT** for `enqueue` (unconstrained), `claim` (Standard, FIFO, or CAS), `ack` (+ optional log delete), `nack`, `extend`, `dlq`, and `rewind` using PostgreSQL **Data-Modifying CTEs (`WITH ... INSERT/UPDATE/DELETE ... RETURNING`)**! Only complex OCC branching needs either 2 RTTs or a dedicated helper. |
| **Pluggable Locking & Strategies** | Every locking variant (`SKIP LOCKED` vs `xact_advisory` vs `lease_cas`) and claim mode (Standard vs FIFO vs Round-Robin) either multiplies DB functions or creates a giant branching PL/pgSQL monolith (bad query plans due to generic plan caching). | Each locking/claim strategy is a clean, focused SQL builder in TypeScript — PostgreSQL optimizes each exact query plan cleanly with zero dynamic SQL or giant `IF/ELSIF` branches. |
| **RDS Proxy Pinning & Safety** | Calling a function does **not** inherently pin RDS Proxy, **provided** the body touches zero session state (`SET`, temp tables, session advisory locks, `LISTEN`). However, RDS Proxy cannot inspect inside the body, making accidental state leaks silent. Also avoid explicit `nextval()`/`setval()` SQL calls (prefer `GENERATED ALWAYS AS IDENTITY` inside `INSERT`). | 100% transparent to RDS Proxy! Unnamed extended-protocol queries (default in Node `pg` / Dumbo) + `FOR UPDATE SKIP LOCKED` + `pg_try_advisory_xact_lock` + CAS updates cause **zero connection pinning**. |
| **Schema Versioning & Blue-Green Deploys** | High friction: changing arguments or return columns requires versioned function names (`_v_2`) and staged drop migrations. | **Zero DB migrations** to tweak claim SQL, backoff, locking strategies, or query hints — pure application deploy! |
| **Observability (`pg_stat_statements`)** | Aggregates under `SELECT emt_fn(...)` unless `pg_stat_statements.track = all` is configured. | Every operation (`enqueue`, `claim`, `ack`) appears directly in `pg_stat_statements` and `EXPLAIN ANALYZE` with exact latency and buffer stats. |
| **SQLite Parity** | PG-only; forces completely divergent logic between PG and SQLite. | High structural parity between PG (`WITH ... RETURNING`) and SQLite (`batchCommand` / `UPDATE ... RETURNING`). |

### 4.3 Concrete Recommendation on PG Functions

1. **Use plain parameterized single-CTE SQL for all hot-path operations** (`enqueue`, `claim`, `ack`, `nack`, `extendLease`, `moveToDeadLetter`, `redrive`, `commitOffset`, `rewindOffset`). You get the **exact same 1-RTT Lambda performance** as PL/pgSQL without blue-green function versioning pain, with cleaner query plans per locking strategy, full `pg_stat_statements` visibility, transparent RDS Proxy behavior, and clean parity with `emmett-sqlite`.
2. **Use small PL/pgSQL functions strictly where PostgreSQL requires procedural DDL or dynamic SQL:**
   - Partition & epoch lifecycle helpers (`emt_ensure_stream_partition`, `emt_create_epoch_partition`, `emt_drop_expired_epoch_partitions`) where PG requires `EXECUTE format('CREATE TABLE ... PARTITION OF ...')`.
   - *Optional future optimization:* Only if profiling shows NATS-style OCC appends (`expectedLastSubjectSeq` / `expectedLastSeq`) need 1 RTT instead of 2 inside a transaction, add a single small OCC append function later — never block v1 or pollute non-OCC enqueue/claim/ack paths with PL/pgSQL.

---

## 5. Concrete Summary of Architectural Recommendations

1. **Adopt Foundation Y1 (Append-Only `emt_stream_messages` + Narrow `emt_deliveries` + `emt_consumer_offsets` + Lazy `emt_stream_heads` + `emt_dead_letters`):**
   - Delivers v1 **serverless transactional outbox** with maximum Lambda parallelism (`SKIP LOCKED` + `shard_id` bucketing on narrow ~90 B delivery rows), zero `pg_snapshot_xmin()` stalls, and isolated vacuum footprint.
   - Keeps `emt_stream_messages` strictly append-only so **NATS-style retention policies (`work_queue` / `limits` / `interest`), Kafka-style offset rewinding, RabbitMQ exchanges/bindings routing, and optional per-subject OCC (`ExpectedLastSubjectSeq`)** plug in cleanly on the exact same tables.
2. **Always include `subject` (never null):** Defaults to `stream_name` when unscoped, holds `stream_id` for event-store outbox messages, and serves uniformly as RabbitMQ `routing_key`, SQS `group_id`, NATS `subject`, and Kafka partition/entity key.
3. **Pluggable locking in TypeScript over plain single-CTE SQL:** Support `row_locks` (`FOR UPDATE SKIP LOCKED`), `xact_advisory` (`pg_try_advisory_xact_lock` for FIFO head-of-line), and `lease_cas` (zero explicit locks, ideal for strict proxies and SQLite). Keep PL/pgSQL strictly for PG partition DDL helpers.
4. **Design for all 3 `emmett-sqlite` drivers from day one:**
   - Use `seq INTEGER PRIMARY KEY AUTOINCREMENT` on SQLite to prevent `rowid` reuse after empty drains.
   - Use `json_each(?)` for batch enqueue/ack/nack to stay under **Cloudflare D1 & Durable Objects' 100 bound-parameter limit**.
   - **Pack event-store outbox inserts into `appendToStreamRaw`'s `execute.batchCommand([...])`** so transactional outbox is genuinely ACID on Cloudflare D1 (not just `sqlite3` and `durableObject`), and leverage Durable Objects' `setAlarm()` for zero-polling outbox draining.
