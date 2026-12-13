# Research Progress: PostgreSQL Transactional Outbox, Message Queues & Multi-Store Feasibility

## Milestones
- [x] Initialize research workspace
- [x] Research Phase 1: Existing Tools & Implementations (Wolverine, pgbus, pg-boss, pgmq, Graphile Worker, River, MassTransit, PGQ/PgQue, Hatchet)
- [x] Research Phase 2: PostgreSQL Internals (XID/MVCC/xid8, Subtransactions/MultiXact, VACUUM/bloat/HOT/WAL, Partitioning/DROP TABLE vs DELETE, Emmett `emt_messages` schema inspection)
- [x] Research Phase 3: Lock Contention (`FOR UPDATE SKIP LOCKED`), Concurrency, AWS Lambda/PgBouncer & SQS/SNS Semantics (FIFO MessageGroupId, DLQ, Fan-out)
- [x] Research Phase 4: Multi-Store Feasibility (SQLite, MongoDB, EventStoreDB / KurrentDB)
- [x] Synthesize evidence-backed `findings.md` and report back

## Activity Log
- Completed Phase 1 survey of Wolverine, pgbus, pg-boss (v10/v11), pgmq, Graphile Worker, River, MassTransit, PGQ/PgQue, and Hatchet.
- Completed Phase 2 & 3 deep-dives into PostgreSQL XID wraparound, 64-subxid `SubtransSLRU`, `MultiXact` contention, `xid8`/`pg_snapshot_xmin` gaps, MVCC bloat/HOT/`fillfactor`/WAL amplification across 4 storage architectures (grounded in Emmett's actual `emt_messages`/`emt_streams` schema), `FOR UPDATE SKIP LOCKED` O(N) degradation, AWS Lambda + PgBouncer transaction pooling, FIFO `MessageGroupId` race conditions & patterns, visibility timeouts/lease fencing/DLQ, and SNS fan-out on write vs read.
- Completed Phase 4 multi-store feasibility analysis for SQLite (WAL/`BEGIN IMMEDIATE`/`UPDATE ... RETURNING`), MongoDB (replica-set ACID, `findOneAndUpdate` + TTL vs Change Streams), and EventStoreDB/KurrentDB (Persistent Subscriptions, `Pinned` FIFO, Parked DLQ, `$maxAge`/`$maxCount` + Scavenging).
- Wrote final `findings.md` at `/home/oskar/repos/emmett/specs/transactional-outbox-and-queues/research-pg-queues-outbox/findings.md`.
