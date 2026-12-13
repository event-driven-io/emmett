# PostgreSQL & SQLite Queue Engines Source Audit — Progress

## Scope
Auditing 4 production queue engines from downloaded primary sources:
1. `pgmq` (`pgmq/pgmq`, branch `main`)
2. `pg-boss` (`timgit/pg-boss`, branch `master`)
3. `graphile-worker` (`graphile/worker`, branch `main`)
4. `river` (`riverqueue/river`, branch `master` — PostgreSQL & SQLite drivers)

## Status
- [x] `pgmq` — audited (`pgmq-extension/sql/pgmq.sql`, `pgmq-extension/README.md`)
- [x] `pg-boss` — audited (`src/plans.ts`, `src/boss.ts`, `src/manager.ts`, `README.md`)
- [x] `graphile-worker` — audited (`sql/000001.sql`, `sql/000011.sql`–`000017.sql`, `src/sql/completeJobs.ts`)
- [x] `river` (PostgreSQL + SQLite) — audited (`riverpgxv5` & `riversqlite` migrations + `dbsqlc` SQL)
- [x] Cross-engine synthesis & Emmett comparison (`findings.md`) — complete

## Deliverables
- `findings.md` — full primary-source audit with exact GitHub URLs, local paths/line numbers, DDL/index/hot-path SQL analysis, FIFO/concurrency/uniqueness mechanisms, documented performance tricks/pitfalls, and concrete Emmett comparison.
