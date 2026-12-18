# Queue claim and settle errors: findings

Checked on 2026-12-17. Versions: pg-boss 12.42.2 (`master` at 2b1a42bde9), River 0.51.2 (`master` at 918d086112), Oban 2.24.0 (`main` at d1262f0685), Graphile Worker 0.18.1 (`main` at 2bb8b735e8), Solid Queue 1.7.2 (`main` at b9c646a848), Wolverine 7.2.0 (`main` at cd50f1345a, plus `JasperFx/jasperfx` `main` at b9eaa186a2 for `RetryBlock`).

The two questions:

1. Failed fetch/claim: the worker's query that takes the next batch throws (for example, the database restarts).
2. Failed settle: the handler finished, but the write that marks the job completed, failed or retried throws.

Raw copies of every doc page and source file used are in `raw/`. File names follow the upstream path, for example `raw/pg-boss_src_worker.ts` is `src/worker.ts` in `timgit/pg-boss`. Source claims name the function; line numbers are not given because they move.

## 1. What our existing research already says

A first pass found nothing on a failed fetch/claim in any of the five files. I re-checked by searching all five for the six library names and for fetch, claim, error event, connection, reconnect, retry, back-off, settle, crash and supervisor. Result: none of them describes what a worker does when its fetch query throws. The close items are these.

`../lock-renewal-error-handling/findings.md`, section 3b (pg-boss):

> "If the worker ignores the signal and finishes after a takeover/retry has already occurred, its final completion update is fenced by job state / `retryCount` checks and discarded."
>
> "Heartbeat and database errors are surfaced through the `PgBoss` instance's error event pipeline."

The same file, summary table row for pg-boss: "Final completion write is also fenced by attempt/state checks." and "Emits `'error'` events on the `PgBoss` instance".

`../lock-renewal-error-handling/findings.md`, section 3c (Graphile Worker):

> "Because there is no heartbeat, transient DB blips mid-job never cause premature lock loss; the worker finishes locally and writes completion when connectivity resumes."

Verification: the pg-boss `error` event is confirmed by the pg-boss docs and source below. The Graphile sentence is not in the Graphile docs that file cites (`error-handling`, `config`, `worker-events`; I found no page that says it). The source partly supports it: the default completion write retries connection errors for about three hours and then gives up (see section 2.4). So "when connectivity resumes" holds only for outages shorter than that retry budget.

`../research-pr332-outbox-poc/findings.md` mentions Wolverine once on a related point: "Default `RetryPolicy`: empty (`new RetryPolicy()` — **never dead-letters by default**, matching Wolverine so a broker outage leaves rows for the next sweep rather than dead-lettering them; `qa.md` Q24)". That is about a failed send to a broker, not a failed database settle.

`../research-pg-queues-outbox/findings.md`, `../research-performance-case-studies/findings.md` and `../research-pg-kafka-and-nats-streams/findings.md`: nothing on either question. They cover table layout, locking, throughput and benchmarks only.

## 2. Per library

### 2.1 pg-boss (Node, PostgreSQL)

#### Failed fetch/claim

- Behaviour: the worker loop catches the error, reports it and starts the next round. It never stops on its own. The fetch is not retried inside the round. A fetch that fails after it already claimed some jobs returns those jobs and emits the error. Sources: `src/worker.ts`, `Worker.run` and `Worker.reportError`; docs `workers.md`: "When part of a fetch fails after it claimed jobs, the fetch returns those jobs and emits the error as an `error` event."
- Default wait and limit: the normal polling interval, with no back-off and no limit. `Worker.run` keeps `fetchedCount = 0` after an error, with the comment "a failed fetch backs off to normal polling instead of hot-looping in burst mode". The interval is `pollingIntervalSeconds`, default 2 seconds, or `notifyPollingIntervalSeconds`, default 30 seconds, when LISTEN/NOTIFY is active for the queue (docs `workers.md`). The error does not depend on the error type.
- At the limit: no limit. The worker keeps polling until `offWork()` or `stop()`.
- Reporting: the `error` event on the `PgBoss` instance, with `queue` and `worker` added and the message suffixed with `(Queue: <name>, Worker: <id>)` (`src/manager.ts`, the `onError` closure in `work()`; `src/worker.ts`, `reportError`). The worker's `lastError` and `lastErrorOn` are set and appear in the `wip` event and `getWipData()` (docs `events.md`). The docs warn that without an `error` listener Node throws and exits the process: "If an EventEmitter does not have at least one listener registered for the 'error' event, and an 'error' event is emitted, the error is thrown, a stack trace is printed, and the Node.js process exits." A worker's own polling has no OpenTelemetry span (docs `opentelemetry.md`).
- Configurable: only the polling intervals. No retry, back-off or limit option for fetch errors.
- Sources: docs https://github.com/timgit/pg-boss/blob/master/docs/api/workers.md, https://github.com/timgit/pg-boss/blob/master/docs/api/events.md, https://github.com/timgit/pg-boss/blob/master/docs/opentelemetry.md; source https://github.com/timgit/pg-boss/blob/master/src/worker.ts (`Worker.run`, `Worker.reportError`), https://github.com/timgit/pg-boss/blob/master/src/manager.ts (`work`, `onError`).

#### Failed settle

- Behaviour: documented in `workers.md`: "When the worker completes or fails a batch and the connection drops under the statement, the worker runs the statement again, up to two more times. Each run is limited to the attempt that was fetched. A statement that landed before the drop therefore doesn't settle the job twice. If the completion still fails, the batch is failed with the connection error. A `transactional` worker's completion is not run again, because the handler's writes were on the connection that dropped. Its jobs are failed, and they run again under the queue's retry settings."
- Default wait and limit: two retries, after 250 ms and then 1000 ms (`SETTLE_RETRY_DELAYS_MS = [250, 1000]` in `src/manager.ts`, `#settleRetrying`). Only connection errors are retried: SQLSTATE class `08`, `57P01`, `57P02`, `57P03`, socket codes such as `ECONNRESET`, `ECONNREFUSED`, `EPIPE`, `ETIMEDOUT`, and the messages "Connection terminated" or "not queryable" (`src/tools.ts`, `isConnectionError`). Any other error is thrown at once.
- At the limit: the batch is failed instead, and that `fail()` also gets the same two retries (`src/manager.ts`, the `catch` around the handler, which calls `this.#settleRetrying(() => this.fail(name, jobs, err))`). A failed job runs again under the queue's retry settings. If the `fail()` write also fails, the error leaves the batch handler and reaches `Worker.run`, which emits `error` and polls again. The job then stays `active` until `expireInSeconds` (default 15 minutes) or, if the queue has `heartbeatSeconds`, until its heartbeat goes stale; after that pg-boss retries or fails it (docs `queues.md`: "How many seconds a job can stay active before pg-boss retries or fails it. Default: 15 minutes."). Every settle is fenced to the fetched attempt, so a late write cannot settle a newer attempt.
- Reporting: the `error` event when both writes fail. Settle operations have OpenTelemetry spans and the `messaging.client.operation.duration` metric with `messaging.operation.type = settle` and `error.type` on failure (docs `opentelemetry.md`; `src/manager.ts` wraps per-job settles in `this.#telemetry.settle(...)`).
- Configurable: no. The retry count and delays are constants. Indirectly, `expireInSeconds` and `heartbeatSeconds` decide how soon a job whose settle failed runs again.
- Sources: docs https://github.com/timgit/pg-boss/blob/master/docs/api/workers.md, https://github.com/timgit/pg-boss/blob/master/docs/api/queues.md, https://github.com/timgit/pg-boss/blob/master/docs/opentelemetry.md; source https://github.com/timgit/pg-boss/blob/master/src/manager.ts (`#settleRetrying`, `SETTLE_RETRY_DELAYS_MS`, batch handler `catch`), https://github.com/timgit/pg-boss/blob/master/src/tools.ts (`isConnectionError`).

### 2.2 River (Go, PostgreSQL)

#### Failed fetch/claim

- Behaviour: the producer logs the error and returns from this fetch. The next fetch comes from the regular poll timer or from an insert notification. Nothing stops. Source: `producer.go`, `innerFetchLoop` (`p.Logger.ErrorContext(workCtx, p.Name+": Error fetching jobs", ...)`). The docs do not describe this case.
- Default wait and limit: `FetchPollInterval`, default 1 second (`client.go`, `FetchPollIntervalDefault`), plus random jitter of up to 10% of it, at least 10 ms (`producer.go`, `fetchPollLoop`, `jitteredFetchPollInterval`). Fetches triggered by notifications are spaced at least `FetchCooldown` apart, default 100 ms (`client.go`, `FetchCooldownDefault`). No back-off, no limit, no split by error type.
- At the limit: no limit.
- Reporting: `slog` at Error level, "Error fetching jobs", with `err` and `queue`. I found no event or metric for it.
- Configurable: `FetchPollInterval` and `FetchCooldown`, per client or per queue (`client.go`, `Config` and `QueueConfig`). No retry or back-off option.
- Sources: source https://github.com/riverqueue/river/blob/master/producer.go (`innerFetchLoop`, `fetchPollLoop`, `jitteredFetchPollInterval`, `dispatchWork`), https://github.com/riverqueue/river/blob/master/client.go (`FetchPollIntervalDefault`, `FetchCooldownDefault`).

#### Failed settle

- Behaviour: completions go to a batch completer that writes them in batches. A failed batch write is retried three times with back-off. If all three fail, the batch is put back in the in-memory queue and tried again with the next batch, so while the process runs it keeps trying. Two errors are not retried: a cancelled context and a closed pool. Source: `internal/jobcompleter/job_completer.go`, `withRetries`, `BatchCompleter.handleBatch`, `requeueBatch`, `isNonRetryableCompleterError`.
- Default wait and limit: three attempts per round. After each failed attempt it sleeps 1 s, 2 s, then 4 s, each with ±10% jitter (`serviceutil.ExponentialBackoff`, `2^(attempt-1)` seconds). Each attempt has a 10 second timeout. The code comment: "total time asleep from initial attempt is ~7 seconds (1 + 2 + 4) (not including jitter). However, if each attempt times out, that's up to ~37 seconds". After a round fails, the batch goes back to the queue; the completer loop runs a batch at least every 250 ms, so the next round starts soon after. There is no overall limit while the process runs. When the backlog of pending completions grows too large, new completions wait ("Hit maximum backlog; completions will wait until below threshold"), which slows workers down.
- At the limit: for a closed pool, a cancelled context, or a last failed attempt at stop, the job stays `running` in the database. The rescuer then picks it up. Docs (`maintenance-services`): "The rescuer looks for “stuck” jobs and either enqueues them to be reworked, or discards them if they’ve hit their maximum allowed attempts. A job may become stuck in situations like: [...] After the job ran, there was a problem persisting its new state to the database. This problem should be rare, and can be avoided completely with the use of transactional job completion." The rescue age is `RescueStuckJobsAfter`, which "Defaults to one hour, or JobTimeout plus one hour in case JobTimeout has been configured to be larger than one hour."
- Reporting: `slog` at Error level for each failed attempt ("Completer error (will retry after sleep)" with `attempt`, `err`, `sleep_duration`, `timeout`), then "Too many errors; giving up" and "Error completing batch". A requeue logs at Debug ("Requeued failed batch of job(s)").
- Configurable: the retry count, delays and timeout are constants. `RescueStuckJobsAfter` is configurable. The docs point to `JobCompleteTx` (transactional job completion) to avoid the problem.
- Sources: docs https://riverqueue.com/docs/maintenance-services, https://riverqueue.com/docs/stuck-jobs, https://riverqueue.com/docs/reliable-workers; source https://github.com/riverqueue/river/blob/master/internal/jobcompleter/job_completer.go (`withRetries`, `numRetries`, `BatchCompleter.Start`, `handleBatch`, `requeueBatch`, `isNonRetryableCompleterError`), https://github.com/riverqueue/river/blob/master/rivershared/util/serviceutil/service_util.go (`ExponentialBackoff`).

### 2.3 Oban (Elixir, PostgreSQL)

#### Failed fetch/claim

- Behaviour: the queue's producer asserts that the fetch succeeded: `{:ok, {meta, jobs}} = Engine.fetch_jobs(state.conf, state.meta, state.running)`. There is no `rescue`, so a database exception crashes the producer process, and its supervisor restarts it. The docs do not describe this case. Source: `lib/oban/queues/producer.ex`, `start_jobs` (called from `dispatch`).
- Default wait and limit: no retry inside the producer. The queue supervisor uses `strategy: :one_for_all` and sets no `max_restarts` or `max_seconds`, so OTP's default restart intensity applies (`lib/oban/queues/supervisor.ex`, `init`). `:one_for_all` means the producer is restarted together with the queue's foreman (the `Task.Supervisor` that runs the jobs) and its watchman. I did not trace what this does to jobs running in that queue, or what happens above the queue supervisor when the restart intensity is exceeded.
- At the limit: not found in docs; not traced in source beyond the queue supervisor.
- Reporting: `Engine.fetch_jobs` runs inside `:telemetry.span([:oban, :engine, :fetch_jobs], ...)` (`lib/oban/engine.ex`, `fetch_jobs`, `with_span`), so a raise emits `[:oban, :engine, :fetch_jobs, :exception]` with `kind`, `reason` and `stacktrace` (documented in the `Oban.Telemetry` moduledoc). The default logger's event categories are `:job`, `:notifier`, `:plugin`, `:peer`, `:queue` and `:stager` (`Oban.Telemetry.attach_default_logger` docs), so engine exceptions are not logged by it. The process crash itself shows up as a standard OTP crash report.
- Configurable: `dispatch_cooldown` (default 5 ms, docs `troubleshooting.md`) spaces normal fetches; nothing configures fetch error handling.
- Sources: docs https://hexdocs.pm/oban/Oban.Telemetry.html (raw `oban_lib_oban_telemetry.ex`), https://hexdocs.pm/oban/troubleshooting.html; source https://github.com/oban-bg/oban/blob/main/lib/oban/queues/producer.ex (`start_jobs`, `dispatch`), https://github.com/oban-bg/oban/blob/main/lib/oban/queues/supervisor.ex (`init`), https://github.com/oban-bg/oban/blob/main/lib/oban/engine.ex (`fetch_jobs`, `with_span`).

#### Failed settle

- Behaviour: the write that records the outcome (`Engine.complete_job`, `Engine.error_job` and the others in `ack_event`) is wrapped in `Backoff.with_retry`, which retries forever by default. Only database errors (`DBConnection.ConnectionError`, `Postgrex.Error`, `MyXQL.Error`) and `GenServer` call timeouts are retried; anything else is raised at once. The same wrapper covers the path where the job process crashed. Sources: `lib/oban/queues/executor.ex`, `call` (`Backoff.with_retry(complete)` when `exec.safe`), `ack_event`; `lib/oban/queues/producer.ex`, `handle_info({:DOWN, ...})` (`Backoff.with_retry(fn -> Executor.report_finished(exec) end)`); `lib/oban/backoff.ex`, `with_retry`; `lib/oban/errors.ex`, `database_errors`.
- Default wait and limit: `100 ms × 2^attempt`, so 200 ms, 400 ms, 800 ms and so on, with the exponent capped at 10 (about 102 s), each with ±10% jitter. No limit. The function doc (the module is `@moduledoc false`, so this is source, not published docs): "By default, functions are retried _infinitely_ with a maximum of ~100 seconds between retries. This function is designed to guard against flickering database errors and retry safety only applies `DBConnection.ConnectionError`, `Postgrex.Error`, and `GenServer` timeouts."
- At the limit: no limit, so the job's task keeps retrying until the write lands or the node stops. If the node stops first, the job stays `executing` (an "orphan"). Docs (`troubleshooting.md`): "During deployment or unexpected node restarts, jobs may be left in an `executing` state indefinitely. We call these jobs "orphans" [...] Use the Lifeline to automatically move those jobs back to available so they can run again." `Oban.Lifeline` rescues jobs executing longer than `rescue_after`, default 1 hour, checked every minute, and discards a job that has used all attempts. I did not confirm whether 2.24 starts Lifeline when it is not configured; the guides present it as something to add.
- Reporting: each failed write raises inside `[:oban, :engine, :complete_job | :error_job | ..., :exception]` telemetry spans (`Oban.Telemetry` moduledoc lists them). I found no log line from `with_retry` itself.
- Configurable: the retry multiplier is a compile-time setting (`Application.compile_env(:oban, [Oban.Backoff, :retry_mult], 100)` in `lib/oban/backoff.ex`). There is no runtime option for the count. Lifeline `rescue_after` and `interval` are configurable.
- Sources: docs https://hexdocs.pm/oban/troubleshooting.html, https://hexdocs.pm/oban/ready_for_production.html, https://hexdocs.pm/oban/Oban.Lifeline.html, https://hexdocs.pm/oban/Oban.Telemetry.html; source https://github.com/oban-bg/oban/blob/main/lib/oban/queues/executor.ex (`call`, `ack_event`), https://github.com/oban-bg/oban/blob/main/lib/oban/queues/producer.ex (`handle_info({:DOWN, ...})`), https://github.com/oban-bg/oban/blob/main/lib/oban/backoff.ex (`with_retry`, `exponential`, `jitter`), https://github.com/oban-bg/oban/blob/main/lib/oban/errors.ex.

### 2.4 Graphile Worker (Node, PostgreSQL)

#### Failed fetch/claim

- Behaviour: without the local queue (the default, `localQueue.size = -1`), each worker catches the error and tries again after the poll interval, forever. With the local queue, the pool's batch fetch logs the error and waits for the next poll. The fetch query is not retried with back-off. Sources: `src/worker.ts`, `doNext` (comment "Error occurred fetching a job; try again..." then `setTimeout(() => doNext(), pollInterval)`); `src/localQueue.ts`, `_fetch` (comment "Error happened; rely on poll interval.").
- Default wait and limit: `pollInterval`, default 2000 ms (docs `config.md`: "How long an idle worker or pool waits between polls for jobs, in milliseconds."). No back-off, no limit, no split by error type. A run-once worker (`continuous: false`) rejects and releases instead.
- At the limit: no limit.
- Reporting: the `worker:getJob:error` event (docs `worker-events.md`: "When a worker encounters an error fetching its next job"). In `doNext` the log line is at debug level only: "Failed to acquire job: <message> (<n> contiguous fails)". The local queue logs at error level: "Error occurred fetching jobs; will try again on next poll interval."
- Configurable: `pollInterval` only.
- Sources: docs https://worker.graphile.org/docs/worker-events, https://worker.graphile.org/docs/config; source https://github.com/graphile/worker/blob/main/src/worker.ts (`doNext`), https://github.com/graphile/worker/blob/main/src/localQueue.ts (`_fetch`).

#### Failed settle

- Behaviour, default (no completion batching): the completion and failure writes go through `withPgClient.withRetries`, which retries only errors it knows are transient, with back-off, up to 100 attempts. The worker does not wait for the write; it moves on to the next job. Sources: `src/main.ts`, `unbatched(... withPgClient.withRetries ...)`; `src/lib.ts`, `makeEnhancedWithPgClient`, `RETRYABLE_ERROR_CODES`, `calculateDelay`; `src/worker.ts`, `doNext` (calls `completeJob(job)` and `failJob(...)` without `await`).
- Default wait and limit: for connection-loss codes (`08001`, `57P01`, `57P02`, `57P03`, `53300`, `ECONNREFUSED`, `ECONNRESET`, `EPIPE`, `ETIMEDOUT` and others) the delay is `min(3000 ms × 1.5^n, 120 000 ms)` multiplied by a random factor between 0.5 and 1.5; for `40001`, `40P01` and `57P05` it starts at 50 ms with a 5 s cap. The limit is 100 attempts. With average jitter that is roughly three hours of retrying, under the 4-hour lock window. Other errors are thrown at once.
- At the limit (default path): `withRetries` prints `Retried 100 times, and still failed:` with `console.error` and throws. Nothing in `worker.ts` awaits or catches that rejection. What happens next is not documented, and I did not test it.
- Behaviour with `completeJobBatchDelay` or `failJobBatchDelay` set to 0 or more: the batch is retried on any error, up to 20 attempts, 200 ms to 30 s ×1.5 with the same jitter (`BATCH_RETRY_OPTIONS`), or the delays above for known codes. After the last attempt it emits `pool:fatalError`, logs "Failed to complete jobs '…'", and shuts the whole worker pool down gracefully with the message "Could not completeJobs; queue is in an inconsistent state; aborting." (`src/main.ts`, the error handler passed to `batch`).
- What happens to the job: it stays locked. Docs (`error-handling.md`): "the jobs that that worker was executing remain locked for at least 4 hours. Every 8-10 minutes a worker will sweep for jobs that have been locked for more than 4 hours and will make them available to be processed again automatically." Docs (`config.md`, `completeJobBatchDelay`): batching "increases the time for which jobs are locked past completion, thus increasing the risk that a catastrophic failure [...] may result in the jobs being executed again once they expire (after 4 hours by default)."
- Reporting: `console.error` per retry in the batched path; `pool:fatalError` and `logger.error` at the batched limit. Docs also list `worker:fatalError` ("When an unexpected error occurs outside of task execution itself - for example when trying to update a task's status in the database after it completed."); in `doNext` it fires when `completeJob` or `failJob` throws synchronously, and the worker then logs "Failed to release job ... committing seppuku" and stops.
- Configurable: only whether batching is on (`completeJobBatchDelay`, `failJobBatchDelay`). Retry counts and delays are constants.
- Sources: docs https://worker.graphile.org/docs/error-handling, https://worker.graphile.org/docs/config, https://worker.graphile.org/docs/worker-events; source https://github.com/graphile/worker/blob/main/src/main.ts (`batch`, `unbatched`, `BATCH_RETRY_OPTIONS`, `completeJob`/`failJob` batcher setup), https://github.com/graphile/worker/blob/main/src/lib.ts (`makeEnhancedWithPgClient`, `RETRYABLE_ERROR_CODES`, `calculateDelay`, `MAX_RETRIES`), https://github.com/graphile/worker/blob/main/src/worker.ts (`doNext`).

### 2.5 Solid Queue (Ruby, database)

#### Failed fetch/claim

- Behaviour: the worker's poll loop has no `rescue`. A failed claim query ends the loop, the `ensure` block runs the shutdown callbacks, and the worker process exits. In the default `fork` mode the supervisor sees the exited child and starts a new one. Sources: `lib/solid_queue/processes/poller.rb`, `start_loop`; `lib/solid_queue/worker.rb`, `poll`, `claim_executions`; `lib/solid_queue/processes/supervised.rb`, `create_fork`; `lib/solid_queue/fork_supervisor.rb`, `replace_fork`. The README does not describe this case.
- Default wait and limit: the supervisor checks for exited children once a second (`lib/solid_queue/supervisor.rb`, `supervise`, `interruptible_sleep(1.second)`) and starts the replacement at once. No back-off, no limit. While the database is down, the replacement may fail again in the same way. The normal poll interval is `polling_interval`, default 0.1 s for workers (README), and does not apply here.
- At the limit: no limit; the supervisor keeps replacing the worker.
- Reporting: the `replace_fork.solid_queue` instrumentation event (`ActiveSupport::Notifications`, emitted in `replace_fork`). In `async` mode, a dying thread goes through `handle_thread_error`, which emits `thread_error.solid_queue` and calls `on_thread_error` (default `-> (exception) { Rails.error.report(exception, handled: false) }`, README). In `fork` mode `create_fork` does not rescue, so `on_thread_error` is not called for this. I did not check whether the async supervisor replaces a dead thread.
- Configurable: `polling_interval`, `on_thread_error`, the supervisor mode. Nothing for fetch error handling itself.
- Sources: docs https://github.com/rails/solid_queue/blob/main/README.md; source https://github.com/rails/solid_queue/blob/main/lib/solid_queue/processes/poller.rb (`start_loop`), https://github.com/rails/solid_queue/blob/main/lib/solid_queue/worker.rb (`poll`, `claim_executions`), https://github.com/rails/solid_queue/blob/main/lib/solid_queue/processes/supervised.rb (`create_fork`), https://github.com/rails/solid_queue/blob/main/lib/solid_queue/fork_supervisor.rb (`replace_fork`), https://github.com/rails/solid_queue/blob/main/lib/solid_queue/supervisor.rb (`supervise`), https://github.com/rails/solid_queue/blob/main/lib/solid_queue/app_executor.rb (`handle_thread_error`, `create_thread`).

#### Failed settle

- Behaviour: no retry. The write that records the outcome (`job.finished!` or `job.failed_with(error)` plus deleting the claimed execution, in one transaction) is wrapped in `finalizing`. If it fails and the claim still exists, or the database cannot be reached to check, it raises `FinalizationError`, which is an `UnrecoverableError`. The comment: "A failure here means the job already ran but we couldn't record the outcome, and the claim is still held by this living worker, where no recovery can reach it: it's a process problem, not a job problem". The pool thread catches it, asks the worker to stop, and reports it. Sources: `app/models/solid_queue/claimed_execution.rb`, `perform`, `finalizing`, `still_claimed?`, `FinalizationError`; `lib/solid_queue/pool.rb`, `perform_execution`, `handle_unrecoverable_error`; `lib/solid_queue/worker.rb`, `request_termination`.
- Default wait and limit: none; one attempt.
- What happens to the job: the worker stops polling and shuts down. On shutdown it deregisters, and deleting the process row releases its claimed executions back to the queue (`after_destroy :release_all_claimed_executions` in `app/models/solid_queue/process/executor.rb`; README: "if workers still have jobs in-flight, these will be returned to the queue when the processes are deregistered"). So the job runs again. If the database is still down, the release fails too; the supervisor then tries to mark the claimed jobs as failed with `ProcessExitError` and, if that also fails, leaves them for pruning. The comment in `attempt_to_release_claimed_jobs_by`: "The database may be unreachable — possibly the same reason the supervised process died. Neither starting a replacement nor shutting down can depend on it: the jobs claimed by the dead process will be failed when its stale registration is pruned once the database is back." Pruning happens after `process_alive_threshold`, default 5 minutes, and marks the jobs failed with `ProcessPrunedError`. README: "Solid Queue deliberately doesn't retry these automatically".
- Reporting: `thread_error.solid_queue` and `on_thread_error` (default `Rails.error.report(exception, handled: false)`), from `handle_thread_error` in `pool.rb`; then the supervisor's `replace_fork.solid_queue` event; then, on pruning, the failed execution with `ProcessPrunedError`.
- Configurable: `on_thread_error`, `process_heartbeat_interval` (default 60 s), `process_alive_threshold` (default 5 min), `shutdown_timeout`. No settle retry option.
- Sources: docs https://github.com/rails/solid_queue/blob/main/README.md; source https://github.com/rails/solid_queue/blob/main/app/models/solid_queue/claimed_execution.rb (`perform`, `finalizing`, `still_claimed?`, `release`), https://github.com/rails/solid_queue/blob/main/lib/solid_queue/pool.rb (`perform_execution`, `handle_unrecoverable_error`), https://github.com/rails/solid_queue/blob/main/lib/solid_queue/worker.rb (`request_termination`), https://github.com/rails/solid_queue/blob/main/app/models/solid_queue/process/executor.rb, https://github.com/rails/solid_queue/blob/main/lib/solid_queue/supervisor/maintenance.rb (`attempt_to_release_claimed_jobs_by`, `prune_dead_processes`).

### 2.6 Wolverine durable inbox and outbox on PostgreSQL (.NET)

Wolverine has two places where the claim question applies. The PostgreSQL transport listener polls a queue table and moves rows into the inbox (`DELETE ... RETURNING` plus an inbox `INSERT` in one batch for durable endpoints, `PostgresqlQueueListener.tryPopDurablyAsync`). The durability agent polls the inbox and outbox tables to recover unowned rows. The settle is the `UPDATE` that marks the inbox row handled.

#### Failed fetch/claim

- Behaviour, PostgreSQL transport listener: the receive loop catches the error, logs it, backs off and tries again, forever. Source: `src/Wolverine/Transports/BackgroundReceiveLoop.cs`, `runOnceAsync`, `backoffFor`; the listener's iteration is `PostgresqlQueueListener.pollOnceAsync`.
- Default wait and limit: `consecutive failures × 100 ms`, capped at 1 s from the sixth failure on (`backoffFor`: "Mirrors the historical SQS backoff curve: a gentle ramp, capped at one second."). No jitter, no limit. The counter resets after a successful poll. The normal idle wait is the queue's `PollingInterval`, falling back to `DurabilitySettings.ScheduledJobPollingTime`, 5 s by default (docs `postgresql.md`).
- Behaviour, durability agent: each recovery run is posted from a timer; a failed run is logged and recorded in the agent's health, and the next timer tick tries again (`src/Persistence/Wolverine.RDBMS/DurabilityAgent.cs`, the `_runningBlock` handler).
- Behaviour, main store down for the inbox: docs (`durability/index.md`): "A failure that reached the **main** store is a different animal [...] The listener pauses for inbox recovery" and "That pause is **indefinite**. Nothing resumes a paused listener except Wolverine's own health probe, which retries on a 2 second back-off that grows by half each time up to a 30 second ceiling, and then keeps going at that rate forever."
- At the limit: no limit in any of these.
- Reporting: `LogError` "Error in the receive loop for {Uri} (consecutive failures: {Count}); backing off and retrying" on every failure; the loop exposes `ConsecutiveFailures` and a status through `IReportReceiveLoopHealth`. Durability agent: `LogError` "Error trying to run durability agent commands". Inbox pause: `warn: Inbox database unavailable for ... Signaling listener to pause.` (docs).
- Configurable: the polling intervals (`PollingInterval()`, `ScheduledJobPollingTime`). The receive-loop back-off is a constant.
- Sources: docs https://wolverinefx.net/guide/durability/ (raw `wolverine_docs_guide_durability_index.md`), https://wolverinefx.net/guide/durability/postgresql.html; source https://github.com/JasperFx/wolverine/blob/main/src/Wolverine/Transports/BackgroundReceiveLoop.cs (`runOnceAsync`, `backoffFor`), https://github.com/JasperFx/wolverine/blob/main/src/Persistence/Wolverine.Postgresql/Transport/PostgresqlQueueListener.cs (`pollOnceAsync`, `popAsync`, `tryPopDurablyAsync`), https://github.com/JasperFx/wolverine/blob/main/src/Persistence/Wolverine.RDBMS/DurabilityAgent.cs.

#### Failed settle

- Behaviour: docs (`durability/index.md`, "Batched Inbox Writes"): "concurrent handler completions share one batched mark-as-handled `UPDATE` [...] A batch that fails for any reason falls back to marking each message individually, with retries, so nothing is lost". The per-message mark-as-handled retries until it succeeds or the host stops. Source: `src/Wolverine/Runtime/WorkerQueues/DurableReceiver.cs`, `_markAsHandled` set up in the constructor, `markAsHandledAsync`.
- Default wait and limit: `MaximumAttempts = int.MaxValue`, pauses 50 ms, 100 ms, 250 ms, 1 s, 2 s, 5 s, 10 s, 30 s, then 30 s for every later attempt (`RetryBlock.DeterminePauseTime` returns the last pause past the end of the list). No jitter. All errors are retried. The code comment explains the change from the earlier default of three retries over about 400 ms: "exhausting it discarded the completion with one line at Information. The envelope's inbox row then stayed Incoming and owned by THIS node, which is the one state nothing reclaims [...] So keep retrying, backing off to the same 30s ceiling InboxHealthRestarter uses, until the store comes back or the host shuts down -- at which point DrainAsync releases the ownership anyway. The cost is holding the envelope in memory for the length of the outage."
- At the limit: no limit. If the host stops first, the drain releases the node's ownership of the row and another node runs the message again. Docs: "A release that hits a database that is still down is retried, backing off up to 30 seconds, until it lands or the host stops." and "Once the node is gone, another node's orphaned message sweep hands the row back and the message runs again." `InboxStaleTime` (off by default) can also bump rows that have waited too long.
- Reporting: `LogError` "Error while trying to retry {Item}" on every failed attempt (`JasperFx.Blocks.RetryBlock`).
- Configurable: `MarkAsHandledBatchSize` (default 100; 1 turns batching off). The retry count and pauses are set in code. `MaximumAckAttempts` (default 3) is a different settle: the ack back to an external broker, not the database write.
- Sources: docs https://wolverinefx.net/guide/durability/ (raw `wolverine_docs_guide_durability_index.md`); source https://github.com/JasperFx/wolverine/blob/main/src/Wolverine/Runtime/WorkerQueues/DurableReceiver.cs (constructor `_markAsHandled`, `markAsHandledAsync`), https://github.com/JasperFx/jasperfx/blob/main/src/JasperFx/Blocks/RetryBlock.cs (`DeterminePauseTime`, the retry loop).

## 3. Cross-library summary

### Failed fetch/claim

Five of the six libraries treat a failed fetch as routine: log it, wait, poll again, with no limit. None of them stops the worker or the process. They differ in the wait:

- pg-boss, River and Graphile Worker wait their normal poll interval (2 s, 1 s plus up to 10% jitter, 2 s). No back-off and no split by error type.
- Wolverine's PostgreSQL transport backs off from 100 ms to 1 s. Its inbox pause, when the main store is down, probes from 2 s up to 30 s.
- Oban and Solid Queue let the process crash and rely on a supervisor. Oban's queue producer crashes on the `{:ok, _}` match and is restarted under OTP's default restart intensity. Solid Queue's worker process exits and the fork supervisor replaces it within about a second, with no back-off and no limit.

Reporting: pg-boss emits its `error` event (and Node exits if nobody listens). Graphile emits `worker:getJob:error` but logs the per-worker case only at debug level. River and Wolverine log at Error level. Oban emits a `[:oban, :engine, :fetch_jobs, :exception]` telemetry event. Solid Queue emits `replace_fork.solid_queue` and, in async mode, `on_thread_error`. Nothing is configurable beyond the poll interval in any of them.

### Failed settle

Four libraries retry the settle write, with very different budgets:

- pg-boss: two retries (250 ms, 1 s), connection errors only, then fails the job so it runs again.
- River: three tries with 1, 2 and 4 s back-off, then requeues the batch in memory and keeps trying while the process lives.
- Graphile Worker: up to 100 tries, 3 s to 120 s back-off, known transient codes only (about three hours); with batching, 20 tries and then a pool shutdown.
- Oban and Wolverine: retry forever, Oban up to about 100 s between tries, Wolverine up to 30 s.

Solid Queue does not retry. It stops the worker and lets deregistration put the job back in the queue.

When the process gives up or dies, every library recovers the job by timeout or ownership, and the job runs again:

- pg-boss: `expireInSeconds` (15 min) or the heartbeat.
- River: the rescuer after `RescueStuckJobsAfter` (1 h).
- Oban: Lifeline (`rescue_after` 1 h).
- Graphile Worker: the 4-hour lock sweep.
- Solid Queue: deregistration release, or pruning after 5 min. Pruning marks the jobs failed and does not retry them.
- Wolverine: drain release on shutdown, or another node's orphan sweep.

The settle retry counts and delays are constants in every library; what you can configure is the recovery timeout. River (`JobCompleteTx`) and pg-boss (`transactional` workers) also offer completing the job in the handler's own transaction, which removes the separate settle write.
