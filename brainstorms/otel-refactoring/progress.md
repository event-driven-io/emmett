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

## Step 2. Emmett names, failure status and logs

Built, with one spec question open (below).

- Constants: `attributes.ts` holds the renamed attributes and metrics with `{message}` and `{refusal}` units. `emmett.scope.type`, every `*.status` attribute, the attribute `emmett.processor.lag` and the workflow position and rebuild attributes are gone. Tests 2.16 and 2.17 list the old names.
- Failures: `observability/failures.ts` (internal) holds `exceptionLogLevel`, `asError`, `failureAttributes` and `returnedFailure`. Almanac exports `errorType`, so metric `error.type` matches the tracers. Emmett re-exports it because `index.unit.spec.ts` requires every Almanac value. Durations get `error.type` only on failure.
- Store, command and workflow collectors: no messaging attributes. Each failure is logged once, at debug for expected failures, and not when the caller passed a scope. The workflow span records `emmett.stream.name` and both versions.
- Processors: `emmett.processor.result` (`ack`, `skip`, `stop`) goes on the batch span. A thrown or returned error marks the message, batch and deliver spans and the duration. `checkpoint.after` is set once the checkpoint is stored, with a TODO where `success` is false.
- Consumers: the read span runs from the start of the read to its end and is not active; `emmett.consumer.read.duration` is gone. The polling source records the poll around `readBatch`, through a `tracePoll` field in its read options. Poll and deliver spans are roots (`propagation: 'links'`), also when a caller span is active. `poll.wait.duration` is on the deliver span.
- Real-SDK spec `consumers.otel.int.spec.ts` covers 2.37, 2.47, the pause between polls and root spans under a caller span.
- Docs and samples: both Grafana dashboards, both READMEs, `stack.ts`, the samples' `api.int.spec.ts`, `observability.md` and the alert rule snippets use the new names. Failure panels filter on `error_type`. `telemetryReferences.unit.spec.ts` checks them against the constants; it fails on the HEAD versions of those files. `promtool test rules` passes in Docker. The sample int specs use the published 0.43.0-beta.35 packages, so they pass only after a release; they were not run.
- Driver specs: the messaging assertions on stream and inline projection spans were removed (PostgreSQL, SQLite, D1, Durable Object, MongoDB, EventStoreDB, emmett-tests).

Reviews: `reviews/20261208T092259_step2_review.md` and `reviews/20261208T093429_step2_review.md`. The second review found only minor findings, so they stay open.

Decision needed from Oskar (spec):

- With `pollTracing: 'active'`, the plan wants no poll span for an empty fetch, and the spec says the poll span covers the fetch and a failed fetch ends it with status Error. Almanac cannot drop a started span or set a span's start time, so both can't hold. As built, `active` records the poll span after a fetch that returned messages, so the span does not cover the fetch time, and a failed fetch gets only the duration with `error.type`, no span. `verbose` wraps the fetch. Options: add a start-time option to Almanac's span options, so `active` can record the span after the fetch with the real start; record a span for every fetch in `active` too, which makes idle consumers noisy; or accept the current behaviour.

Open, minor: test titles that still name old telemetry; duplicate store collector tests; wall-clock bounds in the real-SDK spec; a non-Error returned failure gives `error.type = Error` on spans and `_OTHER` on metrics. Also kept: the new public `errorType` export and `hasNoAttributeStartingWith` assertion.

### Q98: the poll span in `active` mode (2026-12-08)

- Almanac: `startScope` takes `recordIf: (result) => boolean`. With it, the scope takes a reading from its `Clock` (`systemClock`, `performance.now()`) at start and runs the function on a scope that collects attributes, status, links and logs without a span. When the function ends, it records the span with that reading as `StartSpanOptions.startTime` if the check passes or the function threw. Otherwise it records nothing and writes the held logs without a span. Child scopes are roots (`propagation: 'links'`, no parent). There is no `startTime` on the scope options. `ScopeObservability` gained `clock`, so tests can set the reading.
- Tracers: OTel passes the reading as the span's start time. Pino and console start their stopwatch from it (`startStopwatch(clock, startedAt)`). The collecting tracer keeps it in `startOptions`. The composite tracer forwards it.
- Emmett: `tracePoll` wraps the fetch in one `startScope` in `verbose` and `active`. `active` adds `recordIf: (result) => result.messages.length > 0`. The record-after-the-fact branch is gone. `OperationObservabilityOptions` leaves out `recordIf`, so store, command and processor calls can't skip their spans; a type test guards this.
- Tests: Almanac scope with the collecting tracer, real-SDK OTel, and Pino and console at tracer level. Emmett: an `active` failed fetch gives a poll span with Error and `error.type`; an `active` slow fetch gives a poll span that covers the fetch; an `active` empty fetch gives no span and still records the duration (existing test).
- Review: `reviews/20261208T124921_step2_review.md`, one round as asked. All findings are minor and stay open. Three of them need a decision: whether a `recordIf` scope's logs wait until the end or go out straight away; whether Emmett operations should refuse `recordIf` (built that way); and whether the scope should keep its own `clock` option, which can disagree with the Pino or console tracer's clock. Implementation gaps left open: a child of a `recordIf` scope loses writes aimed at the main span; a function that throws synchronously gets no span; Pino and console are not tested through a scope; the replay and skipped-log paths have no test; there are casts in `pending.scope`.

### Logs and clock in `recordIf` scopes (2026-12-08)

- Logs (Q99): no log is lost. Every scope without a span (`recordIf`, sampled out, no-trace) writes each log at once, without span ids, through the scope's `logger` or else the tracer's new `log`. The held-logs buffer is gone.
- Clock (Q100): Almanac's `Tracer` has `now()`. A `recordIf` scope takes its start reading from it; the scope's `clock` option is gone. The composite tracer gives each inner tracer the start on its own clock.
- Review `20261208T124921_step2_review.md`: Step-1, Step-2, Step-4, Standards-2 and Standards-3 fixed. Still open, minor: Step-3 (a child of a `recordIf` scope loses writes aimed at the main span), Step-5 (a synchronous throw gets no span), Step-6 and Standards-5 (Emmett per-call options leave out `recordIf`), Standards-1 (casts in `pending.scope`), Standards-4 (the roots test checks an internal option).

## Step 3. Processors and consumers as messaging consumers

Built. Not ticked in `todo.md`.

- Almanac: the naming assertions fail when a span with no kind carries a `messaging.` attribute. In every mode the OpenTelemetry tracer now treats an explicit `parent` as the real parent and turns only `links` into links. A root with `links` and no parent still starts a new trace. The collecting span assertions gained `hasLinks` (exact list). Shape specs check that the real SDK and the collecting tracer record the same kind, parent and links for the four Emmett shapes.
- Emmett: poll is CLIENT, and the batch and message spans are CONSUMER. Each carries the messaging attributes the spec lists, set at span start, with no destination yet. The poll span also gets `emmett.consumer.id` and `messaging.client.id`. The message span gets the message id, type, stream name and position, plus `messaging.message.conversation_id` from the scope's correlation id, with a TODO. In `links` mode the message span is a child of the batch span and links to its creation context. In `propagate` mode it is a child of its creation context and links to the batch span and the creation context. A message with no trace context goes under the batch span with no link.
- Lag: `MessageSource.countMessagesBetween?(after, upTo)` is optional, and the in-memory source provides it. `MessageProcessor.lastHandledCheckpoint` is a new required field. It is set after each handled batch, whether or not a checkpoint store exists, and is kept when a batch fails. It starts from the stored checkpoint or an explicit `startFrom.lastCheckpoint`. While running, the consumer registers an observable gauge `emmett.processor.lag` that reads the last checkpoint once per collection, and removes the gauge on stop. On an empty store the gauge observes 0. `processorCollector.recordLag` is removed.
- Dashboards: the unit of the lag panel changed from `short` to `suffix: messages`. The READMEs already said "Messages".
- The test doubles of `MessageProcessor` in the core, PostgreSQL, SQLite (3 files), MongoDB and EventStoreDB specs got `lastHandledCheckpoint: null`.
- Review: two fresh reviewers (Step and Standards) were started, but their results had not come back before this handoff. No review file has been saved.

### Step 3 review fixes (2026-12-08)

- Review `reviews/20261208T161137_step3_review.md`, first round. Step-3 accepted by the coordinator (Q80): `lastHandledCheckpoint` stays required.
- Lag: the consumer reads every processor's position before it reads the store's last checkpoint, so the gauge can't go negative (Step-4). A restarted processor with no stored position starts from null again (Step-6). New tests cover an explicit `startFrom.lastCheckpoint` (Step-1) and an empty store, which observes 0 (Step-2). The lag specs use `asyncAwaiter` instead of their own `gate()` (Standards-2). `consumers.ts` no longer uses `.bind` (Standards-4).
- Poll span: the fixed messaging attributes are set when the span starts, so a failed poll has them too (Step-5). `emmett.consumer.id` stays on the poll span, as spec criterion 6.7 and Q6 decide (Step-7).
- Tests: `propagate` with a message that has no trace context (Step-8); a real-SDK check that a handler's child scope is in the message span's trace (Step-9); the console test renamed (Standards-1); processor specs use `MessagingAttributes` constants (Standards-3).
- Standards-5 accepted by Oskar: the spy reads the console tracer's output, which is what 3.28 checks.

### Step 4. One propagation rule for every tracer (2026-12-08)

- Almanac: `connectTrace` in `scope.ts` applies the mode to the `parent` of a root scope, with or without `recordIf`, before the tracer is called: `links` turns it into a link appended after the given links; `propagate` or no mode keeps it. Child scopes don't go through it. `otelTracer.ts` is unchanged.
- Tracers: the console and collecting tracers take the trace id from the parent. The Pino tracer takes a `contextGenerator` option, generates ids, writes `trace_id`, `span_id`, `parent_span_id` and `links` (each with `trace_id` and `span_id`) in span entries, writes the span's ids on logs written in it, and records `addLink`. `tracerConsistency.int.spec.ts` runs the same scopes through the OpenTelemetry (in-memory exporter), collecting, console and Pino tracers.
- Emmett: the processor passes `traceContextOf(message)` as `parent` and the batch span as the only link, and no longer reads the mode.
- Command handlers take no mode in their setup; `observability.propagation` per call sets it. The 4.2 tests run on the collecting tracer and, in `handleCommand.otel.int.spec.ts`, on the real SDK.
- Workflow handlers no longer default to `links` (Q102): a `parent` passed to a workflow's `handle` stays the parent unless the call or the setup sets `links`. `ObservabilitySpec` no longer sets `links` for the code under test, and its `propagation` is optional. The workflow and processor collector specs resolve its config through `workflowObservability` and `processorObservability`, so they run with the production defaults.
- Open points resolved (Q102): the batch link stays in both modes, no creation link with `propagate`, Pino keeps `parent_span_id` and `links` (OTLP span field names) and doesn't write `trace_flags`.
- Collecting-tracer tests that relied on a fresh trace id per child span (workflow metadata) now expect the workflow span's trace id.
- `rootContext` (Q103): exported from `tracers/span.ts` and re-exported from Emmett. `connectTrace` turns it into no parent and the `links` mode. The processor passes `traceContextOf(message) ?? rootContext`. `processors.otel.int.spec.ts` covers a message without a trace context in both modes on the real SDK; it failed with `propagate` before the change.
- `compositeTracer` and `compositeMeter` removed with their specs and exports (Q103).
- Review fixes: `handleCommand.otel.int.spec.ts` covers 4.2 on the real SDK, inside an active HTTP span; Pino tests read back links added during a span, the ids on failed-span entries, and the absence of `parent_span_id` and `links`; the consistency spec gives Pino a synchronous destination; the command collector test change was reverted.

## Step 5. Command decide spans (2026-12-08)

Built. Not ticked in `todo.md`.

- Names: `emmett.command.result`, span `emmett.command.decide` (requires a target) and histogram `emmett.command.decide.duration` in `attributes.ts`.
- `commandHandlerCollector.decide(scope, commandType, decision)` runs one step in an INTERNAL child span `emmett.command.decide {type}` with `emmett.command.type` at start. After the decision it sets `emmett.command.result` (the result type in lower case), `event.count` and `event.types` with `target: 'currentSpan'`. It records the decide duration with the type and the result, or `error.type` when the step throws. A throw fails the decide span through the tracer; only the command span logs.
- `CommandHandler` wraps each step's `decision(state)` (decision middleware included) in `collector.decide`, so each retry attempt gets new decide spans. `decideCommandTypes` applies the spec rule: matching-length array by position, a single string, `name`, the function's name, `unnamed`. The command span's type and the handle duration are unchanged. The TODOs in `handleCommand.ts` and `handleCommandWithDecider.ts` are removed.
- Tests: command spec (4.5, 4.6 plus array length mismatch, 4.7, 4.9, append_and_stop, a throwing handler, totals stay on the command span), decider spec (4.3, 4.4, 4.10 single and several commands, 4.11), real SDK (4.8 in `handleCommand.otel.int.spec.ts`), and 4.1 in the new `observability/spanKinds.unit.spec.ts`.
- Reviews: `reviews/20261208T225622_step5_review.md` and `reviews/20261208T230014_step5_review.md`. First round: Step-1 and Standards-2 fixed. Second round was the last one, so its findings stay open.

Open:

- Plan (first review Step-2): plan step 5 says an explicit `observability.parent` "is the real parent in `links` mode". Spec r28 line 352 (Q101, Q102) says the reverse, and the code follows the spec. The plan sentence should be corrected.
- Second review Step-1: `DeciderCommandHandler` spreads `...handleOptions` after its own `commandType`, so a per-call `commandType` replaces each command's type on the decide spans and labels. The spec says the decider uses each command's type. Untested and not fixed.
- Minor, implementation: the decide type rule and the command span rule sit side by side in `handleCommand.ts` (they differ on purpose); 4.1 lives in a cross-module spec file instead of the module specs; the skip and append_and_stop tests check only `productId` of stored events; the decider tests share a `shoppingCartHandler` with `rejectOn` that only 4.11 needs.

## Step 6. Create spans and message payloads in Emmett core (2026-12-08)

Built. Not ticked in `todo.md`.

- Config: `EmmettObservabilityConfig` gets `includeMessagePayloads: boolean | Record<type, fields[]>` (`IncludeMessagePayloads`), `messageAttributes: (message) => attributes` (`MessageAttributesFunction`) and `spanPerAppendedMessage: boolean`. `EmmettInstrumentation` passes all three through. The event store setup accepts all three; command handler, processor and workflow setups accept the two payload options. The closest setup wins through the existing merge.
- Names: span `emmett.stream.message.append` (PRODUCER, requires a target). `EmmettAttributeTemplates.message.data = 'emmett.message.data.'`, declared as a template prefix in `EmmettTelemetryNaming`.
- Shared code: `observability/messagePayloads.ts` (internal) builds the payload attributes from the JSON form (Emmett's `JSONSerializer`, so dates become ISO strings and objects stay structured), applies the per-type list, calls `messageAttributes`, and on any throw returns no attributes and a `logFailure` that writes `{span}.attributes.exception` at warn inside the span. `observability/messageTraceContext.ts` holds `traceContextOf`, moved out of the processor collector.
- Store: `eventStoreCollector.messageCreationContext(scope, streamName, messageId, message)` returns the message's own trace context if it has one, the append span's context when `spanPerAppendedMessage` is false, or else records the create span (attributes as in the spec example, no destination) and returns its context. The in-memory store awaits it for each message before it reads `allEvents.length`, so global positions are still assigned synchronously.
- Payloads on the processor message span, the workflow span (`WorkflowCollectorContext.input`, optional) and the decide span (`collector.decide(..., command?)`). `DeciderCommandHandler` passes each step's command through a new public `HandleOptions.commands?: Command[]`, placed after the `...handleOptions` spread.
- Tests: in-memory store spec (5.1, 5.6, 5.9, 5.10, 5.12, 5.14, 5.16 and the extras), `inMemoryEventStore.otel.int.spec.ts` (5.1 on the real SDK), processor spec (5.2 processor side, 5.4, 5.11, 5.13, a throwing callback), decider spec (5.3, 5.15, callback, a throwing callback, payloads kept off the command span), workflow spec (5.3, callback, a throwing callback), CommandHandler spec (5.7, 5.8), `observability/messagePayloads.unit.spec.ts` (5.2, 5.5, 5.11 across append and processing), instrumentation and naming specs.
- Existing tests updated: the workflow OTel span count (now 5), and the two workflow tests plus one workflow processor test that read the append span's ids. Those three passed only because the test generator repeated its last id, so they now give the create spans their own ids.
- Open decision for Oskar: `HandleOptions.commands` is new public API. Following Q104 ("What's the value if we're passing commands"), `DeciderCommandHandler` may also need to leave it out of its own per-call options type.
- Review: two fresh reviewers (Step and Standards) were started, but their reports had not come back before this handoff. No review file has been saved.

### Step 6 review fixes (2026-12-08)

- Review `reviews/20261208T222328_step6_review.md`. Fixed: Step-1 (the in-memory append records the create spans first, then reads the stream version, checks it and writes with no await in between; a concurrent-append test guards this), Step-2 (default tests run without `includeMessagePayloads` in the setup or the instrumentation), Step-3 (a throwing `messageAttributes` drops only its own output; a payload serialisation error gets its own warning body), Step-5 (tests for null fields and missing data), Standards-1 (warning tests assert attributes and error), Standards-2 (collector-level tests for `messageCreationContext` and the `eventStoreObservability` defaults).
- Left for Oskar: Step-4 / Standards-3, the public `HandleOptions.commands`.

## Step 7. PostgreSQL: create spans, destination and lag (2026-12-09)

Not started: stopped before writing code, because two decisions are open. No files outside this one were changed.

What I checked:

- Processor spans have no way to get the source's destination. Only the consumer calls `processor.handle(messages, context)` (`consumers.ts:550`), and the batch and message spans start inside the processor (`processorCollector.startScope` and `startMessageScope`). The source never reaches the processor. Any route changes a public type: the `MessageSource` type, `MessageProcessor.handle`, the handler context, or the recorded message metadata. The poll span has no such problem, because the consumer holds the source.
- Appends never use a partition. `PostgresEventStore.appendToStream` has no partition option. The exported schema function `appendToStream` accepts `partition`, but its call to `appentToStreamRaw` passes only `expectedStreamVersion` and `databaseSchemaName` (`schema/appendToStream.ts`), so every message goes to `emt:default`. Criterion 6.14 ("an append with the schema `orders` and the partition `tenant-a`") has no public path to test.
- Not blocked, for the next attempt: the PostgreSQL consumer builds its source without a partition, so 6.12 needs a source built with `postgreSQLMessageSource({ pool, partition: 'tenant-a' })` and passed as `source`. Seeding `tenant-a` needs `emt_add_partition('tenant-a')` and `appentToStreamRaw` with `partition`. `countMessagesBetween` can subtract the `globalPosition` of the two parsed PostgreSQL checkpoints. `eventStoreCollector.messageCreationContext` takes no destination yet, so it needs one more parameter.

Decisions needed from Oskar:

1. How do processor batch and message spans get the destination that the source supplies? Recommendation: the source declares it as an optional `destination` field, next to `countMessagesBetween`. The consumer passes it to `processor.handle` as an optional third argument, and the processor collector puts it on both spans. Why: the spec says the source supplies the destination, only the consumer calls `handle`, and handler contexts stay unchanged. Cost: one optional field on `MessageSource` and one optional parameter on `MessageProcessor.handle`. For MongoDB in step 8, the field could also be a function of the message. Other routes: a context key, which every handler would then see, or a metadata field on each read message, which changes the shape of recorded messages.
2. What partition do PostgreSQL create spans report, and how is 6.14 tested? Recommendation: create spans report `emt:default`, the partition the store actually writes to. 6.14 then checks `orders.emt_messages` with `emt:default`. Why: the span reports what was written, and no new append API is needed. Once appends take a partition, the span reads it from the same value. The dropped `partition` in the schema function `appendToStream` would go into a separate issue. Other routes: fix the schema function and record create spans there (appending to a new partition first needs `emt_add_partition`), or add a partition option to the store's append (new public API, outside this work).

Decided by Oskar in Q108 (spec r30, plan r12), which replaces both recommendations above:

1. `MessageSource` gets two optional fields, `name` and `partition`. The consumer reads them from its source and puts them into the processor context it already passes to `handle`; the processor spans read them from there, and the poll span from the source. `handle` gets no new parameter and read message metadata doesn't change. The in-memory source sets `emt:in_memory` and `emt:default`, and so do the in-memory create spans.
2. A create span reports the partition the append uses: the one passed in, or the default. The schema function `appendToStream` passes its `partition` on to `appentToStreamRaw`, so 6.14 is tested through it.

### Step 7 attempt after Q108 (2026-12-09)

Built and green, with three decisions open from the review (below). Not ticked in `todo.md`.

- Core: `MessageSource` has optional `name` and `partition`; `MessageSourceOrigin` is `Pick<MessageSource, 'name' | 'partition'>`. The consumer puts them into the processor context as `context.messageSource` (only when the source sets one) and passes them to the poll span. The processor reads `partialContext.messageSource` for the batch span and hands it to `eachBatch`, so the message span and handlers get it under any processing scope. `HandlerContextRoot` forbids the key; `MessageHandlerContext`, `AnyMessageHandlerContext` and `PartialHandlerContext` declare it. `observability/destinationAttributes.ts` (internal) maps it to `messaging.destination.name` and `partition.id`. The in-memory source sets `InMemoryMessageSourceOrigin` (`emt:in_memory`, `emt:default`), and the in-memory store passes it to `messageCreationContext`, which takes an optional `writtenTo: MessageSourceOrigin`.
- PostgreSQL: the source sets `name` (`emt_messages`, schema-prefixed when set), `partition` (or `emt:default`), passes the partition to `readMessagesBatch`, and provides `countMessagesBetween` from global positions. The schema function `appendToStream` passes `partition` to `appentToStreamRaw` and takes an optional `messageCreationContext(messageId, message, writtenTo)`; the store passes one that records the create span through the collector. The store's setup already accepted the three options through `eventStoreObservability`.
- Tests: in-memory 6.22 and 6.23 replace the "no destination" assertions (collecting and real SDK); consumer spec covers a source with name and partition (poll, batch, message spans and the handler context) and a source without them. PostgreSQL e2e covers 6.1 to 6.6, 6.14 (through the schema function, schema `orders_<uuid>`) and the extras; the PostgreSQL consumer spec covers 6.7 to 6.13, 6.15 to 6.21 and poll tracing off. 6.10 uses `retry: NoRetries`, because default retries add `emmett.processor.retry.attempt = 1`; the span also carries `emmett.scope.main = true`. The lag tests call `consumer.stop()`, not `close()`, because `ObservabilitySpec` closes the consumer again and a second `close()` ends the shared pool of the connection string (existing behaviour, not changed).
- Reviews: `reviews/20261209T091129_step7_review.md` and `reviews/20261209T092008_step7_review.md`. Fixed: Step-3, Step-4 (PostgreSQL), Standards-2, Standards-3. Open, implementation: Step-6 (no in-memory test for 6.15).

Decisions needed from Oskar:

1. Step-1 (spec): a PostgreSQL source with a partition counts lag from global positions, which are shared by all partitions, so messages in other partitions are counted too (for example 9 instead of 1). Accept and document it, or record no lag for a source with a non-default partition?
2. Step-2 / Standards-1 (spec): the context key `messageSource` (shape `{ name, partition }`) and the public names `MessageSourceOrigin` and `InMemoryMessageSourceOrigin`. The key can't be top-level `partition`, because the PostgreSQL processor context already has `partition` (its checkpoint partition). A user context that already declares `messageSource` stops compiling.
3. Step-5 (plan): the schema function `appendToStream` gets a public `messageCreationContext` option and `AppendToStreamMessageCreationContext` type, which is how 6.14 records create spans through it. Keep it public, or another route?

### Step 7 follow-up (2026-12-09)

- Oskar said "then try it" to moving create spans into the store: `getPostgreSQLEventStore().appendToStream` now records each create span (table with schema, partition `emt:default`) before it calls the schema function and puts `messageId`, `traceId` and `spanId` into the message metadata, which the schema function spreads last. A message that already holds a trace context keeps it and gets no create span (6.3 passes). `messageCreationContext` and `AppendToStreamMessageCreationContext` are gone; the schema function still passes `partition` to `appentToStreamRaw`.
- 6.14 is tested through the store with schema `orders_<uuid>` and `emt:default`. The store's `AppendToStreamOptions` (`emmett/src/eventStore/eventStore.ts:248-256`) has no partition, so a create span for `tenant-a` is not reachable through the store; the store reports `emt:default`, which is the partition it writes to. The pass-through is covered by the 6.12 test.
- In-memory 6.15 test added (review Step-6).
- `observability/destinationAttributes.ts` renamed to `messageSourceAttributes.ts`, function `messageSourceAttributes`.
- Still for Oskar: the lag over-count, the `messageSource` context key and the `MessageSourceOrigin` / `InMemoryMessageSourceOrigin` names.

### Step 7 after Q109 (2026-12-09)

Built test-first. Not ticked in `todo.md`: two decisions are open (below).

- Context key: `messageSource` typed inline as `Pick<MessageSource, 'name' | 'partition'>`; `MessageSourceOrigin` and `InMemoryMessageSourceOrigin` removed, the in-memory values are a non-exported `inMemoryOrigin` in the source and in the store.
- Clock: Emmett's `taskProcessing/clock.ts` has `Clock`, `systemClock` (milliseconds since 1970, the existing calculation) and the `unrefTimer` helper. Almanac's `systemClock` uses a copy of the same calculation; Emmett does not import it. Emmett exports its own `systemClock` and `Clock` from `observability/index.ts`, where the Almanac `systemClock` re-export was. The task processor, the processors (`BaseMessageProcessorOptions`) and the in-memory store take `clock?`.
- `timestamp?: Date` is in `CommonRecordedMessageMetadata`. The in-memory store sets it from its clock. PostgreSQL `readStream` and `readMessagesBatch` select `created` into it.
- Lag: `countMessagesBetween` may return a promise. The PostgreSQL source counts with a query (`schema/countMessagesBetween.ts`) with the poll's conditions. The processor keeps the last handled message's `timestamp` and exposes the optional `lastHandledMessageAge()`; the consumer registers a second gauge, `EmmettMetrics.processor.lagDuration`, that reads the snapshot the lag gauge started in the same collection, so the last checkpoint is still read once per collection.
- Tests: 6.24, 6.26, 6.27 and the uncommitted-transaction extra (PostgreSQL consumer spec), 6.28 (in-memory), 6.29 (both clocks), 6.30 (task processor), the no-timestamp extra (consumer spec), and a PostgreSQL read test that `timestamp` equals `created`. Existing tests that compare whole metadata now include `timestamp`.

Decisions needed from Oskar:

1. The name `emmett.processor.lag.duration` breaks the rule "a name is never also a namespace" (spec, Naming rules, Q4), because `emmett.processor.lag` exists. Almanac's naming check fails every test that records both gauges: "name \"emmett.processor.lag\" must not also be the namespace of \"emmett.processor.lag.duration\"". Almanac's own spec uses `emmett.processor.lag` with `emmett.processor.lag.max` as its example violation. With a temporary name the full unit suite and the PostgreSQL package pass; with the decided name, 8 unit tests fail on this check alone.
2. PostgreSQL setting `created` from the store's clock (6.25, and the store-clock part of 6.26) needs a new append function: `emt_append_to_stream_v_0_43_0` inserts without `created`, and functions are created only when missing, so existing databases need a new function version and a migration. Plan and spec say no migration only for the count. Not built; the store has no `clock` option yet, and 6.26 uses the `created` value the database set.


### Step 7 after Q110 (2026-12-09)

- Both decisions above are settled by Q110. The gauge is now `emmett.processor.lag.count` (`EmmettMetrics.processor.lag.count`), next to `emmett.processor.lag.duration` (`EmmettMetrics.processor.lag.duration`). The sample dashboards and READMEs use `emmett_processor_lag_count`. The Q4 naming failures are gone.
- On append, the PostgreSQL store (new `clock?` option) and the in-memory store set `timestamp` in each message's metadata from their clock. A passed-in `timestamp` is kept. The SQL append function, the tables and the migrations are unchanged. On read, PostgreSQL parses the metadata string into a `Date` and falls back to `created` when the value is missing or not a valid date (`recordedTimestamp` in `schema/typing.ts`).
- Tests: 6.25 and 6.31 (e2e spec), 6.32 (`readStream` and `readMessagesBatch` specs, rows inserted with SQL), a copy of 6.31 for the in-memory store, and 6.26 and 6.27 now take the handled message's time from a store clock. The before-commit hook now receives `timestamp`, so the e2e comparison no longer drops it.
- Still open: the callback-order comment in `consumerCollector.ts` (left as it is). `almanac/TELEMETRY_NAMING.md:52` still mentions `emmett.processor.lag` (with the unit `{event}`); step 8 rewrites that document.

### Step 7 after Q111 (2026-12-09)

- `emt_append_to_stream_v_0_43_0` takes `v_message_timestamps timestamptz[]` after `v_message_kinds` and writes `COALESCE(timestamp, now())` into `created`. The legacy text-schema `emt_append_to_stream` is unchanged: `callAppendToStream` never calls it; it exists only for rc.2 app versions.
- New 0.43.0 migration `emt:postgresql:eventstore:0.43.0:add-message-timestamps-append`. When the function exists, the migration drops the old `emt_append_to_stream_v_0_43_0` overload and creates the new one. It is listed in `migrations_0_43_0` and in the named-schema list of `eventStoreSchemaMigrationsFor`. Nothing changed in 0_44_0.
- `appentToStreamRaw` passes `metadata.timestamp ?? null` and leaves `timestamp` out of `message_metadata`. The store still fills it from its clock or keeps a passed-in value. Reads take `timestamp` from `created`; `recordedTimestamp` is gone.
- Open: `0_44_0.snapshot.int.spec.ts` "0.44.0 schema is the latest one" now fails, because it snapshots the current schema migration. The hard rule says not to touch 0_44_0, so it is left for Oskar.
- Resolved: Oskar approved regenerating the 0.44.0 snapshot; it was regenerated and committed in d6e22fc0. Nothing else changed in 0_44_0.

### Step 7 after Q113 and Q114 (2026-12-09 to 2026-12-10)

- `toTimestamp` in `emmett/src/validation/dates.ts` keeps a valid `Date`, or a string equal to its own `toISOString()`; anything else gives undefined, and the store uses its clock. It never throws. The PostgreSQL store, `appentToStreamRaw` and the in-memory store use it, so a string or bad value no longer breaks the append or the in-memory lag gauges.
- PostgreSQL reads take `timestamp` from the stored metadata when `toTimestamp` accepts it, otherwise from `created`, so rows stored before the upgrade keep the caller's time.
- Tests: 6.33, 6.34 (PostgreSQL and in-memory), 6.35 (`readStream` and `readMessagesBatch`), `toTimestamp` unit tests, PostgreSQL lag for a processor with no stored checkpoint, and Almanac clock branch and re-anchor tests.
- Reviews: 20261209T165423 (two spec findings, decided as Q113; two test gaps, fixed) and 20261209T173239 (one finding, decided as Q114, fixed). Committed as 7e306363 and pushed. Step 7 ticked.

## Step 8. SQLite, MongoDB, EventStoreDB and the telemetry naming document (2026-12-10)

Done. Ticked in `todo.md`.

### SQLite (7.1 to 7.3)

- The store (new `clock?` option) records a PRODUCER create span for each appended message with `messaging.destination.name` = `emt_messages` (schema-prefixed when a schema is set) and `messaging.destination.partition.id` = `emt:default`, and puts `messageId`, `traceId`, `spanId` and `timestamp` into the metadata. A message that already holds a trace context keeps it and gets no create span. As in PostgreSQL, the span is built from the stored (downcast) form of the message. The three setup options come through `eventStoreObservability`, as in PostgreSQL.
- Timestamps: the append writes the metadata `timestamp` (or the store clock) into `created`, as `YYYY-MM-DD HH:MM:SS.SSS` in UTC, and leaves it out of the stored metadata. Reads take a valid metadata `timestamp` first, then `created` (`schema/messageRows.ts`).
- The message source sets `name` and `partition` and provides `countMessagesBetween` (`schema/countMessagesBetween.ts`), a `COUNT(*)` with the poll's conditions. The count and `readLastMessageGlobalPosition` run on the reader connection (`{ readonly: true }`). Without it, collecting the gauge waited for the writer connection that the processor holds during a batch. This changes the connection the existing last-checkpoint read uses.
- `qualifiedMessagesTableName` lives in `schema/typing.ts`, next to the table names, as in PostgreSQL.
- Tests: sqlite3 e2e "create spans" (7 tests, including the downcast form) and "timestamp" (6 tests); one create span and clock test each for D1 and Durable Object; consumer "messaging destination" (2 tests) and "processor lag" (count, count with no handled message, duration 30); `readMessagesBatch` and 0.43.0 migration tests read `created`. All pass.

### MongoDB (8.1 to 8.5)

- The store (new `clock?` option) records create spans with the collection name as `messaging.destination.name`; there is no partition. It writes `timestamp` into the metadata.
- The consumer passes the collection name to its source only for single-collection storage, through the new exported `singleCollectionName(storage)`; a store with a collection per stream type sets no destination. MongoDB records no lag, because its checkpoint is a change stream resume token.
- Tests: e2e "create spans" (6 tests, including `emt:streams`) and "timestamp" (4 tests); consumer "messaging destination and lag" (single collection, per stream type, no lag collected while a handler is paused); `singleCollectionName` unit tests (string form, object with and without a collection name, other storage). All pass.

### EventStoreDB (9.1 to 9.6)

- The store (new `clock?` option) records create spans with `$all` as the destination and writes `timestamp` into the metadata. Reads fall back to the recorded event's `created` when the metadata has no valid `timestamp`. The message id is generated from the original message before the downcast.
- The source sets `name` to the subscribed stream or `$all`. A stream consumer provides `countMessagesBetween` as a difference of revisions (no position counts from -1). A `$all` consumer provides none, so it records no lag.
- Tests: observability "create spans" (5 tests) and "timestamp" (5 tests, including the raw event fallback to `created`); consumer "messaging destination and lag" ($all, stream, lag 3, lag 5 with no handled message, duration 30, no lag for `$all` collected while a handler is paused). The test event types are `CatalogItemAdded` and `CatalogItemRemoved`, so they don't reach the projection tests that share `$all`. Each lag test uses its own `processorId`, so a stored checkpoint isn't reused. All pass.

### Telemetry naming document (10.1 to 10.3)

- `almanac/TELEMETRY_NAMING.md` is rewritten from the spec: naming rules, the messaging layer, span status, processor lag (including which consumers record none), forwarders, logs, how Almanac helps and how Emmett applies the rules. Each rule is an instruction with an example, a short reason and a permalink.

### Fixes from the first review (`reviews/20261210T115434_step8_review.md`)

- The MongoDB and EventStoreDB `$all` no-lag tests collect metrics while a handler is paused, so a lag source would make them fail (checked by adding one; both went red).
- SQLite lag test for a processor that has not handled a message yet (count 5).
- SQLite builds the create span from the stored (downcast) form, as PostgreSQL does; a new test fails with the old order. The in-memory store still uses the domain form.
- `qualifiedMessagesTableName` moved to SQLite `schema/typing.ts`.
- EventStoreDB builds `writtenTo` inside the append, so the package entry no longer reads `$all` during a circular import.
- `singleCollectionName` unit tests.
- `TELEMETRY_NAMING.md`: removed the claims without a source (Prometheus underscores, nested-object backends, the exporter adding units); the batch destination line now quotes `messaging-spans.md:447`; the log rule now relies on `events.md:74-80`. Two `events.md` links pointed at the wrong lines and were fixed (`:81-83`, `:43-46` and `:58`), and the Set Status link is now a line permalink. Every quoted line link was checked against the pinned upstream files.
- Checks: `npm run agent:check` passed; `npm run test:unit` passed (2754 tests); targeted specs pass.

### Shared test changes

- The emmett-tests e2e specs for SQLite, MongoDB and EventStoreDB, and the driver specs that compare whole metadata, now expect `timestamp`.

### Fixes from the second review (`reviews/20261210T122823_step8_review.md`) and Q115

- Q115: Oskar decided that create spans describe the stored (downcast) message across every store. `inMemoryEventStore` now downcasts once before `messageCreationContext` and uses post-downcast `messageId` and `timestamp`, with a new unit test covering in-place downcast.
- SQLite: `SQLiteEventStore.ts` now pushes the already-downcast `storedEvent` with `toTimestamp(storedMetadata?.timestamp) ?? timestamp` and passes `schema: undefined` to `schema/appendToStream.ts`, so `downcast` runs once per appended message instead of twice. Covered by an in-place downcast test.
- MongoDB: `mongoDBEventStore.ts` now reads `messageId` and `timestamp` from `storedEvent.metadata` after `downcastRecordedMessage`. Covered by an e2e test.
- `TELEMETRY_NAMING.md:55`: replaced the unsourced Prometheus `_total` claim with the actual reasons in `naming.md:340-358` (monotonic sums and delta backends).
- SQLite `readMessagesBatch`: the stored-metadata `timestamp` test now also asserts `readAllMessages()`.

