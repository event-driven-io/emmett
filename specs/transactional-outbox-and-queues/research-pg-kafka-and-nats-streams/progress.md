# Research Progress: Unified Stream + Queue + Kafka-Clone Foundations (PostgreSQL & SQLite)

## Status: Completed

### Tasks
- [x] Research PostgreSQL Kafka clones & log/queue engines (`pg_kafka`, `Kafgres`, `pg_broker`, `Tansu`, `Sequin`, `PGQ`/Skytools, `Watermill SQL`)
- [x] Research NATS JetStream architectural model (Streams, Subjects, Retention Policies `Limits`/`WorkQueue`/`Interest`, Optimistic Concurrency `ExpectedLastSeq`/`ExpectedLastSubjectSeq`/`ExpectedLastMsgId`, Consumers & Rewind)
- [x] Research RabbitMQ Streams vs Classic/Quorum Queues & Exchanges, plus Kafka Share Groups (KIP-932: SPSO/SPEO + acquisition lock state machine)
- [x] Inspect `src/packages/emmett-sqlite/` (`sqlite3`, `d1`, `durableObject`), `dumbo` Cloudflare/SQLite drivers, and `src/packages/emmett-postgresql/src/eventStore/schema/`
- [x] Verify AWS RDS Proxy official PostgreSQL pinning rules (PL/pgSQL functions, advisory locks, prepared statements, sequences)
- [x] Analyze SQLite storage/concurrency mechanics (`BEGIN IMMEDIATE`, `rowid` reuse trap vs `AUTOINCREMENT`, `freelist` / `incremental_vacuum`, Cloudflare D1 `session_based` atomicity & 100-param limit, Durable Objects Alarms API)
- [x] Analyze Foundation X (single mutable table) vs Foundation Y1 (append-only log + narrow delivery table) vs Foundation Y2 (append-only log + KIP-932 `[SPSO, SPEO]` window) with concrete SQL sketches
- [x] Analyze PL/pgSQL functions vs plain parameterized single-CTE SQL (Lambda RTT, RDS Proxy, blue-green migrations, `pg_stat_statements`, SQLite parity)
- [x] Write concrete, evidence-backed `findings.md`

## Output
- [findings.md](/home/oskar/repos/emmett/specs/transactional-outbox-and-queues/research-pg-kafka-and-nats-streams/findings.md)
