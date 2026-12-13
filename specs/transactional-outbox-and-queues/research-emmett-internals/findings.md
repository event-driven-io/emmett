# Emmett Internals Research Findings

This document summarizes Emmett's current event store schemas, partitioning, concurrency, consumer/processor pipelines, commit hooks, inline projections, and core messaging abstractions across all five packages (`emmett-postgresql`, `emmett-sqlite`, `emmett-mongodb`, `emmett-esdb`, and `emmett`), with concrete implications for designing transactional outbox and queue capabilities.

---

## 1. `emmett-postgresql`

### 1.1 Schema: Tables, Sequences, Indexes, and SQL Functions

All event store tables live in the configured `databaseSchemaName` (default `public`) and are installed via `eventStoreSchemaSQL` (`src/packages/emmett-postgresql/src/eventStore/schema/eventStoreSchemaSQL.ts:33-62`). Note that there is no `emt_subscriptions` table; processor checkpoints and locks live in `emt_processors`, and projection metadata/lifecycle live in `emt_projections` (only the legacy helper symbol `storeSubscriptionCheckpointSQLFor` retains the old name).

#### Sequence and Tables (`src/packages/emmett-postgresql/src/eventStore/schema/tables.ts:20-101`)

```sql
CREATE SEQUENCE IF NOT EXISTS emt_global_message_position;

CREATE TABLE IF NOT EXISTS emt_streams (
    stream_id         TEXT        NOT NULL,
    stream_position   BIGINT      NOT NULL,
    partition         TEXT        NOT NULL DEFAULT 'emt:default',
    stream_type       TEXT        NOT NULL,
    stream_metadata   JSONB       NOT NULL,
    is_archived       BOOLEAN     NOT NULL DEFAULT FALSE,
    PRIMARY KEY (stream_id, partition, is_archived)
) PARTITION BY LIST (partition);

CREATE UNIQUE INDEX IF NOT EXISTS idx_streams_unique
ON emt_streams(stream_id, partition, is_archived)
INCLUDE (stream_position);

CREATE TABLE IF NOT EXISTS emt_messages (
    stream_position        BIGINT       NOT NULL,
    global_position        BIGINT       DEFAULT nextval('emt_global_message_position'::regclass),
    transaction_id         XID8         NOT NULL,
    created                TIMESTAMPTZ  NOT NULL DEFAULT now(),
    message_schema_version INT          NOT NULL,
    is_archived            BOOLEAN      NOT NULL DEFAULT FALSE,
    message_kind           VARCHAR(1)   NOT NULL DEFAULT 'E',
    stream_id              TEXT         NOT NULL,
    partition              TEXT         NOT NULL DEFAULT 'emt:default',
    message_id             TEXT         NOT NULL,
    message_type           TEXT         NOT NULL,
    message_data           JSONB        NOT NULL,
    message_metadata       JSONB        NOT NULL,
    PRIMARY KEY (stream_id, stream_position, partition, is_archived)
) PARTITION BY LIST (partition);

CREATE INDEX IF NOT EXISTS idx_messages_transaction_id_global_position
ON emt_messages(transaction_id, global_position);

CREATE TABLE IF NOT EXISTS emt_processors (
    last_processed_transaction_id XID8        NOT NULL,
    version                       INT         NOT NULL DEFAULT 1,
    processor_id                  TEXT        NOT NULL,
    partition                     TEXT        NOT NULL DEFAULT 'emt:default',
    status                        TEXT        NOT NULL DEFAULT 'stopped',
    last_processed_checkpoint     TEXT        NOT NULL,
    processor_instance_id         TEXT        DEFAULT 'emt:unknown',
    created_at                    TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_updated                  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (processor_id, partition, version)
) PARTITION BY LIST (partition);

CREATE TABLE IF NOT EXISTS emt_projections (
    version       INT         NOT NULL DEFAULT 1,
    type          VARCHAR(1)  NOT NULL,
    name          TEXT        NOT NULL,
    partition     TEXT        NOT NULL DEFAULT 'emt:default',
    kind          TEXT        NOT NULL,
    status        TEXT        NOT NULL,
    definition    JSONB       NOT NULL DEFAULT '{}'::jsonb,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_updated  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (name, partition, version)
) PARTITION BY LIST (partition);
```

#### Registered PL/pgSQL Functions (`eventStoreSchemaSQL.ts:48-60`)

| Function | File & Lines | Role |
|---|---|---|
| `emt_sanitize_name(input_name)` | `schema/tables.ts:103-112` | Replaces `[^a-zA-Z0-9_]` with `_` for partition table names. |
| `emt_add_table_partition(tableName, partition_name)` | `schema/tables.ts:116-152` | Creates a `LIST (is_archived)` sub-partitioned child table plus `_active` (`FALSE`) and `_archived` (`TRUE`) leaf partitions. |
| `emt_add_partition(partition_name)` | `schema/tables.ts:156-179` | Adds partitions across all 4 tables (`emt_messages`, `emt_streams` with `is_archived` sub-partitions; `emt_processors`, `emt_projections` flat). |
| `emt_append_to_stream(...)` | `schema/appendToStream.ts:48-177` | Legacy append function (`text[]` schema versions, no explicit timestamps). |
| `emt_append_to_stream_v_0_43_0(...)` | `schema/appendToStream.ts:48-193` | Active append function (`int[]` schema versions, `timestamptz[]` timestamps). |
| `store_processor_checkpoint(...)` | `schema/storeProcessorCheckpoint.ts:12-135` | CAS checkpoint upsert into `emt_processors`; returns `0` (`IGNORED`), `1` (success), `2` (`MISMATCH`), `3` (`CURRENT_AHEAD`). |
| `emt_try_acquire_processor_lock(...)` | `schema/processors/processorsLocks.ts:13-87` | Acquires processor ownership in `emt_processors` (and marks `emt_projections.status = 'async_processing'` when applicable). |
| `emt_release_processor_lock(...)` | `schema/processors/processorsLocks.ts:91-136` | Marks processor `'stopped'`, resets `processor_instance_id = 'emt:unknown'`, restores projection `'active'`, calls `pg_advisory_unlock`. |
| `emt_try_acquire_projection_lock(...)` | `schema/projections/projectionsLocks.ts:6-36` | Takes shared transaction advisory lock + checks `emt_projections.status = 'active'` for inline projections. |
| `emt_register_projection`, `emt_activate_projection`, `emt_deactivate_projection` | `schema/projections/registerProjection.ts:6-129` | Projection registry and status management guarded by `pg_try_advisory_xact_lock`. |

### 1.2 Partitioning, Archival, and Deletion Semantics

- **Partition keys and tags** (`schema/typing.ts:6-15`, `schema/tables.ts:27-181`): All four tables are partitioned `BY LIST (partition)`. `emt_messages` and `emt_streams` are two-level partitioned: `partition` -> `is_archived` (`_active` for `FALSE`, `_archived` for `TRUE`). `emt_processors` and `emt_projections` have single-level `partition` children.
- **Default and global tags**: `defaultTag = 'emt:default'`, `globalTag = 'global'`, `unknownTag = 'emt:unknown'`. During schema setup, `addDefaultPartitionSQLFor` executes `SELECT emt_add_partition('emt:default')` (`tables.ts:371-372`). Note a minor SQL-default mismatch: `emt_append_to_stream*` declares `v_partition text DEFAULT emt_sanitize_name('default_partition')` (`appendToStream.ts:68`), which works only because TypeScript callers (`appentToStreamRaw`, line 438) always explicitly pass `options?.partition ?? defaultTag` (`'emt:default'`).
- **Adding partitions**: There is no high-level TypeScript helper on `PostgresEventStore` to register new partitions; callers invoke `SELECT emt_add_partition('<name>')` directly (e.g., `postgreSQLEventStoreConsumer.handling.int.spec.ts:1633`). `tables.ts:183-369` also exports legacy SQL strings (`add_module`, `add_tenant`, `add_module_for_all_tenants`, `add_tenant_for_all_modules`) referencing `globalTag` and `pg_partman`, but none of them are installed by `eventStoreSchemaSQL`.
- **`is_archived` and deletion**: Every read, append, existence check, count, and consumer query hardcodes `is_archived = FALSE` (`appendToStream.ts:91,102,119`, `readStream.ts:68,143`, `readMessagesBatch.ts:113`, `readLastMessageCheckpoint.ts:22`, `countMessagesBetween.ts:26`, `streamExists.ts:21`). Emmett never executes `DELETE` on `emt_messages` or `emt_streams`, and provides no archive API yet. The only destructive operation is `eventStore.schema.dangerous.truncate(...)` (`postgreSQLEventStore.ts:609-637`, `schema/truncateTables.ts:12-30`), which executes `TRUNCATE TABLE emt_streams, emt_messages, emt_processors, emt_projections CASCADE` and optionally `ALTER SEQUENCE emt_global_message_position RESTART WITH 1`.

### 1.3 `appendToStream` and `emt_append_to_stream_v_0_43_0`

- **Transaction and ordering mechanics** (`schema/appendToStream.ts:48-165`, `242-369`): `appendToStream` runs inside `connection.withTransaction(...)`. Inside `emt_append_to_stream_v_0_43_0`:
  - `v_transaction_id := pg_current_xact_id()` assigns the 64-bit `XID8` transaction ID (line 83).
  - Optimistic concurrency on `emt_streams`: `NULL` (`NO_CONCURRENCY_CHECK`) reads current `stream_position` (default `0`); `-1` (`STREAM_EXISTS`) updates existing row returning `stream_position`; `0` (`STREAM_DOES_NOT_EXIST`) inserts a new row (concurrent conflict raises `UniqueConstraintError`, caught at line 362); positive `N` updates `WHERE stream_position = N` and checks `row_count`.
  - Messages are bulk-inserted via `unnest(...)` with `stream_position = row_number() OVER () + v_expected_stream_position`, `global_position` defaulted from `nextval('emt_global_message_position')`, and `created = COALESCE(ev.message_timestamp, now())`.
  - Returns `(success, next_stream_position, global_positions bigint[], transaction_id xid8)`.
- **`message_kind` mapping** (`appendToStream.ts:276, 431`, `readMessagesBatch.ts:173`, `readStream.ts:100`): On write, `e.kind === 'Event' ? 'E' : 'C'`; on read, `row.message_kind === 'C' ? 'Command' : 'Event'`. The column is `VARCHAR(1) NOT NULL DEFAULT 'E'` with no `CHECK` constraint, so new kinds would require updating the binary `'E'/'C'` ternary mapping in TypeScript.
- **Composite checkpoint & snapshot visibility** (`readMessagesBatch.ts:33-59, 109-117`): Because `nextval` is non-transactional, transactions can commit out of `global_position` order. Emmett prevents skipped messages by storing `transaction_id` (`XID8`), formatting checkpoints as zero-padded 20-digit pairs `${txId}:${globalPos}`, ordering batches by `ORDER BY transaction_id, global_position`, and filtering `AND transaction_id < pg_snapshot_xmin(pg_current_snapshot())`.

### 1.4 Consumer, Processors, Locking, Transactions, Retries, and Filtering

- **Polling and batching**: `postgreSQLMessageSource` (`consumers/messageSource/postgreSQLMessageSource.ts:19-100`) wraps core `pollingMessageSource` with defaults `batchSize = 100`, `pullingFrequencyInMs = 50`, and exponential idle backoff (`initialInMs = 50`, `multiplier = 2`, `maxInMs = 250`). `postgreSQLEventStoreConsumer` (`consumers/postgreSQLEventStoreConsumer.ts:295-302`) maps `stopWhen.noMessagesLeft` to core `until: { noMessagesLeft: true }` and chunks yielded messages via `FusionStreams.chunk({ size: batchSize, deadlineInMs: batchDeadlineInMs ?? 50 })`.
- **Checkpointing**: `postgreSQLCheckpointer` (`consumers/postgreSQLProcessor.ts:210-247`) reads from and writes to `emt_processors` via `store_processor_checkpoint` using optimistic CAS (`p_check_position`). A `0n` placeholder row created by lock acquisition is treated as `null` checkpoint on read (`postgreSQLProcessor.ts:221-229`) and replaced on first store (`storeProcessorCheckpoint.ts:103-115`).
- **Locking model** (`schema/processors/processorsLocks.ts:13-136`, `projections/locks/postgreSQLProcessorLock.ts:46-126`, `tryAcquireProcessorLock.ts:35-70`):
  - Every PostgreSQL processor automatically gets a `postgreSQLProcessorLock` (default `lockTimeoutSeconds = 300`, `acquisitionPolicy = { type: 'fail' }`). Lock key is `hashText(`${partition}:${processorId}:${version}`)` (or projection lock key for projectors).
  - `emt_try_acquire_processor_lock` takes a **transaction-scoped** advisory lock (`pg_try_advisory_xact_lock(p_lock_key)`) only to serialize the upsert into `emt_processors`, where it claims lease ownership (`processor_instance_id`, `status = 'running'`, `last_updated = clock_timestamp()`). Another instance can take over if `status = 'stopped'`, `processor_instance_id = 'emt:unknown'`, or `last_updated < clock_timestamp() - interval '<timeout> seconds'`.
  - Subtle implementation note: because `pg_try_advisory_xact_lock` releases when the `start()` transaction commits (and `emt_release_processor_lock` calls session-level `pg_advisory_unlock`), long-lived exclusivity across batches relies on the `emt_processors` row lease (`last_updated` is refreshed on every `store_processor_checkpoint`, though not heartbeated while idle), and `postgreSQLProcessorLock` caches `let acquired = false` in memory.
- **Transaction boundaries**: `postgreSQLProcessingScope` (`consumers/postgreSQLProcessor.ts:312-414`) wraps each processor's `attemptBatch` (both `eachBatch`/`eachMessage` AND `checkpointer.store`) inside a single `pool.withTransaction(...)`. When using the same pool as the consumer, `context.session.messageStore` is bound to that transaction via `consumerMessageStore.withSession(..., { transaction: pgTransaction })` (lines 391-395). Therefore, SQL projection writes, newly appended stream messages, and the checkpoint update in `emt_processors` commit or roll back atomically! If the handler returns an error or throws, `pool.withTransaction` rolls back (`!MessageProcessor.result.isError(result)`).
- **Retry policy**: Uses core `reactor` batch retries (`DefaultMessageHandlerRetryOptions`: `retries: 3`, `minTimeout: 100`, `factor: 1.5`, `shouldRetryError: isTransientError`), reloading the checkpoint between attempts outside the rolled-back transaction (`processors.ts:1188-1233`). Consumer read errors use `DefaultConsumerReadRetryOptions` (`forever: true`, `minTimeout: 100`, `maxTimeout: 10_000`, `factor: 1.5`, `randomize: true`, `shouldRetryError: isTransientError`).
- **Inline projections vs async processors**:
  - Inline projections execute inside `appendToStream`'s transaction via `beforeCommitHook` (`postgreSQLEventStore.ts:555-579`, `projections/postgreSQLProjection.ts:128-221`). For named projections, `tryAcquireProjectionLock` calls `emt_try_acquire_projection_lock`, which acquires a **shared** transaction advisory lock (`pg_try_advisory_xact_lock_shared`) and verifies `emt_projections.status = 'active'`. If refused (e.g. during async rebuild), `onInlineProjectionRefused` controls `'skip'` (default) vs `'fail'`.
  - Async projectors (`postgreSQLProjector`) run in a consumer, set `emt_projections.status = 'async_processing'` when acquiring the processor lock, and restore `'active'` on release.
- **Filtering capabilities**: `readMessagesBatchSQL` (`schema/readMessagesBatch.ts:85-118`) filters in SQL **only** by `partition`, `is_archived = FALSE`, `transaction_id < pg_snapshot_xmin(pg_current_snapshot())`, and `(transaction_id, global_position)` bounds. There is **no** SQL-level filtering by `stream_id`, `stream_type`, `message_type`, or `message_kind`. Event-type filtering (`canHandle`) happens in memory inside core `reactor` (`processors.ts:1031-1033`) after fetching the batch. Also note `postgreSQLEventStoreConsumer` does not expose or forward a `partition` option to `postgreSQLMessageSource` (it reads `defaultTag` unless a custom `source` is injected).

### 1.5 Hooks and Multi-Stream Sessions

- `PostgresEventStoreOptions.hooks` (`postgreSQLEventStore.ts:259-283`) supports `onBeforeSchemaCreated`, `onAfterSchemaCreated`, and `onBeforeCommit`.
- `onBeforeCommit(events, { connection, transaction })` runs **inside** `appendToStream`'s transaction after `emt_append_to_stream_v_0_43_0` and inline projections, right before commit (`appendToStream.ts:343-347`, `postgreSQLEventStore.ts:555-578`). Despite its JSDoc saying "BEFORE events were stored", in code it runs *after* events are inserted (so `streamPosition`, `globalPosition`, `transactionId` are populated) and *before* the transaction commits.
- There is **no** `onAfterCommit` hook on `PostgresEventStoreOptions`.
- `withSession` (`postgreSQLEventStore.ts:96-112, 839-898`) supports `{ connection }`, `{ transaction: PgTransaction }`, and `{ transaction: true }` (opens one transaction across multiple `appendToStream` calls to different streams—critical for atomic multi-stream or stream+outbox writes).

---

## 2. `emmett-sqlite`

### 2.1 Schema (`src/packages/emmett-sqlite/src/eventStore/schema/tables.ts:14-75`)

```sql
CREATE TABLE IF NOT EXISTS emt_streams (
    stream_id         TEXT      NOT NULL,
    stream_position   BIGINT    NOT NULL DEFAULT 0,
    partition         TEXT      NOT NULL DEFAULT 'global',
    stream_type       TEXT      NOT NULL,
    stream_metadata   JSONB     NOT NULL,
    is_archived       BOOLEAN   NOT NULL DEFAULT FALSE,
    PRIMARY KEY (stream_id, partition, is_archived),
    UNIQUE (stream_id, partition, is_archived)
);

CREATE TABLE IF NOT EXISTS emt_messages (
    stream_id              TEXT      NOT NULL,
    stream_position        BIGINT    NOT NULL,
    partition              TEXT      NOT NULL DEFAULT 'global',
    message_kind           CHAR(1)   NOT NULL DEFAULT 'E',
    message_data           JSONB     NOT NULL,
    message_metadata       JSONB     NOT NULL,
    message_type           TEXT      NOT NULL,
    message_id             TEXT      NOT NULL,
    is_archived            BOOLEAN   NOT NULL DEFAULT FALSE,
    global_position        INTEGER   PRIMARY KEY,
    created                DATETIME  DEFAULT CURRENT_TIMESTAMP,
    message_schema_version INTEGER   NOT NULL DEFAULT 1,
    UNIQUE (stream_id, stream_position, partition, is_archived)
);

CREATE TABLE IF NOT EXISTS emt_processors (
    processor_id               TEXT     NOT NULL,
    version                    INTEGER  NOT NULL DEFAULT 1,
    partition                  TEXT     NOT NULL DEFAULT 'global',
    status                     TEXT     NOT NULL DEFAULT 'stopped',
    last_processed_checkpoint  TEXT     NOT NULL,
    processor_instance_id      TEXT     DEFAULT 'emt:unknown',
    PRIMARY KEY (processor_id, partition, version)
);

CREATE TABLE IF NOT EXISTS emt_projections (
    name        TEXT     NOT NULL,
    version     INTEGER  NOT NULL DEFAULT 1,
    partition   TEXT     NOT NULL DEFAULT 'global',
    type        CHAR(1)  NOT NULL,
    kind        TEXT     NOT NULL,
    status      TEXT     NOT NULL,
    definition  JSONB    NOT NULL DEFAULT '{}',
    PRIMARY KEY (name, partition, version)
);
```

Key differences from PostgreSQL:
- No table partitioning (SQLite does not support declarative table partitioning); `partition` is a plain column (note DDL defaults to `'global'`, whereas TypeScript code inserts/queries `defaultTag = 'emt:default'`).
- No `transaction_id` column: SQLite serializes writes, so `global_position INTEGER PRIMARY KEY` (rowid) is strictly monotonic in commit order and serves directly as the checkpoint (`bigIntProcessorCheckpoint`).
- `emt_processors` has no `created_at`, `last_updated`, or `last_processed_transaction_id` columns, and no stored procedures.
- `appendToStream` (`schema/appendToStream.ts:176-326`) executes a `SELECT` for current stream version, then `execute.batchCommand([streamSQL, insertSQL], { assertChanges: true })` inside `connection.withTransaction(...)`. `message_kind` maps `Event -> 'E'`, else `'C'` (line 305).

### 2.2 Concurrency Model and Drivers

`emmett-sqlite` supports three Dumbo-backed drivers:
- `sqlite3EventStoreDriver` (`storage/sqlite3/index.ts`): Local file or `:memory:` SQLite. Dumbo (`@event-driven-io/dumbo/dist/sqlite3.cjs:3114-3618`) enables `PRAGMA journal_mode = WAL` and `PRAGMA busy_timeout = 5000` by default, and splits access into a **reader pool** (`{ readonly: true }`) and a **serialized single-writer pool** (`withWriterConnection`). Nested transactions (`allowNestedTransactions: true`) are enabled. `SQLiteEventStore.appendToStream` explicitly acquires `{ readonly: false }` (`SQLiteEventStore.ts:552`), while `sqliteMessageSource` uses `{ readonly: true }` for checkpoint/count queries (`sqliteMessageSource.ts:22,57,99`).
- `d1EventStoreDriver` (`storage/d1/index.ts`): Cloudflare D1 with `transactionOptions: { allowNestedTransactions: true, mode: 'session_based' }`.
- `durableObjectEventStoreDriver` (`storage/durableObject/index.ts`): Cloudflare Durable Object SQLite storage (single-threaded actor model).

### 2.3 Consumer, Processors, Hooks, and Inline Projections

- **Consumer & message source**: `sqliteMessageSource` (`consumers/messageSource/sqliteMessageSource.ts`) uses `pollingMessageSource` (`batchSize = 100`, `pullingFrequencyInMs = 50`, backoff). `readMessagesBatch` filters only by `partition`, `is_archived = FALSE`, and `global_position` bounds.
- **Processors & transactions**: `sqliteProcessingScope` (`consumers/sqliteProcessor.ts:190-294`) wraps each batch handler + `sqliteCheckpointer.store` in a single `pool.withTransaction(...)`, binding `context.session.messageStore` via `withSession(..., { transaction })`. On retry, the transaction rolls back and releases the single-writer lock between attempts (verified by `sqliteProcessor.transactions.int.spec.ts:468`).
- **No distributed processor lock**: `setupSqliteReactor` (`consumers/sqliteProcessor.ts:330-380`) does **not** configure a `ProcessorLock`; concurrent multi-process consumers rely only on `storeProcessorCheckpoint`'s CAS (`WHERE last_processed_checkpoint = checkPosition`).
- **Hooks & inline projections**: `SQLiteEventStoreOptions.hooks` (`SQLiteEventStore.ts:195-219`) provides `onBeforeSchemaCreated`, `onAfterSchemaCreated`, and `onBeforeCommit(messages, { connection, transaction })` (no `onAfterCommit`). Inline projections run inside `appendToStream`'s transaction before `onBeforeCommit` (`SQLiteEventStore.ts:524-549`) without advisory/table projection locks. `withSession` supports `{ connection }`, `{ transaction }`, and `{ transaction: true }`.

---

## 3. `emmett-mongodb`

### 3.1 Schema and Collections

- **Document-per-stream model** (`mongoDBEventStore.ts:90-104`): Each stream is stored as a single BSON document (`EventStream`) with a unique index on `{ streamName: 1 }` (`storage/mongoDBEventStoreStorage.ts:149`):
  ```ts
  {
    streamName: string, // "<streamType>:<streamId>"
    messages: ReadEvent[], // embedded array of recorded messages
    metadata: { streamId, streamType, streamPosition: bigint, createdAt, updatedAt },
    projections: Record<string, MongoDBReadModel>, // inline projections embedded in same doc
  }
  ```
- **Collection layouts** (`storage/mongoDBEventStoreStorage.ts:9-78`):
  - `COLLECTION_PER_STREAM_TYPE` (default): `emt:${streamType}`
  - `SINGLE_COLLECTION`: `emt:streams` (or custom `collectionName`)
  - `CUSTOM`: caller-supplied `collectionFor(streamType)`
- **Processor checkpoints** (`consumers/types.ts:2`, `consumers/mongoDBCheckpointer.ts:42-150`): Stored in the `emt:processors` collection as `{ processorId, partitionId, lastProcessedCheckpoint, version }`, updated with filter `{ processorId, partitionId, lastProcessedCheckpoint: lastStoredCheckpoint }` and `{ upsert: true }`.

### 3.2 Transaction Support, Change Streams, Hooks, and Inline Projections

- **No multi-document transactions in current store**: `MongoDBEventStore` does **not** implement `EventStoreSessionFactory` (`withSession`) and does **not** create or accept a MongoDB `ClientSession`. `appendToStream` (`mongoDBEventStore.ts:470-602`) performs `collection.findOne(...)` followed by a single-document atomic `collection.updateOne({ streamName, 'metadata.streamPosition': currentStreamVersion }, updates, { useBigInt64: true, upsert: true })`.
- **Inline projections**: `mongoDBInlineProjection` (`projections/mongoDBInlineProjection.ts:98-142`) mutates `updates.$set['projections.<name>']` inside that exact `updateOne` call—giving single-document atomicity for single-stream inline projections without requiring replica-set transactions.
- **Hooks**: `MongoDBEventStoreOptions` extends `DefaultEventStoreOptions<MongoDBEventStore>` (`mongoDBEventStore.ts:202`), so it supports **only** `hooks.onAfterCommit` (invoked via `tryPublishMessagesAfterCommit` after `updateOne`, lines 582-588). There is **no** `onBeforeCommit` hook.
- **Consumer and Change Streams**: `mongoDBMessageSource` (`consumers/messageSource/mongoDBMessageSource.ts`, `mongoDBSubscription.ts`) wraps `subscriptionMessageSource` over a database-wide `db.watch` change stream with `$match: { 'ns.coll': { $regex: /^emt:/, $ne: 'emt:processors' }, $or: [{ operationType: 'insert' }, { operationType: 'update' }] }` (`mongoDBSubscription.ts:187-206`).
  - Requires a **replica set** (or sharded cluster) and **MongoDB >= 5** (`fullDocument: 'whenAvailable'` on v6+, `'updateLookup'` on v5; `mongoDBSubscription.ts:148-178`).
  - Checkpoints encode `${resumeToken._data}:${paddedMessageIndex}` (`emt:chkpt:mongodb:<hex>:<20-digit-index>`) (`mongoDBCheckpoint.ts:14-28`). Starting from `'BEGINNING'` passes `startAtOperationTime: Timestamp(946684800, 0)` (year 2000), which is strictly **bounded by oplog retention** (`mongoDBSubscription.ts:209-222`).
  - `mongoDBProcessingScope` (`consumers/mongoDBProcessor.ts:197-221`) does **not** start a transaction; handler writes and `emt:processors` checkpoint updates are separate non-atomic operations. There is **no** distributed processor lock.

### 3.3 Why Transactional Outbox Is Harder (or How It Can Work) in MongoDB

1. **Separate outbox collection**: Writing an `EventStream` update and an `emt:outbox` insert atomically requires **multi-document ACID transactions (`ClientSession.withTransaction`)**, which MongoDB only supports on **replica sets / sharded clusters** (never standalone instances), and requires threading `ClientSession` into `appendToStream` / `withSession` (which `emmett-mongodb` does not yet have).
2. **Embedded outbox inside stream document**: Achieves single-document atomicity even on standalone MongoDB (just like `projections`), but is constrained by MongoDB's **16 MB BSON document size limit**, requires scanning/indexing across per-stream-type collections (`emt:*`) to poll pending outbox items, and causes write amplification when removing delivered entries.
3. **Change Streams as log-tailing outbox**: On a replica set, Change Streams already tail the oplog atomically with stream writes—eliminating a separate outbox table for pure event publishing—but they are limited by **oplog retention**, lack native delayed delivery / dead-letter / competing-consumer leasing, and `emmett-mongodb` processors lack transactional checkpointing unless upgraded to `ClientSession` transactions.

---

## 4. `emmett-esdb` (EventStoreDB / KurrentDB)

### 4.1 Current Implementation

- **Store (`src/packages/emmett-esdb/src/eventStore/eventstoreDBEventStore.ts`)**: Thin wrapper around `@eventstore/db-client` (`EventStoreDBClient`). `appendToStream` (lines 305-374) appends `jsonEvent` payloads to a single stream with optimistic concurrency (`NO_STREAM`, `STREAM_EXISTS`, `ANY`, or revision `bigint`), storing `kind` and `schemaVersion` inside `event.metadata`. Returns `commit` position as `lastEventGlobalPosition`.
- **Missing hooks/sessions/inline projections**: No `onBeforeCommit`, no `onAfterCommit`, no inline projections, no `withSession`, and no distributed processor lock.
- **Consumer & checkpoints**:
  - `eventStoreDBMessageSource` (`consumers/messageSource/eventStoreDBMessageSource.ts`, `esdbSubscription.ts`) uses catch-up subscriptions: `client.subscribeToAll` (with `filter: excludeSystemEvents()` hardcoded after `from.options`, `esdbSubscription.ts:54-58`) or `client.subscribeToStream(from.stream, ...)`.
  - `eventStoreDBCheckpointer` (`consumers/eventStoreDBCheckpointer.ts:68-170`) persists checkpoints as `$EmmettProcessorCheckpointStored` events in dedicated streams named `checkpoint_<processorId>` (or `checkpoint_<processorId>:<partition>`). Before the first append, it calls `client.setStreamMetadata(streamName, { maxCount: 1 }, { expectedRevision: ANY })` so ESDB scavenging retains only the latest checkpoint, and uses optimistic concurrency (`expectedRevision`) on subsequent writes.
  - `eventStoreDBEventStoreConsumer` defaults `projectorFactory` to `inMemoryProjector` (`eventStoreDBEventStoreConsumer.ts:182`). `eventStoreDBProcessingScope` (`eventStoreDBProcessor.ts:83-115`) provides no transaction wrapper.

### 4.2 Why Transactional Outbox with Separate Storage Is Impossible & Native Mechanisms

- **No cross-store or multi-stream transactions**: EventStoreDB/KurrentDB is a dedicated append-only event log whose atomic write boundary is a **single stream append** (even `setStreamMetadata` + `appendToStream` on the same stream are non-transactional, as noted in `eventStoreDBCheckpointer.ts:143-144`). It does not support multi-stream transactions or distributed 2PC transactions with an external SQL/NoSQL database. Therefore, atomically writing domain events to ESDB and outbox rows to an external database is fundamentally impossible.
- **Native ESDB/KurrentDB mechanisms** (available in `@eventstore/db-client`, though only partially wrapped by `emmett-esdb` today):
  - **The event store itself is the outbox for events**: Catch-up subscriptions on `$all` (with server-side stream-prefix / event-type filters) or category streams (`$ce-<category>`) already provide durable, ordered log-tailing without an extra outbox table.
  - **Streams as bounded queues + scavenging**: Stream metadata (`$maxAge`, `$maxCount`, `$tb` truncate-before) combined with server-side scavenging (already used by `eventStoreDBCheckpointer` with `{ maxCount: 1 }`) enables ephemeral/bounded command or outbox streams without unbounded growth.
  - **Persistent Subscriptions**: Native competing-consumer groups (`subscribeToPersistentSubscriptionToStream` / `ToAll`) with server-side checkpoints, `ack`/`nack`, retry counts, and parked (dead-letter) message streams.
  - **Server-side Projections**: Built-in `$by_category`, `$by_event_type`, `$streams`, and custom JS projections that link (`linkTo`) or emit events into dedicated outbox/routing streams asynchronously on the server.

---

## 5. `emmett` Core

### 5.1 `messageBus` (`src/packages/emmett/src/messageBus/index.ts:14-152`)

Core defines clean, transport-agnostic interfaces plus a minimal in-memory implementation:
- `CommandSender` (`send<CommandType>(command): Promise<void>`)
- `EventsPublisher` (`publish<EventType>(event): Promise<void>`)
- `ScheduleOptions = { afterInMs: number } | { at: Date }`
- `MessageScheduler<CommandOrEvent>` (`schedule(message, when?: ScheduleOptions): void` — synchronous/void!)
- `CommandBus extends CommandSender, MessageScheduler<Command>`
- `EventBus extends EventsPublisher, MessageScheduler<Event>`
- `MessageBus extends CommandBus, EventBus`
- `CommandProcessor` (`handle(handler, ...commandTypes): void` — enforces single handler per command type)
- `EventSubscription` (`subscribe(handler, ...eventTypes): void` — allows multiple handlers per event type)
- `ScheduledMessage = { message: Message; options?: ScheduleOptions }` and `ScheduledMessageProcessor` (`dequeue(): ScheduledMessage[]`)
- `getInMemoryMessageBus()`: Dispatches `send`/`publish` directly in-process (sequential `await` loop, throws if no command handler registered), and `schedule` simply appends to an in-memory array drained manually by `dequeue()` (no persistence, no timer/clock execution, no retries, no concurrency control).

### 5.2 `afterCommit` and `forwardToMessageBus`

- `src/packages/emmett/src/eventStore/afterCommit/afterEventStoreCommitHandler.ts:16-106`:
  - Defines `AfterEventStoreCommitHandler<Store, HandlerContext>` and `BeforeEventStoreCommitHandler<Store, HandlerContext>`.
  - `tryPublishMessagesAfterCommit(...)`: Runs `onAfterCommit` inside an observability span (`emmett.event_store.hooks.on_after_commit`), logs any error, and **swallows the failure** (`.catch(() => false)`). As documented in `DefaultEventStoreOptions` (`eventStore/eventStore.ts:283-308`), `onAfterCommit` is strictly best-effort: no atomicity with commit, no retry on crash, and possible reordering under concurrent traffic.
- `src/packages/emmett/src/eventStore/afterCommit/forwardToMessageBus.ts:6-18`:
  - `forwardToMessageBus(eventPublisher)` returns an `AfterEventStoreCommitHandler` that sequentially calls `await eventPublisher.publish(message)` for each committed event.
- **Adoption gap**: Only `InMemoryEventStore` and `MongoDBEventStore` wire `hooks.onAfterCommit`. `PostgresEventStore` and `SQLiteEventStore` wire `hooks.onBeforeCommit` (transactional!) instead, and `EventStoreDBEventStore` wires neither.

### 5.3 Consumer, Processor, Reactor, Projector, and Workflow Abstractions

- **Message sources** (`src/packages/emmett/src/consumers/messageSources/`):
  - `MessageSource<MessageType, Metadata>` (`messageSource.ts:54-92`): `read({ from, batchSize, signal, tracePoll })`, `readLastMessageCheckpoint()`, optional `countMessagesBetween(after, upTo)`, `name`, `partition`, `close()`. Yields `RecordedMessage | MessageSourceCaughtUp`.
  - `pollingMessageSource` (`pollingMessageSource.ts:76-143`): Pull loop with `batchSize` (default 100), `pullingFrequencyInMs` (default 50ms), exponential idle backoff (`2x` up to `250ms`), yielding `MessageSourceCaughtUp` when `!areMessagesLeft`.
  - `subscriptionMessageSource`: Wraps push/streaming async iterables (used by MongoDB and ESDB).
- **Consumer** (`src/packages/emmett/src/consumers/consumers.ts:219-748`):
  - Resolves earliest start position across registered processors (`ConsumerStartPositions.resolve`), reads via `readWithRetry` (`DefaultConsumerReadRetryOptions`: infinite transient retries with jittered exponential backoff up to 10s), chunks via `FusionStreams.chunk({ size, deadlineInMs })`, and fans out each batch concurrently (`Promise.allSettled`) to all active processors.
  - Supports `until: { noMessagesLeft?: boolean; caughtUp?: boolean }`, `whenStarted()`, `whenProcessed(checkpoint)`, `whenCaughtUp()`, `processorDefaults.retry`, and lag observability gauges.
  - **Architectural note**: Core `consumer` is strictly **checkpoint-cursor / pub-sub** (every registered processor reads the same ordered stream and tracks its own checkpoint; there is no competing-consumer claim/ack/nack/visibility-timeout queue abstraction yet).
- **Processors (`reactor`, `projector`, `workflowProcessor`)** (`src/packages/emmett/src/processors/processors.ts:606-1524`, `src/packages/emmett/src/workflows/workflowProcessor.ts`):
  - `reactor` is the base `MessageProcessor` implementation: manages `init`/`start`/`close`, optional `ProcessorLock` (`LockAcquisitionPolicy`: `'fail' | 'skip' | 'retry'`), `Checkpointer` (`read`/`store`), in-memory `canHandle` filtering + upcasting, `stopAfter`, `eachMessage` or `eachBatch`, returning `void | { type: 'ACK' | 'SKIP' | 'STOP' }`.
  - Runs handler + `checkpointer.store` inside `processingScope` (enabling atomic transactions on PG/SQLite), with `asyncRetry` (`DefaultMessageHandlerRetryOptions`: `retries: 3, minTimeout: 100, factor: 1.5, shouldRetryError: isTransientError`) reloading the checkpoint on retry.
  - `projector` (`processors.ts:1461-1524`) is a thin wrapper around `reactor` setting `type: 'projector'`, `canHandle: projection.canHandle`, optional `truncateOnStart`, and `eachBatch` invoking `projection.handle`.
  - `workflowProcessor` (`workflows/workflowProcessor.ts`) is a `reactor` specialization for stateful input/output workflows (`inputs: { commands, events }`, `outputs: { commands, events }`, `separateInputInboxFromProcessing`, `useCausationIdForIdempotencyCheck`, appending outputs via `context.session.messageStore`).
  - `ProjectionDefinition`, `ProjectionRegistration<'inline' | 'async'>`, and `handleInlineProjections` (`projections/index.ts`, `eventStore/projections/handleInlineProjections.ts`) unify inline and async projection definitions.

### 5.4 `Message`, `Event`, `Command`, and `MessageKind`

- **`Event`** (`src/packages/emmett/src/typing/event.ts:20-36`): `{ type, data, metadata?, schemaVersion?, readonly kind?: 'Event' }`.
- **`Command`** (`src/packages/emmett/src/typing/command.ts:8-25, 91`): `{ type, data, metadata?: DefaultCommandMetadata | CommandMetaData, schemaVersion?, readonly kind?: 'Command' }` where `DefaultCommandMetadata = { now: Date }`.
- **`Message`** (`src/packages/emmett/src/typing/message.ts:17-35, 85-106`): Union `Command | Event` (`AnyMessage = AnyEvent | AnyCommand`).
- **Kind typing**: There is **no** standalone exported `MessageKind` type; instead `MessageKindOf<T extends Message> = T['kind']` (`'Event' | 'Command' | undefined`). Both `PreparedMessageToAppend` (`prepareMessagesToAppend.ts:31,103`) and `RecordedMessage` (`message.ts:90`) resolve `kind: NonNullable<MessageKindOf<Message>>` (`'Event' | 'Command'`), defaulting to `'Event'` when omitted.
- **Metadata**: `CommonRecordedMessageMetadata` (`message.ts:96-106`) carries `messageId`, `streamPosition`, `streamName`, `checkpoint?`, `correlationId?`, `causationId?`, `traceId?`, `spanId?`, `timestamp?`; `WithGlobalPosition` adds `globalPosition: string`.

---

## 6. Cross-Store Comparison for Transactional Outbox & Queues

| Capability | PostgreSQL | SQLite | MongoDB | EventStoreDB | InMemory |
|---|---|---|---|---|---|
| **Multi-statement / multi-stream ACID tx (`withSession`)** | Yes (`connection`, `transaction`, `transaction: true`) | Yes (`connection`, `transaction`, `transaction: true`; single-writer WAL / D1 session / DO) | No (`updateOne` single-doc only; multi-doc requires replica set + `ClientSession`) | No (single-stream append only) | No |
| **Transactional `onBeforeCommit` hook** | Yes (inside append tx, after insert) | Yes (inside append tx, after insert) | No | No | No |
| **Best-effort `onAfterCommit` hook** | No | No | Yes | No | Yes |
| **Atomic processor handler + checkpoint tx** | Yes (`pool.withTransaction`) | Yes (`pool.withTransaction`) | No | No | N/A |
| **Distributed processor lock** | Yes (advisory xact lock + `emt_processors` row lease, 300s timeout) | No (single-writer lock + checkpoint CAS only) | No (checkpoint CAS only) | No (stream revision CAS only) | No |
| **Consumer transport** | Polling (`XID8` + `global_position`, `pg_snapshot_xmin`) | Polling (`global_position` rowid) | Change Streams (replica set, oplog-bounded) | Catch-up subscription (`$all` or stream) | In-memory queue |
| **Server-side message filtering** | `partition` + `is_archived` only | `partition` + `is_archived` only | `ns.coll` regex (`^emt:`) | `$all` `excludeSystemEvents()` or single stream | None |
| **Message retention / deletion** | None (`is_archived` unused, `TRUNCATE` only) | None (`TRUNCATE` only) | None | Native `$maxAge`/`$maxCount`/scavenge (used for checkpoints) | In-memory |
