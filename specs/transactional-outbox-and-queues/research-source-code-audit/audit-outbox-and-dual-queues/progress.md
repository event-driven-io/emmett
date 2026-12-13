# Audit Progress: Outbox & Dual PG/SQLite Queue Engines

Target repositories:
- [x] `solid-queue` (`rails/solid_queue`, branch `main`)
- [x] `wolverine` (`JasperFx/wolverine`, branch `main`)
- [x] `watermill-sql` (`ThreeDotsLabs/watermill-sql`, branch `master`)
- [x] `liteque` (`karakeep-app/liteque`, branch `main`)
- [x] Cross-tool matrix & comparison to Oskar's PR #332 + Emmett PG/SQLite requirements

## Log
- Initialized audit workspace and inventoried downloaded source files.
- Audited `rails/solid_queue` (schema, ready/claimed/blocked executions, semaphore, job, README).
- Audited `JasperFx/wolverine` (`serverless_with_outbox_decisions.md`, PG schema tables, PG queue transport + fence + listener + sender + ordering column, `PostgresqlMessageStore`, RDBMS incoming/outgoing/batch/settings, SQLite durability & transport docs).
- Audited `ThreeDotsLabs/watermill-sql` (PG offset vs queue schema/offsets adapters, subscriber, publisher, delayed requeuer; verified no SQLite adapter exists in repo).
- Audited `karakeep-app/liteque` (schema, Drizzle migrations `0000` & `0004`, `src/queue.ts`, README).
- Cross-referenced findings against Oskar's PR #332 (`research-pr332-outbox-poc/findings.md`) and Emmett PG/SQLite/RDS Proxy/D1 requirements (`architecture-analysis.md`).
- Wrote complete evidence-backed report to `findings.md`.
