# Todo: Transactional Outbox and Queues

Plan: `plan.md`. Spec: `spec.md`.

## Steps

- [x] 1. Processor lock renewal and `'TAKEN_OVER'` owner fencing (`#474`) across `emmett`, `emmett-postgresql`, and `emmett-sqlite` (10.1–10.8)
- [x] 2. Required `Checkpointer.reset` across all five stores and live `'MISMATCH'` rollback stop (`emmett`, `emmett-postgresql`, `emmett-sqlite`, `emmett-mongodb`, `emmett-esdb`) (8.4, 8.5)
- [x] 3a. Processor lifecycle (`stop`, `close`, restart), failed teardown steps, and handler `context.signal` (`emmett` + test double updates) (12.5, 12.7, 12.8, 12.18, 12.21)
- [x] 3b. Processor lock acquisition wait, retry policies, and start cancellation (`emmett`) (12.10, 12.24–12.26, 12.29)
- [ ] 3c. Core consumer run, stop and close pipeline, `ConsumerStatus`, `hooks.onStop`, and re-entrancy (`emmett`) (12.2–12.8, 12.13, 12.16–12.18, 12.21–12.23, 12.27–12.28, 12.30–12.33)
- [ ] 3d. Store drivers: pools, `hooks.onStop`, and 30-second lock defaults (`emmett-postgresql`, `emmett-sqlite`, `emmett-mongodb`, `emmett-esdb`) (12.1, 12.9, 12.10, 12.14, 12.15)
- [ ] 3e. Cross-store lifecycle test suite (`emmett-tests`) and Resilience guide (`src/docs`) (12.2–12.13, 12.16–12.18, 12.21–12.33)
- [ ] 4. Core competing-consumer `MessageQueue`, `QueueConsumer`, in-memory queue, claim and settle retries, and queue OpenTelemetry (`emmett`, `emmett-tests`) (3.1–3.6, 4.1, 4.3–4.4, 4.9–4.12, 5.1–5.7, 6.1–6.2, 9.1–9.2, 9.10, 11.1, 11.2, 12.2–12.6, 12.8, 12.17, 12.19–12.23, 12.30–12.31, 12.33)
- [ ] 5. PostgreSQL competing-consumer `MessageQueue` and `QueueConsumer`, partitions, `claimMode`, queue close, and queue OpenTelemetry (`emmett-postgresql`, `emmett-tests`) (3.1–3.6, 4.1–4.4, 4.9–4.10, 5.1–5.6, 6.1–6.2, 7.1–7.7, 9.1–9.2, 9.10, 11.1, 11.2, 12.2–12.6, 12.8, 12.17, 12.19, 12.21–12.23, 12.30–12.31, 12.33)
- [ ] 6. SQLite, Cloudflare D1, and Durable Objects competing-consumer `MessageQueue` and `QueueConsumer`, `wasEmpty`, alarms, queue close, and queue OpenTelemetry (`emmett-sqlite`, `emmett-tests`) (3.1–3.6, 4.2–4.7, 4.9–4.10, 5.1–5.6, 6.1–6.2, 9.1–9.2, 9.10, 11.1, 11.2, 12.2–12.6, 12.8, 12.17, 12.19, 12.21–12.23, 12.30–12.31, 12.33)
- [ ] 7. Transactional outbox hooks (`hooks` arrays, `onAfterCommit`, `withSession` buffering, `forwardToQueue`, fast-path `publishAfterCommit`, and D1 session + `DB.batch` atomicity) across `emmett`, `emmett-postgresql`, and `emmett-sqlite` (1.1–1.6, 2.1–2.5)
- [ ] 8. Append-only `type: 'stream'` queues, checkpoint rewind, and `emmett.processor.lag.*` gauges (`emmett`, `emmett-postgresql`, `emmett-sqlite`) (3.6, 7.3, 7.6, 8.1–8.4, 8.6, 11.2, 12.2–12.13, 12.16–12.18, 12.21–12.33)
- [ ] 9. Opt-in processor-owned dead-lettering across Event Store and Queue consumers (with DLQ OpenTelemetry) (`emmett`, `emmett-postgresql`, `emmett-sqlite`, `emmett-mongodb`, `emmett-esdb`) (4.8, 6.3–6.4, 7.6, 9.3–9.9, 9.11–9.12, 11.1)
