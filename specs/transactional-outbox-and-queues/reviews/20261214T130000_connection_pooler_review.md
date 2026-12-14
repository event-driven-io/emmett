# Review: connection pooler tests

Reviewed: the uncommitted working tree diff for PgBouncer and RDS Proxy-like connection-pooler tests (`pgBouncerContainer.ts`, `emmett-testcontainers/src/postgresql/index.ts`, `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts`). Earlier reviews of this change: None.

## Step

Checked: `git status`, `git diff`, `src/packages/emmett-testcontainers/src/postgresql/pgBouncerContainer.ts`, `src/packages/emmett-testcontainers/src/postgresql/index.ts`, `src/packages/emmett-postgresql/src/eventStore/consumers/postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts`, sibling lock/consumer/rebuild specs, `emmett-testcontainers` sibling containers, and `specs/transactional-outbox-and-queues/research-emmett-rds-proxy-and-rebuilding/findings.md`.

### Step-1. `observedPids.size <= poolSize` checks do not prove transaction multiplexing or backend swapping

Quote: `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts:180-193` (2 pools queried sequentially against `poolSize = 2`) and `:449-475, 522` (ephemeral pools closed before next opens).
Consequence: With at most 1–2 clients queried sequentially against `poolSize = 2`, `observedPids.size <= 2` passes even on direct PostgreSQL or in `session` mode. It never tests `N > poolSize` simultaneous open clients sharing `<= poolSize` backends or a client swapping backend PIDs between transactions.
Belongs to: implementation
Resolution: open

### Step-2. PgBouncer LIFO default (`server_round_robin = 0`) masks backend-swapping bugs

Quote: `pgBouncerContainer.ts:85-97` omits `server_round_robin = 1`.
Consequence: PgBouncer defaults to LIFO, returning the same backend PID on consecutive sequential transactions and hiding session-bound regressions.
Belongs to: implementation
Resolution: open

### Step-3. Pinning-hygiene test checks session-local views on only one of two pooled backends and omits session GUC state

Quote: `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts:587-607`.
Consequence: `pg_prepared_statements` and `pg_listening_channels()` are session-local; one query on a `poolSize = 2` pool inspects only 1 backend. Session-level GUC mutations (`SET`/`set_config`) are not checked, and the test's inline projection and reactor perform no SQL writes.
Belongs to: implementation
Resolution: open

### Step-4. Idle lock renewal and RDS Proxy ephemeral tests only invoke low-level lock helpers, not real consumers

Quote: `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts:219-256` and `:418-524`.
Consequence: Both tests would still pass if `MessageProcessor` background renewal, default `postgreSQLEventStoreConsumer` lock wiring, idle takeover stop, or serverless `stopWhen: { noMessagesLeft: true }` consumers broke behind PgBouncer.
Belongs to: implementation
Resolution: open

### Step-5. `TAKEN_OVER` consumer test bypasses default lock wiring and has a shallow checkpoint assertion

Quote: `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts:303-333, 366-370`.
Consequence: Passing custom `lock: { lock }` bypasses `postgreSQLProcessor.ts`'s default lock wiring, and asserting `lastProcessedCheckpoint !== null` passes even if the stale consumer overwrites or regresses the new owner's checkpoint.
Belongs to: implementation
Resolution: open

### Step-6. Critical PostgreSQL consumer, projection, schema, and Step 2 behaviors are missing from connection-pooler coverage

Quote: `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts` vs `findings.md` and `plan.md` Steps 1–2.
Consequence: Two real running consumers competing with default locks and handover, live idle renewal and takeover stop on real consumers, inline SQL projection + `rebuildPostgreSQLProjections` contention, custom `databaseSchemaName` isolation without `search_path`, Step 2 `Checkpointer.reset` live rollback/replay, and Emmett's own default pool creation (`connectionString` without pre-built `pool`) are all untested behind PgBouncer.
Belongs to: implementation
Resolution: open

### Step-7. `StartedPostgreSQLWithPgBouncer.stop()` can leak the PostgreSQL container and Docker network on partial stop failure

Quote: `pgBouncerContainer.ts:202-206`.
Consequence: If `pgBouncerContainer.stop()` throws, `postgresContainer.stop()` and `network.stop()` are skipped, leaking both resources.
Belongs to: implementation
Resolution: open

### Step-8. Public `@event-driven-io/emmett-testcontainers/postgresql` exports break sibling container conventions and expand public API unnecessarily

Quote: `emmett-testcontainers/src/postgresql/index.ts:1` and `pgBouncerContainer.ts:13-47, 100-124`.
Consequence: Exposes 7 new symbols on a published package with different naming/defaults from `postgreSQLContainer.ts`, duplicates `new PostgreSqlContainer('postgres:18.1')`, lacks input validation, and has no package spec or README docs.
Belongs to: implementation
Resolution: open

## Standards

Checked: `AGENTS.md`, `git status`, `git diff`, `pgBouncerContainer.ts`, `emmett-testcontainers/src/postgresql/index.ts`, `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts`, and sibling test and container files.

### Standards-1. Bolted-on public export in `emmett-testcontainers` instead of an internal test helper (and duplicated PostgreSQL container setup)

Quote: `emmett-testcontainers/src/postgresql/index.ts:1`, `pgBouncerContainer.ts:92, 100-124`, `AGENTS.md` ("Prefer simple, easily removable code over premature abstractions").
Consequence: Promotes a single-caller test harness into published public API and duplicates `getPostgreSQLContainer`'s default PostgreSQL version.
Belongs to: implementation
Resolution: open

### Standards-2. Unisolated teardown in `startPostgreSQLWithPgBouncer().stop()` can leak containers and networks

Quote: `pgBouncerContainer.ts:202-206`.
Consequence: Partial stop failure leaks the PostgreSQL container and Docker network.
Belongs to: implementation
Resolution: open

### Standards-3. Monolithic multi-behavior tests mix PgBouncer harness verification with feature assertions

Quote: `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts:173-217, 418-524`, `AGENTS.md` ("Keep each test focused on one behavior or cohesive scenario").
Consequence: Harness config checks and multiple unrelated features are fused into 100-line tests.
Belongs to: implementation
Resolution: open

### Standards-4. Operations under test are invoked inside assertion calls instead of separating Arrange/Act/Assert

Quote: `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts:240-255`.
Consequence: Mutating calls (`tryAcquire`, `renew`) buried inside `assertTrue`/`assertFalse` blur Act and Assert boundaries.
Belongs to: implementation
Resolution: open

### Standards-5. Oversimplified checkpoint assertion in the stale-owner fencing test cannot detect checkpoint overwrites and races consumer B's commit

Quote: `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts:326-370`.
Consequence: `lastProcessedCheckpoint !== null` is true even on `0:0` or overwrite, and resolving inside `eachMessage` races consumer B's checkpoint commit.
Belongs to: implementation
Resolution: open

### Standards-6. Session-pinning check only inspects one arbitrary pooled backend connection

Quote: `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts:587-595`.
Consequence: Single query on `poolSize = 2` misses state leaked onto the other pooled backend.
Belongs to: implementation
Resolution: open

### Standards-7. Implementation-jargon and misleading test names (`replica`, `idle lock`, `TAKEN_OVER`, `RDS Proxy-like`)

Quote: `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts:121-122, 219, 258, 376, 418, 526`, `AGENTS.md` ("Use simple, direct.straighforward language (STE English)" and "Name tests after observable behavior from the usage perspective").
Consequence: Collides with PostgreSQL read replicas, misstates manual `renew` calls as idle renewal, and leaks internal reason tokens into test names.
Belongs to: implementation
Resolution: open

### Standards-8. Missing `try...finally` cleanup and `consumer.close()` calls risk hanging tests on failure

Quote: `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts:335-352, 582-610`.
Consequence: Failed assertions skip `consumer.stop()`/`close()` and hang Vitest.
Belongs to: implementation
Resolution: open

### Standards-9. Redundant boilerplate bypasses built-in consumer lock wiring and repeats connection-string/PID queries

Quote: `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts:294-301, 319-325, 537-570, 183-188, 450-472`.
Consequence: Bypasses `setupPostgreSQLReactor` default lock wiring and adds avoidable boilerplate.
Belongs to: implementation
Resolution: open

Review: findingsLeft
