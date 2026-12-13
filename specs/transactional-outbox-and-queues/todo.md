# Todo: Transactional Outbox and Queues

Plan: `plan.md`. Spec: `spec.md`.

## Steps

- [ ] 1. Processor lock renewal and `'TAKEN_OVER'` owner fencing (`#474`) across `emmett`, `emmett-postgresql`, and `emmett-sqlite` (10.1–10.7)
- [ ] 2. Required `Checkpointer.reset` across all five stores and live `'MISMATCH'` rollback stop (`emmett`, `emmett-postgresql`, `emmett-sqlite`, `emmett-mongodb`, `emmett-esdb`) (8.4, 8.5)
- [ ] 3. Competing-consumer `MessageQueue`, `QueueConsumer`, PostgreSQL partitions/`claimMode`, SQLite/D1/DO optimizations, and queue OpenTelemetry (`emmett`, `emmett-postgresql`, `emmett-sqlite`) (3.1–3.5, 4.1–4.7, 4.9–4.10, 5.1–5.6, 6.1–6.2, 7.1–7.6, 9.1–9.2, 9.10, 11.1, 11.2)
- [ ] 4. Transactional outbox hooks (`hooks` arrays, `onAfterCommit`, `withSession` buffering, `forwardToQueue`, fast-path `publishAfterCommit`, and D1 session + `DB.batch` atomicity) across `emmett`, `emmett-postgresql`, and `emmett-sqlite` (1.1–1.6, 2.1–2.5)
- [ ] 5. Append-only `type: 'stream'` queues, checkpoint rewind, and `emmett.processor.lag.*` gauges (`emmett`, `emmett-postgresql`, `emmett-sqlite`) (7.6, 8.1–8.4, 8.6, 11.2)
- [ ] 6. Opt-in processor-owned dead-lettering across Event Store and Queue consumers (with DLQ OpenTelemetry) (`emmett`, `emmett-postgresql`, `emmett-sqlite`) (4.8, 6.3–6.4, 7.6, 9.3–9.9, 11.1)
