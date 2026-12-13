# Audit Progress: Kafka-on-DB & Append-Only Log Engines

- [x] `pg-broker` (`justusepostgres/pg_broker`, branch `main`) — Audited README, OMB benchmark docs (`2026-11-02`, `2026-11-03`, `benchmarks/omb/README.md` 10k–100k msg/s trials), profiling SQL (`profile-write.sql`, `profile-retention.sql`, `profile-toast.sql`), and migrations (`0.1.5--0.1.6.sql`, `0.1.6--0.1.7.sql`).
- [x] `tansu` (`tansu-io/tansu` / `nisshi-io/solace-nisshi`, branch `main`) — Audited README, OMB benchmark notes, consumer-groups docs, shared DDL (`020-topic.sql`..`040-watermark.sql`), SQLite `lite.rs`, `freelist_count.sql`, and `policy_compact_compaction.sql`.
- [x] `pgq` (`pgq/pgq`, branch `master`) — Audited `structure/tables.sql`, `insert_event.sql`, `next_batch.sql`, `finish_batch.sql`, `maint_rotate_tables.sql`, and `batch_event_tables.sql`.
- [x] `kafgres` (`RayElg/kafgres`, branch `main`) — Audited `README.md` and repository tree.
- [x] `sequin` (`sequinstream/sequin`, branch `main`) — Audited `README.md` and repository tree.
- [x] Final synthesis & `findings.md` — Written to `audit-kafka-on-db-and-logs/findings.md`.
