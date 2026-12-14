# Review: connection pooler tests (R2)

Reviewed: the working tree diff for PgBouncer and connection-pooler tests (`pgBouncerContainer.ts`, `pgBouncerContainer.e2e.spec.ts`, `emmett-testcontainers/src/postgresql/index.ts`, `emmett-testcontainers/README.md`, `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts`). Earlier reviews of this change: `20261214T130000_connection_pooler_review.md`.

## Step

Checked: `20261214T130000_connection_pooler_review.md`, `git status`, `git diff`, `pgBouncerContainer.ts`, `pgBouncerContainer.e2e.spec.ts`, `emmett-testcontainers/src/postgresql/index.ts`, `emmett-testcontainers/README.md`, `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts`, and sibling lock/consumer/reset specs.

### Step-1. Live checkpoint-reset test never asserts that the stalled batch's SQL write was rolled back

Quote: `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts:735, 773-775, 820-856`.
Consequence: Stalled batch wrote `${processorId}-3` to `test_pooler_projections` without asserting the table rolled back and the checkpoint stayed at `checkpoint1`.
Belongs to: implementation
Resolution: fixed

### Step-2. Idle lock-renewal and takeover test uses a poll-count sleep proxy and races `consumerOne`'s 333ms renewal timer against `consumerTwo`'s takeover

Quote: `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts:401-413, 452-467`.
Consequence: Poll-count wait decoupled from `emt_processors.last_updated`, and shared `clock` allowed `consumerOne` renewal to race `consumerTwo` takeover.
Belongs to: implementation
Resolution: fixed

### Step-3. Transaction-multiplexing test lacks a concurrent warmup barrier before asserting `rotatedPids.size === poolSize`

Quote: `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts:1060-1095`.
Consequence: Lazy PgBouncer backend creation could serve all 4 clients on 1 backend if staggered, causing `rotatedPids.size === poolSize` to flake.
Belongs to: implementation
Resolution: fixed

### Step-4. `pgBouncerContainer.e2e.spec.ts` never connects through PgBouncer, and `emmett-testcontainers` omits validation tests and README docs for the new export

Quote: `pgBouncerContainer.e2e.spec.ts:15-35`, `pgBouncerContainer.ts:70-84`, `emmett-testcontainers/README.md:233-248`.
Consequence: Container e2e spec never executed queries through PgBouncer, `validateDatabases` was untested, and `README.md` omitted `getPgBouncerStartedContainer`.
Belongs to: implementation
Resolution: fixed

### Step-5. `withSession` test claims to cover rolling back nested savepoints but never triggers a savepoint rollback

Quote: `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts:266-305`.
Consequence: Never caught a failed inner append (`ROLLBACK TO SAVEPOINT`) while continuing and committing the outer `withSession` transaction.
Belongs to: implementation
Resolution: fixed

## Standards

Checked: `AGENTS.md`, `20261214T130000_connection_pooler_review.md`, `git status`, `git diff`, `pgBouncerContainer.ts`, `pgBouncerContainer.e2e.spec.ts`, `emmett-testcontainers/src/postgresql/index.ts`, `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts`, and sibling specs.

### Standards-1. Idle lock renewal test uses an unrelated polling counter as a disguised wall-clock sleep instead of observing renewal

Quote: `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts:402-421, 452-458`, `AGENTS.md`.
Consequence: Disguised sleep raced the 333ms renewal timer instead of observing `emt_processors.last_updated`.
Belongs to: implementation
Resolution: fixed

### Standards-2. Checkpoint-reset test writes projection rows and claims rollback in its name, but never asserts the projection table was rolled back

Quote: `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts:735, 773-779, 820-856`.
Consequence: Unasserted dead projection insert could not detect failed rollback.
Belongs to: implementation
Resolution: fixed

### Standards-3. Backend-rotation assertion depends on uncoordinated `Promise.all` timing to open `poolSize` PgBouncer backends

Quote: `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts:1069-1096`.
Consequence: Uncoordinated `Promise.all` could leave only 1 backend open before checking round-robin rotation.
Belongs to: implementation
Resolution: fixed

### Standards-4. Multi-processor test claims "independent checkpoints" in its name without reading or asserting checkpoints

Quote: `postgreSQLEventStoreConsumer.connectionPooler.e2e.spec.ts:952, 995-1006`, `AGENTS.md`.
Consequence: Named behavior (`independent checkpoints`) was never read or asserted via `readProcessorCheckpoint`.
Belongs to: implementation
Resolution: fixed

Review: clean
