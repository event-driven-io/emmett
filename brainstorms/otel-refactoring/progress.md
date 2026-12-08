# Progress

## Step 1. Almanac names, span kinds, span status and correlation ids

Status: done with deviations after Oskar's decisions Q95 to Q97 and his correction of Q97. Not ticked in `todo.md`.

What was built:

- Almanac naming check: a name inside an OpenTelemetry namespace passes only if `MessagingAttributes` defines it, it is `error.type` or `exception.*`, or the author lists it in `externalNames`. `TelemetryNaming.templatePrefixes` declares template prefixes such as `emmett.message.data.`. Keys under the prefix are skipped, and the prefix used on its own as a name is a violation.
- `MessagingAttributes` now holds only v1.45.0 registry names. `scopeAttributes(prefix)` holds `main` and `message.correlationId`/`causationId`, and no longer holds `scope.type`.
- `spanDefinition(..., { kind })` accepts `client`, `producer` or `consumer`. The kind goes through `StartSpanOptions.kind` to the OTel SDK and to the collecting tracer, and `hasKind` assertions exist on both sides.
- A successful span stays Unset in the OTel, Pino and console tracers. `ActiveSpan.setStatus` and `ObservabilityScope.setStatus({ code: 'error', error }, { target })` follow `attributeTarget`. A shared `tracers/spanError.ts` gives `error.type` and `almanac.error.code`. The collecting tracer records `status` and `error.type`, also when the callback throws, and `hasStatus` checks them.
- Every scope span that is not `noopSpan` carries `{prefix}.message.correlation_id` and `{prefix}.message.causation_id`. Scope logs carry `metadata.attributePrefix`, so the OTel logger, the log formatter and the Pino tracer write the prefixed names. Emmett collectors no longer set the ids themselves. `EmmettAttributes.message.correlationId` and `causationId` were added for tests.
- Observable gauge: `meter.observableGauge(definition, callback)` returns `{ remove }`. It is implemented in the noop, composite, OTel and collecting meters. `collectingMeter.collect()` runs the callbacks.
- Span attributes accept objects and arrays of objects. Metrics get their own primitive-only `MetricAttributes` type.
- `inMemoryOtelTracing({ global? })` lives in `otelTesting.ts`, and `otelAssertions` gained `hasKind` and `hasLinks`. The three Emmett OTel specs use it. `@opentelemetry/context-async-hooks` was added as an optional peer dependency.

Reviews: `reviews/20261207T224802_step1_review.md` and `reviews/20261208T073641_step1_review.md`.

Decisions needed from Oskar (the review tagged these plan or spec):

1. Step-3 / Standards-3: the `otel` entry now imports `@opentelemetry/sdk-trace` and `@opentelemetry/context-async-hooks` at runtime, because the helper must live in `otelTesting.ts`, which that entry re-exports. Users who have only `@opentelemetry/api`, or who run outside Node, can no longer load `almanac/otel` or `emmett/otel`. Options: a testing-only entry, putting the helper in `otel-node`, or accepting this.
2. Step-2: a child scope takes the prefix of the root scope it runs under. An Emmett operation running under a user's scope that has the default prefix writes `almanac.message.correlation_id`, which Emmett's naming check rejects. The tests give their own scopes the `emmett` prefix.
3. Step-8: the OTel, Pino and console tracers export `almanac.error.code` on failed Emmett spans, as spec 1.13 says. That name breaks Emmett's naming rule and the "users build on `emmett.` names" contract. The collecting tracer leaves it out, so the naming checks don't see it. Options: a prefixed name, allowing it in Emmett's naming, or dropping it.
4. Step-4: `LogEventMetadata.attributePrefix` is a new public field.
5. Step-5: `MetricAttributes` and `MetricAttributeValue` are new public types used in the meter signatures.

Open implementation findings from the second review, not fixed because that review was the last round:

- Step-9 / Standards-6: no test asserts `error.type` on a Pino record when the callback throws.
- Step-10: no test guards the `noopSpan` guards in `scope.ts`.
- Standards-4: `hasLinks` (exact list) sits next to `hasCreationLinks` (subset).
- Standards-7: the template-prefix rule is written twice, in `telemetryNaming.ts` and `namingAssertions.ts`.
- Standards-5 leftover: the devDependency range of `context-async-hooks` is still `^3.0.0`.

Not done here: the sample READMEs still show `messaging.message.correlation_id` and `emmett.scope.type`. Step 2 updates them.

### After Oskar's decisions (2026-12-08)

- Q95: `ScopeOptions.attributePrefix` sets the prefix for one call. A child scope and its children use it, and a root `startScope` honours it, also when the sampler skips the scope. `startScope` with `{ scope }` passes its own factory's prefix, so Emmett collectors write `emmett.` names under a caller's scope. Emmett also passes `attributePrefix: 'emmett'` where it calls `.scope()` on a scope that may belong to a caller: `processorCollector.lifecycleScope`, `handleInlineProjections` and `tryPublishMessagesAfterCommit`. Each has a test with a caller's scope that uses the default prefix.
- Q96: `StartSpanOptions.attributePrefix` carries the prefix to the tracers. The OTel, Pino, console and collecting tracers write `{prefix}.error.code`, named through `scopeAttributes(prefix).error.code`. `EmmettAttributes.error.code` was added.
- Q97, as Oskar corrected it through the coordinator: `inMemoryOtelTracing` and `otelAssertions` stay in the `otel` entry, and the optional peer dependency on `@opentelemetry/context-async-hooks` stays (`>=3.0.0 <3.1.0`). There is no `otel-testing` entry, and the plan's extra test for it is skipped. qa.md Q97, spec r21 and plan r5 describe the same regular `otel` entry.
- Q-less items: `LogEventMetadata.attributePrefix` and the `MetricAttributes` types stay as built, as Oskar decided.
- Findings from the review that were fixed: tests for Pino's error attributes on a thrown error, for the console tracer's prefixed code, for the root and child `noopSpan` guards, and for a root call with its own prefix. The sampled-out root scope now keeps the per-call prefix.
- Review: `reviews/20261208T082353_step1_review.md`. This was the last review round, so I checked the fixes for its findings against the diff and did not run another review.
- Still open (implementation, minor): Standards-4, where `hasLinks` (exact list) sits next to `hasCreationLinks` (subset), and Standards-7, where the template-prefix rule is written in `telemetryNaming.ts` and `namingAssertions.ts` and the two copies disagree on the bare prefix. The devDependency range of `context-async-hooks` is still `^3.0.0`.
- Emmett tests with a naming check still give their own test scopes `attributePrefix: 'emmett'`, because the caller's span carries `almanac.message.*`, which Emmett's naming check rejects.

### Coordinator follow-up (2026-12-08)

- The full `npm test` run found five PostgreSQL lock tests that step 1 broke: their own caller scopes used the default prefix, so the naming check rejected `almanac.message.correlation_id` and `causation_id`. Fixed by giving those scopes `attributePrefix: 'emmett'`, as the Emmett core specs already do (`postgreSQLProcessorLock.int.spec.ts`, `postgreSQLProjection.lock.int.spec.ts`). Both files pass.
- The ten SQLite and D1 spec files that failed under the full run pass when run on their own (144 tests), so those failures came from load.
- The Express.js and Hono tests for the default port 3000 fail because the observability stack's Grafana container holds that port. Not a code problem.
