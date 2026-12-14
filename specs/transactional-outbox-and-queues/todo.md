# Todo: Transactional Outbox and Queues

Plan: `plan.md`. Spec: `spec.md`.

## Steps

- [x] 1. Processor lock renewal and `'TAKEN_OVER'` owner fencing (`#474`) across `emmett`, `emmett-postgresql`, and `emmett-sqlite` (10.1–10.8)
- [x] 2. Required `Checkpointer.reset` across all five stores and live `'MISMATCH'` rollback stop (`emmett`, `emmett-postgresql`, `emmett-sqlite`, `emmett-mongodb`, `emmett-esdb`) (8.4, 8.5)
- [ ] 3. Core competing-consumer `MessageQueue`, `QueueConsumer`, `InMemory`, and queue OpenTelemetry (`emmett`) (3.1–3.5, 4.1, 4.3–4.4, 4.9–4.10, 5.1–5.6, 6.1–6.2, 9.1–9.2, 9.10, 11.1, 11.2)
- [ ] 4. PostgreSQL competing-consumer `MessageQueue` and `QueueConsumer`, partitions, `claimMode`, and queue OpenTelemetry (`emmett-postgresql`) (3.1–3.5, 4.1–4.4, 4.9–4.10, 5.1–5.6, 6.1–6.2, 7.1–7.6, 9.1–9.2, 9.10, 11.1, 11.2)
- [ ] 5. SQLite, Cloudflare D1, and Durable Objects competing-consumer `MessageQueue` and `QueueConsumer`, `wasEmpty`, alarms, and queue OpenTelemetry (`emmett-sqlite`) (3.1–3.5, 4.2–4.7, 4.9–4.10, 5.1–5.6, 6.1–6.2, 9.1–9.2, 9.10, 11.1, 11.2)
- [ ] 6. Transactional outbox hooks (`hooks` arrays, `onAfterCommit`, `withSession` buffering, `forwardToQueue`, fast-path `publishAfterCommit`, and D1 session + `DB.batch` atomicity) across `emmett`, `emmett-postgresql`, and `emmett-sqlite` (1.1–1.6, 2.1–2.5)
- [ ] 7. Append-only `type: 'stream'` queues, checkpoint rewind, and `emmett.processor.lag.*` gauges (`emmett`, `emmett-postgresql`, `emmett-sqlite`) (7.3, 7.6, 8.1–8.4, 8.6, 11.2)
- [ ] 8. Opt-in processor-owned dead-lettering across Event Store and Queue consumers (with DLQ OpenTelemetry) (`emmett`, `emmett-postgresql`, `emmett-sqlite`) (4.8, 6.3–6.4, 7.6, 9.3–9.9, 11.1)
