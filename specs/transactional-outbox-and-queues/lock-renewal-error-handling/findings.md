# Lock and Lease Renewal Error Handling in Production Systems

This report examines how production leader-election libraries, job queues, and distributed stream processors handle periodic lock and lease renewals (heartbeats), focusing on the distinction between transient infrastructure errors and definitive lease takeover.

## Cross-Tool Summary Matrix

| System | Default TTL / Lease | Default Renewal Cadence | Ratio (Renew / TTL) | Transient Renewal Error Behavior | Takeover Detection & Immediate Action | In-Flight Work Cancellation / Fencing | Observability (Transient vs. Takeover) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Kubernetes `client-go`** | `LeaseDuration = 15s` | `RetryPeriod = 2s` (bounded by `RenewDeadline = 10s`) | ~1/7.5 (deadline 2/3) | Retries every `RetryPeriod` inside `PollUntilContextTimeout(RenewDeadline)`; steps down (`OnStoppedLeading`) only if deadline expires. | `tryAcquireOrRenew` fetches remote `Lease`, sees different `HolderIdentity` & unexpired local `observedTime`, returns `false`; waits out `RenewDeadline` or fails next update via `ResourceVersion` 409 conflict, then steps down. | Cancels leader `ctx` passed to `OnStartedLeading(ctx)`; fires `OnStoppedLeading()` (controllers usually exit process). Optimistic concurrency via `ResourceVersion`. | `klog.Errorf` on API errors (`failed to update lock`) & deadline loss (`failed to renew lease`); `klog.V(4)` for `"lock is held by ... and has not yet expired"`; Kubernetes Event `"stopped leading"` + leader metric. |
| **River (Go / Postgres)** | `LeaderTTL = 5s` (with internal TTL padding) | Internal `electInterval` ticker (before TTL expiry) | < 1/2 (padded against 5s TTL) | Logs error (`error attempting reelection` / `Elector: Error keeping leadership`); retries on internal backoff/ticker; if renewal fails past TTL, drops leadership and stops leader-only maintenance services. | `LeaderAttemptReelect` updates `river_leader` row conditional on current leader ID; 0 rows / failed reelection drops leadership (`Subscribe` notified) and stops maintenance services (`JobRescuer`, `PeriodicJobEnqueuer`, etc.). Jobs themselves do not heartbeat (`RescueAfter`, default 1h). | Stops leader-only maintenance goroutines via context cancellation. Regular job execution is unaffected by leadership loss. | Structured `slog` (`Error` / `Warn`) on DB errors (`Elector: Error attempting to elect` / `error attempting reelection`); `Info` / `Debug` on normal election and graceful resignation (`LeaderResign` + `NOTIFY`). |
| **Oban (`Oban.Peers.Database`)** | `expires_at = now + interval` (default `30s`) | `interval = 30s` (with `leader_boost: 2` backoff on error/non-leader) | 1/1 (leader renews at `interval` before competing nodes clear expired row) | Historically crashed the peer GenServer on `DBConnection.ConnectionError` (fixed in #1026 via `rescue`); `rescue` block notifies down, attempts `delete_self`, sets `leader?: false`, and reschedules with `interval * leader_boost` (or reraises to supervisor depending on version). | Conditional upsert on `oban_peers`: `{1, _}` keeps `leader?: true`, `{0, _}` flips `leader?: false`. Plugins poll `Oban.Peer.leader?(conf)` before acting, so they stop executing global tasks on the next tick. | No active cancellation of already-running plugin work; next tick checks `leader?` and skips. | Telemetry span `[:oban, :peer, :election, :start | :stop | :exception]` with `%{conf, leader, peer}` metadata; standard Elixir/Logger error on unhandled DB exceptions. |
| **pg-boss (Node / Postgres)** | `heartbeatSeconds` ($\ge 10\text{s}$, configurable per queue/job) | `heartbeatRefreshSeconds` (default `heartbeatSeconds / 2`) | 1/2 | Emits errors via boss monitoring/error pipeline; if heartbeat fails to reach Postgres and misses contract window, monitor fails/re-queues job; active worker aborts `job.signal`. | When `touch` discovers the job is no longer active under this claim or fails contract, `pg-boss` fires abort on `job.signal`. Final completion write is also fenced by attempt/state checks. | Passes `job.signal` (`AbortSignal` from internal `AbortController`) to `work()` handler; aborts on heartbeat failure or `expireInSeconds` overrun. | Emits `'error'` events on the `PgBoss` instance; monitor marks missed-heartbeat jobs as failed/retryable. |
| **Graphile Worker (OSS & Pro)** | OSS: `4h` static lock (`locked_at`); Pro: configurable `sweepThreshold` (default `4h`) | OSS: none; Pro: `worker.heartbeatInterval` (default `1m`) | OSS: N/A; Pro: configurable (e.g. `1m` vs `sweepThreshold`) | OSS ignores transient DB blips during execution and finishes when DB returns. Pro worker retries heartbeats on next `heartbeatInterval` tick; jobs are only swept after `sweepThreshold` elapses without a heartbeat. | Sweeper (`sweepInterval`, default `3m` in Pro; 8-10m in OSS) unlocks jobs of inactive workers. No mid-flight cancellation of original worker; relies on idempotency and final completion SQL checking lock state. | None (no `AbortSignal` on takeover); explicitly documents CAP tradeoff and requires idempotent handlers. | Standard logger warnings/errors on DB connectivity failures and force-unlock sweeps. |
| **BullMQ (Node / Redis)** | `lockDuration = 30_000ms` | `lockRenewTime = 15_000ms` (`lockDuration / 2`) | 1/2 | `catch` block around `extendLocks` emits `'error'` on `Worker`; timer continues running so transient Redis blips recover on the next `lockRenewTime` tick if within `lockDuration`. | Atomic Lua script `extendLocks-1.lua` checks active state + worker `token`; returns failed `jobIds`. Worker emits `'lockRenewalFailed'` (newer versions) and `'error'` (`could not renew lock for job <id>`). Does **not** automatically abort in-flight job; completion later fails with `Missing lock for job`. | `token` acts as per-attempt fencing token in Lua (`extendLocks`, `moveToFinished`). `AbortSignal` exists for explicit `worker.cancelJob()`, not auto-wired on lock loss (users can wire it in `lockRenewalFailed` listener). | Emits `worker.emit('error', ...)` for both Redis errors and failed renewals; emits dedicated `'lockRenewalFailed'` (array of `jobIds`) and `'stalled'` events to distinguish lock loss from generic errors. |
| **Azure Event Hubs (`EventProcessorClient`)** | `PartitionOwnershipExpirationInterval = 60s` | `LoadBalancingUpdateInterval = 10s` (docs: TTL $\ge 3\times$ interval, never $< 2\times$) | 1/6 (recommended $\le 1/3$) | Transient Blob Storage errors during ownership update are caught, surfaced to `processError`, and retried on the next load-balancing cycle; partition pump keeps running. | Two layers: (1) Load balancer sees ETag mismatch / changed owner in checkpoint store and closes pump with `CloseReason.OwnershipLost`; (2) Broker AMQP **`ownerLevel` (epoch)** immediately disconnects old receiver with `ReceiverDisconnected` error. | Broker-enforced **epoch (`ownerLevel`) fencing** stops reads immediately; partition processor invokes `processClose(OwnershipLost)` and cancels partition `CancellationToken`. | `processError` callback receives transient storage exceptions; `processClose` receives explicit `CloseReason.OwnershipLost` (distinguished from `Shutdown`). |
| **Azure Service Bus (`ServiceBusProcessor`)** | Entity `LockDuration` (`30s`–`5m`), bounded by `MaxAutoLockRenewalDuration` (default `5m`) | `CalculateRenewDelay(LockedUntil)` (fraction of remaining time / safety buffer before expiry) | ~1/2 of remaining lock window | SDK retries transient AMQP/network failures internally using `ServiceBusRetryOptions` while the lock is still valid; if retries exhaust and lock expires, surfaces `MessageLockLost` / `SessionLockLost`. | Server rejects renewal with `MessageLockLost` or `SessionLockLost` (lock token invalidated). SDK stops renewing that message/session and reports to `ProcessErrorAsync` (`ServiceBusErrorSource.RenewLock`). | Lock token fences `Complete`/`Abandon` calls (broker rejects stale token). For sessions, session loss tears down the session receiver; for single messages, user handler is not force-killed unless user monitors cancellation/timeout. | `ProcessErrorAsync` includes `ServiceBusErrorSource.RenewLock` and typed `ServiceBusException.Reason` (`MessageLockLost`, `SessionLockLost`, `ServiceBusy`, `ServiceCommunicationProblem`) + `IsTransient` flag. |
| **AWS KCL (`DynamoDBLeaseRenewer`)** | `failoverTimeMillis = 10_000ms` | `(failoverTimeMillis / 3) - epsilonMillis` | < 1/3 | Catches `DependencyException` / `ProvisionedThroughputException`, logs error, and **keeps** lease in `ownedLeases` until `lastRenewalNanos + leaseDurationNanos` actually expires; retries on next cycle. | DynamoDB conditional update on `leaseCounter` fails -> `renewLease` returns `false` (or `InvalidStateException`). KCL **immediately removes** the lease from `ownedLeases` without waiting for TTL expiry and triggers shard shutdown (`leaseLost(LeaseLostInput)`). | Monotonic `leaseCounter` in DynamoDB acts as fencing token on renewals and checkpoints (`ConditionalCheckFailedException` -> `ShutdownException`). Invokes `ShardRecordProcessor.leaseLost()`. | `log.error` on `DependencyException` / throttling; `log.info` on `"Worker X lost lease with key Y - discovered during update"`; CloudWatch metrics (`RenewLease.Success`, `LostLeases`, `TakenLeases`). |
| **Temporal Worker (Activity Heartbeat)** | `HeartbeatTimeout` (per activity) | Throttled to `min(0.8 * HeartbeatTimeout, MaxHeartbeatThrottleInterval)` (default `30s`, max `60s`) | $\le 4/5$ (throttled) | Transient gRPC errors (e.g., `Unavailable`, `DeadlineExceeded`) are logged (`warn`) and retried on the next throttle flush; activity execution is **not** cancelled while heartbeats can still recover. | Server returns gRPC **`NotFound`** (activity timed out, completed, or workflow ended) or `cancel_requested: true` in heartbeat response. SDK stops heartbeating and **immediately cancels** the activity context (`CanceledError` / Go `ctx.Done()` / TS `Context.cancelled`). | Task token fences all server calls (`RecordActivityTaskHeartbeat`, `RespondActivityTaskCompleted`). Cancellation propagates directly via `AbortSignal` / `context.Context`. | `warn!` on transient gRPC errors and `NotFound` race conditions (`Activity not found`); distinct cancellation reason surfaced to activity code (`NotFound` vs. workflow `CancelRequested`). |

---

## Detailed Findings by Tool

### 1. Kubernetes `client-go` (`leaderelection.go`)

**Authoritative Sources:**
- Source: [kubernetes/client-go `tools/leaderelection/leaderelection.go`](https://github.com/kubernetes/client-go/blob/master/tools/leaderelection/leaderelection.go)
- Docs: [pkg.go.dev `k8s.io/client-go/tools/leaderelection`](https://pkg.go.dev/k8s.io/client-go/tools/leaderelection)

**Renewal Cadence & Parameters:**
- `client-go` exposes three explicitly validated timing parameters with defaults commonly set to `LeaseDuration = 15s`, `RenewDeadline = 10s`, and `RetryPeriod = 2s`.
- Validation enforces `LeaseDuration > RenewDeadline` and `RenewDeadline > RetryPeriod * JitterFactor` (1.2). The gap `LeaseDuration - RenewDeadline` (5s by default) provides a safety buffer so the old leader steps down *before* any follower can conclude the lease has expired.
- Followers avoid distributed clock-skew bugs by tracking expiration against a local monotonic timestamp (`observedTime`) recording when the client last saw the `LeaderElectionRecord` change, rather than trusting the remote `RenewTime` clock directly (`observedTime.Add(le.config.LeaseDuration).After(now)`).

**Transient Error Handling:**
- Inside `renew(ctx)`, the leader runs an outer loop (`wait.UntilWithContext` ticking every `RetryPeriod`) whose body executes `wait.PollUntilContextTimeout(ctx, RetryPeriod, RenewDeadline, true, ...)`, invoking `le.tryAcquireOrRenew(ctx)`.
- A single transient API server or etcd error (`context deadline exceeded`, HTTP 500/503, network drop) causes `tryAcquireOrRenew` to log the error and return `false`. It does **not** immediately drop leadership; `PollUntilContextTimeout` retries every `RetryPeriod` up to `RenewDeadline`.
- Only when cumulative failures exceed `RenewDeadline` does `PollUntilContextTimeout` return a timeout error (`timed out waiting for the condition`). At that point, `renew` cancels its internal context, exits the loop, and triggers `OnStoppedLeading()`.

**Takeover Handling & Fencing:**
- Inside `tryAcquireOrRenew`, the leader reads the remote `Lease` (`Lock.Get`). If another candidate has already acquired it (`HolderIdentity != me`) and the local `observedTime + LeaseDuration` has not expired, `tryAcquireOrRenew` logs `"lock is held by <holder> and has not yet expired"` at `klog.V(4)` and returns `false`.
- Because `tryAcquireOrRenew` returns a plain `bool`, both transient errors and takeover return `false` to `PollUntilContextTimeout`. However, once another node holds the lease, every retry returns `false` until `RenewDeadline` expires (or `Lock.Update` fails with optimistic concurrency 409 Conflict via Kubernetes `ResourceVersion`), after which `renew` exits, cancels the `ctx` passed to `OnStartedLeading(ctx)`, and invokes `OnStoppedLeading()`.
- Standard Kubernetes controllers treat `OnStoppedLeading()` as fatal and exit the process (relying on the pod supervisor to restart) to eliminate any risk of lingering goroutines acting as a zombie leader.

**Logging & Observability:**
- Transient API failures inside `tryAcquireOrRenew` log at error level (`failed to update lock: ...`).
- Holding/standby observation (`lock is held by %v and has not yet expired`) logs at verbose debug level (`klog.V(4)`) to avoid log spam on standby replicas.
- Loss of leadership logs an error (`failed to renew lease %v: %v`), records a Kubernetes Event (`"stopped leading"`), and flips the leader-election gauge metric.

---

### 2. River (Go / PostgreSQL & SQLite Job Queue)

**Authoritative Sources:**
- Source: [riverqueue/river `internal/leadership`](https://github.com/riverqueue/river/tree/master/internal/leadership) and [`riverdriver/riverpgxv5/river_pgx_v5_driver.go`](https://github.com/riverqueue/river/blob/master/riverdriver/riverpgxv5/river_pgx_v5_driver.go)
- Docs: [River Leader Election](https://riverqueue.com/docs/leader-election) and [River Stuck Job Rescuer](https://riverqueue.com/docs/maintenance-services)

**Renewal Cadence & Two-Tier Lease Design:**
- River deliberately separates **cluster leadership** (short-lived lease for maintenance services) from **individual job execution** (no per-job heartbeat).
- **Leadership (`river_leader` unlogged table):** Uses a short **5-second default TTL** (`LeaderTTL`) with internal TTL padding so the active leader attempts `LeaderAttemptReelect` well before the lease expires. Standby clients listen on Postgres `LISTEN/NOTIFY` for immediate handoff on graceful resignation (`LeaderResign`), falling back to periodic polling when in poll-only mode.
- **Jobs (`JobRescuer`):** Individual running jobs do **not** run periodic heartbeat renewals. Instead, the elected leader runs `JobRescuer`, which resets jobs stuck in `running` past their job timeout plus `RescueStuckJobsAfter` (default **1 hour**). This avoids database write amplification from per-job heartbeats under high throughput.

**Transient Error Handling:**
- When `LeaderAttemptReelect` fails due to DB timeouts (`context deadline exceeded`), pool exhaustion, or PgBouncer/Supavisor transaction-mode breakage, the elector logs the error and retries on its internal backoff/ticker.
- If transient errors persist past the 5-second TTL without a successful reelection, the client drops leadership status and stops leader-only maintenance services (`JobRescuer`, `PeriodicJobEnqueuer`, job cleaners) rather than risking split-brain maintenance.

**Takeover Handling & Fencing:**
- `LeaderAttemptReelect` performs a conditional update on `river_leader` matching the current leader's identity/election record. If another node has already elected itself after TTL expiration, reelection fails, the elector transitions out of leadership, notifies internal subscribers, and cancels the contexts of all leader-only maintenance services.
- On graceful shutdown (`Client.Stop()`), the leader explicitly resigns (`LeaderResign`) and publishes a `NOTIFY` signal so standby nodes elect a new leader immediately without waiting out the 5s TTL.

**Logging & Observability:**
- Transient DB/network errors during election or renewal are logged as structured errors (`Elector: Error attempting to elect`, `Elector: Error keeping leadership`, `error attempting reelection`).
- Normal transitions (gaining leadership, resigning on shutdown) log at lower verbosity (`Info`/`Debug`).

---

### 3. PostgreSQL Job Queues: Oban, `pg-boss`, and Graphile Worker

#### 3a. Oban (`Oban.Peers.Database`, formerly `Oban.Peers.Postgres`)

**Authoritative Sources:**
- Source: [oban-bg/oban `lib/oban/peers/database.ex`](https://github.com/oban-bg/oban/blob/main/lib/oban/peers/database.ex)
- Docs: [HexDocs `Oban.Peers.Database`](https://hexdocs.pm/oban/Oban.Peers.Database.html) and [HexDocs `Oban.Peer`](https://hexdocs.pm/oban/Oban.Peer.html)

**Renewal Cadence:**
- `Oban.Peers.Database` runs a `GenServer` ticking on `:election` every **`interval = 30_000ms`** (30 seconds). Each cycle deletes expired rows from `oban_peers` (`expires_at < now`) and attempts an upsert with `expires_at = now + interval`.
- An internal `leader_boost` factor (default `2`) adjusts scheduling backoff on non-leader/error paths to reduce contention and avoid thundering-herd retries during DB outages.

**Transient Error Handling:**
- Historically, unhandled `DBConnection.ConnectionError` exceptions during `:election` crashed the peer GenServer and cascaded into dependent callers (`Stager`, plugins) timing out on `GenServer.call(..., :leader?, 5000)` (addressed in Oban issue #1026).
- With the `rescue` clause in `handle_info(:election, state)`, a DB exception causes a current leader to defensively relinquish local leadership (`leader?: false`), attempt `notify_down` / `delete_self`, and reschedule using `interval * leader_boost` so the node stays alive and recovers when Postgres returns.

**Takeover Handling & Observability:**
- The upsert uses `on_conflict: [set: [expires_at: expires_at]]` when renewing and `on_conflict: :nothing` when contending. A return of `{1, _}` sets `leader?: true`; `{0, _}` flips `leader?: false`.
- Plugins check `Oban.Peer.leader?(conf)` before running global work; there is no mid-flight cancellation of already-started plugin runs.
- Every election cycle is wrapped in `:telemetry.span([:oban, :peer, :election], %{conf, leader, peer}, ...)` producing `:start`, `:stop`, and `:exception` telemetry events.

#### 3b. `pg-boss`

**Authoritative Sources:**
- Source & Docs: [timgit/pg-boss `docs/api/workers.md`](https://github.com/timgit/pg-boss/blob/master/docs/api/workers.md) and [pg-boss docs](https://timgit.github.io/pg-boss/)

**Renewal Cadence:**
- `pg-boss` separates hard job expiration (`expireInSeconds`) from active liveness (`heartbeatSeconds`, minimum `10s`, configured per queue or per job).
- Automatic workers (`boss.work()`) send periodic heartbeats every `heartbeatRefreshSeconds`, which defaults to **`heartbeatSeconds / 2`** (and must be strictly less than `heartbeatSeconds`). Manual `fetch()` consumers call `boss.touch()` directly.

**Transient Error & Takeover Handling:**
- Each job delivered to `boss.work()` exposes a **`job.signal`** (`AbortSignal` backed by an internal `AbortController`).
- If a background heartbeat fails to maintain the claim (e.g., DB disconnect exceeding the heartbeat contract or the job is no longer active under this worker) or the job exceeds `expireInSeconds`, `pg-boss` aborts `job.signal` so downstream I/O (`fetch`, DB queries) can stop cleanly.
- If the worker ignores the signal and finishes after a takeover/retry has already occurred, its final completion update is fenced by job state / `retryCount` checks and discarded.
- Heartbeat and database errors are surfaced through the `PgBoss` instance's error event pipeline.

#### 3c. Graphile Worker (OSS and Pro)

**Authoritative Sources:**
- Docs: [Graphile Worker Job Locking](https://worker.graphile.org/docs/job-locking) and [Graphile Worker Pro Worker Heartbeats](https://worker.graphile.org/docs/pro/worker-heartbeats)
- Source: [graphile/worker](https://github.com/graphile/worker)

**Renewal Cadence & Philosophy:**
- **OSS Graphile Worker** intentionally performs **no lock renewal**. A locked job stays locked (`locked_at`) for a static **4-hour** fallback window; a periodic sweeper (every 8–10 minutes) unlocks jobs older than 4 hours. Because there is no heartbeat, transient DB blips mid-job never cause premature lock loss; the worker finishes locally and writes completion when connectivity resumes.
- **Graphile Worker Pro** adds worker-level heartbeats (`worker.heartbeatInterval`, default `1m`), a periodic sweeper (`worker.sweepInterval`, default `3m`), and a configurable liveness threshold (`worker.sweepThreshold`, default `4h`, tunable down to match network-partition tolerance).
- Neither OSS nor Pro cancels in-flight handlers on takeover; Graphile explicitly cites the CAP theorem and mandates idempotent job handlers.

---

### 4. BullMQ (Node.js / Redis Job Queue)

**Authoritative Sources:**
- Source: [taskforcesh/bullmq `src/classes/worker.ts`](https://github.com/taskforcesh/bullmq/blob/master/src/classes/worker.ts), [`src/commands/extendLocks-1.lua`](https://github.com/taskforcesh/bullmq/blob/master/src/commands/extendLocks-1.lua)
- Docs: [BullMQ Stalled Jobs](https://docs.bullmq.io/guide/workers/stalled-jobs) and [BullMQ Cancelling Jobs](https://docs.bullmq.io/guide/workers/cancelling-jobs)

**Renewal Cadence:**
- Default `lockDuration` is **`30_000ms`** (30s) and default `lockRenewTime` is **`15_000ms`** (`lockDuration / 2`), managed by the worker's `LockManager` / lock-extension timer.
- All active jobs on a worker are renewed in a single batched call to the atomic Lua script `extendLocks-1.lua`, passing arrays of `jobIds`, per-attempt `tokens`, and `lockDuration`.

**Transient Error Handling:**
- When `extendLocks` throws a Redis/network exception, the `catch` block emits `'error'` on the `Worker` instance without crashing the renewal timer or aborting in-flight jobs.
- If Redis recovers before `lockDuration` expires, the next `lockRenewTime` tick succeeds and the job continues uninterrupted.

**Takeover Handling & Fencing:**
- `extendLocks-1.lua` verifies that each job still exists with a matching lock `token` before extending `PX`. Any job whose lock expired or was taken over by another worker (after stalled-job recovery) is returned in `erroredJobIds`.
- For returned `erroredJobIds`, BullMQ emits **`'lockRenewalFailed'`** (with the list of job IDs) and emits `'error'` (`Error("could not renew lock for job <id>")`) per job.
- BullMQ does **not** automatically trigger the job's `AbortSignal` on lock loss (`signal` passed to the processor is driven by explicit `worker.cancelJob()`). However, applications can listen to `worker.on('lockRenewalFailed', ...)` to abort local work proactively.
- When the displaced worker eventually finishes and calls `moveToFinished`, the Lua script rejects it with `Missing lock for job <id>` because the per-attempt `token` no longer matches.

**Logging & Observability:**
- BullMQ uses Node `EventEmitter` events rather than a built-in logger: `'error'` fires for both transient Redis exceptions and lock-renewal rejections, while `'lockRenewalFailed'` and `'stalled'` provide structured differentiation for takeover/expiry events.

---

### 5. Cloud Messaging, Stream Processors, and Workflow Engines

#### 5a. Azure Event Hubs (`EventProcessorClient` / `@azure/event-hubs`)

**Authoritative Sources:**
- Docs: [Azure Event Hubs Balance Partition Load](https://learn.microsoft.com/en-us/azure/event-hubs/event-processor-balance-partition-load)
- Source: [azure-sdk-for-js `sdk/eventhub/event-hubs`](https://github.com/Azure/azure-sdk-for-js/tree/main/sdk/eventhub/event-hubs) and [azure-sdk-for-net `Azure.Messaging.EventHubs.Processor`](https://github.com/Azure/azure-sdk-for-net/tree/main/sdk/eventhub/Azure.Messaging.EventHubs.Processor)

**Renewal Cadence:**
- Default `LoadBalancingUpdateInterval` / `loadBalancingIntervalInMs` is **`10s`** and default `PartitionOwnershipExpirationInterval` / `partitionOwnershipExpirationIntervalInMs` is **`60s`** (a **1/6** ratio).
- Microsoft explicitly recommends keeping `PartitionOwnershipExpirationInterval` at least **3×** (and strictly $\ge 2\times$) `LoadBalancingUpdateInterval` to absorb transient storage latency and GC pauses without thrashing.

**Transient Error vs. Takeover Handling:**
- **Transient Blob Storage errors** during ownership listing or renewal are caught, passed to the user's `processError` handler, and retried on the next 10s load-balancing tick. Active partition pumps are **not** closed on a transient storage error.
- **Takeover** is caught through **two independent mechanisms**:
  1. **Checkpoint store (ETag optimistic concurrency):** When renewing ownership, an ETag mismatch or changed `ownerId` informs the load balancer that another instance claimed the partition, prompting it to close the local partition pump with `CloseReason.OwnershipLost`.
  2. **Broker-enforced epoch fencing (`ownerLevel`):** Each partition receiver connects with an AMQP `ownerLevel`. When a new owner connects with an equal/higher epoch, the Event Hubs broker **immediately disconnects** the old AMQP link with `ReceiverDisconnected`, causing the SDK to stop the partition pump and invoke `processClose` with `CloseReason.OwnershipLost`.

**Logging & Observability:**
- Transient storage or network failures surface via `processError` (error callback).
- Takeover surfaces via `processClose` with typed `CloseReason.OwnershipLost` (distinct from `CloseReason.Shutdown`), making expected rebalancing/takeover cleanly separable from unexpected errors.

#### 5b. Azure Service Bus (`ServiceBusProcessor` / `ServiceBusSessionProcessor`)

**Authoritative Sources:**
- Docs: [Azure Service Bus Message Transfers, Locks, and Settlement](https://learn.microsoft.com/en-us/azure/service-bus-messaging/message-transfers-locks-settlement)
- Source: [azure-sdk-for-net `ReceiverManager.cs`](https://github.com/Azure/azure-sdk-for-net/blob/main/sdk/servicebus/Azure.Messaging.ServiceBus/src/Processor/ReceiverManager.cs)

**Renewal Cadence:**
- Base lock duration is configured on the queue/subscription (`30s`–`5m`). Auto-renewal runs in a background task bounded by `MaxAutoLockRenewalDuration` (default `5m`).
- The SDK calculates renewal sleep intervals dynamically via `CalculateRenewDelay(message.LockedUntil)` (a fraction of remaining lock time with a safety buffer before `LockedUntil`).

**Transient Error vs. Takeover Handling:**
- **Transient AMQP/network failures** during `RenewMessageLockAsync` / `RenewSessionLockAsync` are retried internally by the SDK's `ServiceBusRetryPolicy` (with exponential backoff) as long as the lock has not expired.
- If retries cannot succeed before `LockedUntil` passes (or the broker undergoes a partition failover/link detach), the broker invalidates the lock token and returns **`MessageLockLost`** or **`SessionLockLost`**.
- On `MessageLockLost` / `SessionLockLost`, the renewal loop exits immediately (never retrying a non-transient lock loss) and invokes `ProcessErrorAsync` with `ErrorSource = ServiceBusErrorSource.RenewLock`. Subsequent `CompleteMessageAsync` or `AbandonMessageAsync` calls using the stale lock token are rejected by the broker.
- For session processors, session lock loss tears down the session receiver context; for non-session messages, the SDK does not forcibly abort the user's message handler, so applications must be idempotent and check cancellation/timeouts themselves.

**Logging & Observability:**
- `ProcessErrorAsync` provides structured context: `ErrorSource` (`RenewLock`, `Receive`, `Complete`, `Abandon`) and `ServiceBusException.Reason` (`MessageLockLost`, `SessionLockLost`, `ServiceBusy`, etc.) plus a boolean `IsTransient` property, enabling callers to route transient errors vs. lock loss to separate alerts/metrics.

#### 5c. AWS Kinesis Client Library (KCL — `DynamoDBLeaseRenewer`)

**Authoritative Sources:**
- Source: [awslabs/amazon-kinesis-client `DynamoDBLeaseRenewer.java`](https://github.com/awslabs/amazon-kinesis-client/blob/master/amazon-kinesis-client/src/main/java/software/amazon/kinesis/leases/dynamodb/DynamoDBLeaseRenewer.java) and [`LeaseCoordinator.java`](https://github.com/awslabs/amazon-kinesis-client/blob/master/amazon-kinesis-client/src/main/java/software/amazon/kinesis/leases/LeaseCoordinator.java)
- Docs: [AWS KCL Lease Management](https://docs.aws.amazon.com/streams/latest/dev/kcl2-standard-consumer-java-example.html)

**Renewal Cadence:**
- Default `failoverTimeMillis` is **`10_000ms`** (10s).
- `LeaseCoordinator` schedules `DynamoDBLeaseRenewer.renewAllLeases()` at **`(failoverTimeMillis / 3) - epsilonMillis`** (roughly every ~3.3s minus clock/jitter buffer), guaranteeing at least 2–3 renewal attempts inside every lease window.

**Transient Error vs. Takeover Handling (Textbook Split):**
- KCL implements one of the cleanest explicit distinctions between transient errors and lease takeover:
  - **Transient errors (`DependencyException`, `ProvisionedThroughputException`):** Caught and logged as errors. The lease is **NOT** removed from `ownedLeases`. The worker continues processing and retries renewal on the next `1/3` cycle. Only if repeated failures cause the local lease timestamp (`lastRenewalNanos + leaseDurationNanos`) to actually expire does the worker drop ownership and shut down the shard consumer.
  - **Definitive takeover (`renewLease` returns `false` due to DynamoDB `ConditionalCheckFailedException` on `leaseCounter`, or `InvalidStateException`):** KCL **immediately removes** the lease from `ownedLeases` without waiting for `failoverTimeMillis` to expire, and triggers graceful shard shutdown via the processor's **`leaseLost(LeaseLostInput)`** callback.
- Every DynamoDB lease update and checkpoint uses a monotonically increasing **`leaseCounter`** as a conditional write guard (fencing token). If a zombie worker tries to checkpoint after losing its lease, DynamoDB rejects it with `ConditionalCheckFailedException` -> KCL throws `ShutdownException`.

**Logging & Observability:**
- Transient DynamoDB errors log at `ERROR` (`"Encountered an exception while renewing a lease."`) and increment failure metrics.
- Takeover logs at `INFO` (`"Worker {} lost lease with key {} - discovered during update"`) because lease stealing is a normal event during autoscaling and rebalancing, and emits dedicated `LostLeases` / `RenewLease.Success` CloudWatch metrics.

#### 5d. Temporal Worker (Activity Heartbeats)

**Authoritative Sources:**
- Docs: [Temporal Activity Heartbeats & Timeouts](https://docs.temporal.io/encyclopedia/detecting-activity-failures#activity-heartbeat)
- Source: [temporalio/sdk-core `activity_heartbeat_manager.rs`](https://github.com/temporalio/sdk-core/blob/master/core/src/worker/activities/activity_heartbeat_manager.rs) and [temporalio/sdk-go `internal_worker_base.go`](https://github.com/temporalio/sdk-go/blob/master/internal/internal_worker_base.go)

**Renewal Cadence (Client-Side Throttling):**
- User activity code can call `RecordHeartbeat(details)` inside tight loops; the SDK coalesces/throttles outbound `RecordActivityTaskHeartbeat` gRPC requests to `min(0.8 * HeartbeatTimeout, defaultHeartbeatThrottleInterval (30s), maxHeartbeatThrottleInterval (60s))`.

**Transient Error vs. Takeover Handling:**
- **Transient gRPC errors (`Unavailable`, `DeadlineExceeded`, network blips):** The heartbeat manager logs a warning and retains the latest heartbeat payload to retry on the next throttle flush. It does **not** cancel the running activity, giving the server/network time to recover within `HeartbeatTimeout`.
- **Definitive loss / cancellation (`NotFound` gRPC status or `cancel_requested: true` in heartbeat response):** Because Temporal invalidates the activity's task token as soon as `HeartbeatTimeout` or `StartToCloseTimeout` fires (or the workflow completes/cancels), a `NotFound` response is authoritative proof that this attempt is dead (and another retry attempt may already be running elsewhere). The SDK immediately stops heartbeating and **cancels the activity's execution context** (Go `ctx.Done()`, TypeScript `Context.cancelled` / `AbortSignal`, Python `asyncio.CancelledError`).

**Logging & Observability:**
- Transient gRPC errors and `NotFound` race conditions log at `WARN` (`sdk-core` `warn!`), not `ERROR`, because `NotFound` is a normal outcome when an activity times out or is cancelled externally.
- The SDK delivers typed cancellation reasons (`NotFound` / timed out vs. explicit `CancelRequested` vs. worker shutdown) directly into the activity context.

---

## Key Patterns & Design Tradeoffs

### 1. Renewal Cadence vs. Lease TTL (`1/3` is the Production Sweet Spot)
- **Aggressive (`1/6` to `1/7.5`, e.g., Event Hubs, Kubernetes `client-go`):** Gives 5–7 retry opportunities per lease window before expiration, minimizing false-positive takeovers during transient DB/network blips at the cost of higher write QPS on the lease store.
- **Balanced (`1/3`, e.g., AWS KCL, Event Hubs minimum recommendation):** Widely regarded as the pragmatic sweet spot — tolerates 1–2 consecutive transient failures or a GC/event-loop pause while keeping database/store load low.
- **Minimal (`1/2`, e.g., BullMQ, `pg-boss`):** Gives effectively **one** retry margin before expiry (`t = 0.5 * TTL`, next tick is at `t = 1.0 * TTL`). A single failed or delayed renewal at `0.5 * TTL` often results in lease expiry unless an inner fast-retry loop exists.
- **Separated `RenewDeadline < LeaseDuration` (Kubernetes `client-go`):** Giving the leader a local step-down deadline strictly shorter than the remote lease TTL (`RenewDeadline < LeaseDuration`, e.g., 10s vs. 15s) creates a safety gap where the old leader stops working *before* a new leader can claim the lease, minimizing dual-active overlap (subject to bounded clock drift / pause length).

### 2. Always Separate Transient Infrastructure Errors from Definitive Takeover
Production systems converge on **two distinct error paths** during renewal:
- **Path A — Transient DB / Network / Timeout Error:**
  - **Do not** immediately assume leadership/lock is lost on the first error.
  - Retain ownership locally and retry (either on a shorter `RetryPeriod` bounded by `RenewDeadline`, as in `client-go`, or on subsequent ticks until local `expiresAt` passes, as in AWS KCL and Temporal).
  - **Do** step down / cancel work once the local deadline (`RenewDeadline` or `expiresAt`) expires without a successful renewal, because after that point another node is legally allowed to take over.
- **Path B — Definitive Takeover (0 rows updated / `ConditionalCheckFailed` / `NotFound` / `MessageLockLost` / `ownerLevel` disconnect):**
  - **Never retry** the renewal — the authoritative store has already proven another owner holds the lease (or the lease is gone).
  - **Immediately** stop the renewal loop, revoke local ownership, and signal cancellation (`AbortSignal` / `context.Context` / `leaseLost` callback) to stop in-flight work as early as possible.
  - *(Note: `client-go` is a notable exception where `tryAcquireOrRenew` conflates both into `bool`, waiting out `RenewDeadline` — modern systems like AWS KCL, Temporal, and `pg-boss` deliberately avoid this latency and abort immediately on takeover.)*

### 3. Defense in Depth: Cooperative Cancellation + Fencing Tokens
- **Cooperative cancellation (`AbortSignal` / `CancellationToken` / `context.Context`):** Used by `client-go`, `pg-boss`, Temporal, Azure Event Hubs, and AWS KCL (`leaseLost`). Stops wasted work and reduces duplicate side effects, though it cannot eliminate split-brain alone if a process is paused (GC/SIGSTOP) or ignores the signal.
- **Fencing tokens / conditional writes:** Used by AWS KCL (`leaseCounter`), BullMQ (per-attempt `token`), Kubernetes (`ResourceVersion`), Azure Event Hubs (`ownerLevel` epoch + ETag), Azure Service Bus (`lockToken`), Temporal (`taskToken`), and River (`river_leader` identity check). Ensures that even if a zombie worker keeps running after takeover, its final commit/checkpoint/completion write is rejected atomically.

### 4. Observability Conventions: Avoid Paging on Normal Rebalancing
- **Transient renewal errors (recovered):** Log at `WARN` (or `DEBUG` on first attempt, `WARN` on repeated failures), incrementing a transient renewal error counter. Only escalate to `ERROR` if retries exhaust `RenewDeadline` / lease TTL and force an unplanned step-down.
- **Takeover / lock lost:** Log at `INFO` or `WARN` with an explicit reason/event (`lock_lost` / `ownership_lost` / `lease_stolen` — separate from generic DB errors), because takeover is an expected operational event during deployments, autoscaling, and rebalancing. Emit dedicated telemetry counters/events (`lockRenewalFailed`, `LostLeases`, `CloseReason.OwnershipLost`) so operators can distinguish infrastructure outages from normal lease handoffs.
