# Todo: Telemetry names and messaging conventions for Emmett and Almanac

Plan: `plan.md`. Spec: `spec.md`.

## Steps

- [x] 1. Almanac names, span kinds, span status and correlation ids (1.1 to 1.14)
- [x] 2. Emmett names, failure status and logs (2.1 to 2.48)
- [x] 3. Processors and consumers as messaging consumers (3.1 to 3.28)
- [x] 4. One propagation rule for every tracer (1.15 to 1.20, 3.3, 3.14 to 3.16, 3.21, 3.23, 4.2)
- [x] 5. Command decide spans (4.1, 4.3 to 4.11)
- [x] 6. Create spans and message payloads in Emmett core (5.1 to 5.16)
- [x] 7. PostgreSQL: create spans, destination and lag (6.1 to 6.35)
- [x] 8. SQLite, MongoDB, EventStoreDB and the telemetry naming document (7.1 to 10.3)
  - [x] SQLite create spans and payload options (7.1; options from step 6, no own criterion)
  - [x] SQLite destination on processor spans (7.2)
  - [x] SQLite lag count and duration (7.3; duration and no-position count follow Q109, no own criterion)
  - [x] SQLite timestamp in `created`, read metadata `timestamp` first (Q111, Q113; no own criterion)
  - [x] MongoDB create spans and payload options (8.1, 8.4)
  - [x] MongoDB destination: one collection and per stream type (8.2, 8.3)
  - [x] MongoDB records no lag (8.5)
  - [x] MongoDB timestamp in metadata (Q110, Q113; no own criterion)
  - [x] EventStoreDB create spans and payload options (9.1, 9.4)
  - [x] EventStoreDB destination: `$all` and one stream (9.2, 9.3)
  - [x] EventStoreDB lag for one stream, none for `$all` (9.5, 9.6)
  - [x] EventStoreDB timestamp in metadata, `created` fallback (Q110, Q113; no own criterion)
  - [x] `TELEMETRY_NAMING.md` rewrite (10.1, 10.2, 10.3)
  - [x] Fixes from the first review (`reviews/20261210T115434_step8_review.md`)
  - [x] Full checks (`agent:check`, `test:unit`, `npm test`) and the second review
