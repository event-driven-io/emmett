# Plan: Telemetry names and messaging conventions for Emmett and Almanac

Revision: 19. Built from spec r37.

Spec: `spec.md`. Q&A: `qa.md`.

## Terms

- Create span: the PRODUCER span `emmett.stream.message.append {message type}` recorded for each appended message inside the append span; its context becomes the message's creation context.
- Creation context: the trace and span id stored in a message's metadata when it is appended.
- Decide span: the INTERNAL span `emmett.command.decide {command type}` for one handler or command inside `emmett.command.handle`.
- Batch span and message span: `emmett.processor.handle` (CONSUMER) for one batch, and `emmett.processor.message.handle` (CONSUMER) for one message of a reactor.
- Destination: `messaging.destination.name`, the place a consumer reads from, such as `emt_messages`; the partition is `messaging.destination.partition.id`.
- Last handled position: the position of the last message a processor handled, kept in memory for lag.
- Closest setup: of `EmmettInstrumentation` and a store's, handler's, processor's or workflow's setup, the one nearest the span wins.
- `links` and `propagate`: the processor propagation modes; `links` is the default.
- `ObservabilitySpec`: Almanac's test seam with the collecting tracer, meter and logger.

---

## Step 1. Almanac names, span kinds, span status and correlation ids

```text
Use the `implement-step` skill.

What to build
Almanac's naming check accepts a name inside an OpenTelemetry namespace only if Almanac defines it, plus `error.type`, `exception.*` and the names an author lists in `externalNames`; a definition can declare a template prefix such as `emmett.message.data.`. `MessagingAttributes` holds only semantic conventions v1.45.0 names (`messaging.system.name` instead of `messaging.system`; the made-up correlation and causation names go, and `messaging.message.body.size` is removed until forwarders set it). A span definition can declare the kind `client`, `producer` or `consumer`; the OpenTelemetry tracer passes it to the SDK and the collecting tracer records it. A successful span keeps status Unset (the OpenTelemetry tracer stops setting Ok; the Pino tracer writes `otel.status_code: 'UNSET'`). `ObservabilityScope.setStatus({ code: 'error', error })` marks a span failed without throwing: it follows `attributeTarget` like `setAttributes` and takes the same `target` option; `ActiveSpan` gets a required `setStatus`, implemented by the OpenTelemetry, Pino, console, composite, collecting and noop tracers; the collecting tracer records the status and `error.type`. Correlation and causation ids are written as `{prefix}.message.correlation_id` and `{prefix}.message.causation_id` by span attributes, the OpenTelemetry logger, the log formatter and the Pino tracer. Every scope span carries the correlation and causation ids from its context, generated ones included (Q86). Scope options take a per-call prefix, and Emmett passes `emmett` when it starts a span under a caller's scope (Q95). Failed spans get `{prefix}.error.code` instead of the hard-coded `almanac.error.code` (Q96). `{prefix}.scope.type` is removed from `scopeAttributes`. Almanac's meter gets an observable gauge (a callback read at collection, which may return a promise, as OpenTelemetry's observable callbacks may); the collecting meter calls it when a test collects metrics, and the test awaits that collection, so it can collect while the code under test is still running. Almanac's OpenTelemetry testing module, in the regular `otel` entry, gets the in-memory exporter helper, and `otelAssertions` gets kind and link assertions; Almanac declares `@opentelemetry/context-async-hooks` as an optional peer dependency (Q97). Almanac's attribute value type accepts objects and arrays of objects, and the OpenTelemetry, Pino, console and collecting tracers record them as structured values. Emmett's existing OpenTelemetry specs (`workflowCollector.otel.int.spec.ts`, `emmettInstrumentation.int.spec.ts`, `emmettInstrumentation.node.int.spec.ts`) use the new in-memory exporter helper instead of building it by hand.

Context
- `src/packages/almanac/src/naming/telemetryNaming.ts` (`telemetryNameViolations`, `OpenTelemetryNamespaces`, `standardNamespaces`) and `src/packages/almanac/src/testing/namingAssertions.ts`.
- `src/packages/almanac/src/attributes/attributes.ts` (`MessagingAttributes`, `scopeAttributes`).
- `src/packages/almanac/src/tracers/span.ts` (`ActiveSpan`, `StartSpanOptions`), `tracers/compositeTracer.ts`, `providers/console/consoleTracer.ts`, `providers/otel/otelTracer.ts:55-125` (parent and link handling, Ok status, error path), `providers/pino/pinoTracer.ts:59-80`, `testing/collectingTracer.ts:55-65`.
- `src/packages/almanac/src/scopes/scope.ts` (`ObservabilityScope`, `setAttributes` targets at 187-199, context ids at 170-180).
- `src/packages/almanac/src/providers/otel/otelLogger.ts:32-37`, `loggers/formatters/otelLogFormatter.ts:33-38`, `providers/pino/pinoTracer.ts:41-50`.
- `src/packages/almanac/src/meters/meter.ts`, `meters/compositeMeter.ts`, `providers/otel/otelMeter.ts`, `testing/collectingMeter.ts`.
- `src/packages/almanac/src/providers/otel/otelTesting.ts`.
- Emmett uses `MessagingAttributes.system` and the correlation names (`src/packages/emmett/src/observability/attributes.ts`, the collectors); update those uses to the new constants so Emmett still compiles and its tests pass.
- `src/packages/almanac/src/attributes/attributes.ts:29-35` (`TelemetryAttributeValue`).
- `src/packages/emmett/src/workflows/observability/workflowCollector.otel.int.spec.ts` and `src/packages/emmett/src/observability/otel/emmettInstrumentation*.int.spec.ts` (hand-built exporters).

Similar code
- `telemetryNaming.unit.spec.ts` for name-check tests; `otelTracer.unit.spec.ts` and `otelTracer.int.spec.ts` for exported-span tests; `collectingTracer.unit.spec.ts`; `meter.unit.spec.ts` and `otelMeter.unit.spec.ts` for meter tests; `scope.unit.spec.ts` for scope and target tests.
- Status rules: `research/raw/otel/spec_trace_api.md:583-622`; Eventuous `research/raw/eventuous/ActivityExtensions.cs:31-44`.

Blocked by
None.

Acceptance criteria
1. A library author gets names, span kinds, span status and correlation ids from Almanac that follow OpenTelemetry, and a name check that rejects names OpenTelemetry doesn't define.
- 1.1. (was 1.1) GIVEN naming with the prefix `emmett` WHEN the name check runs on the attribute `messaging.message.correlation_id` THEN it reports a violation saying the name is not defined in the `messaging` namespace.
- 1.2. (was 1.2) GIVEN the same naming WHEN the name check runs on `messaging.system` THEN it reports a violation.
- 1.3. (was 1.3) GIVEN the same naming WHEN the name check runs on `messaging.system.name`, `messaging.destination.partition.id`, `error.type` and `exception.message` THEN it reports no violation.
- 1.4. (was 1.5) GIVEN a span with the attribute `emmett.message.data.productId` WHEN the naming assertions run THEN they report no violation, because `emmett.message.data.` is a template prefix and the key after it is the message's field name as written. (Q44, Q47)
- 1.5. (was 1.6) GIVEN a span with the attribute `emmett.message.data` WHEN the naming assertions run THEN they report a violation, because a template prefix is never a name. (Q4, Q44, Q47)
- 1.6. (was 1.7) GIVEN naming with `externalNames: ['messaging.kafka.message.key']` WHEN the name check runs on `messaging.kafka.message.key` THEN it reports no violation, and on `messaging.kafka.message.offset` it reports one. (Q79)
- 1.7. (was 3.1) GIVEN a span definition `emmett.processor.handle` with the kind `consumer` WHEN it is started through Almanac's OpenTelemetry tracer THEN the exported span has the kind CONSUMER.
- 1.8. (was 3.2) GIVEN a span definition with the kind `client` WHEN it is started through Almanac's OpenTelemetry tracer THEN the exported span has the kind CLIENT.
- 1.9. (was 3.3) GIVEN a span definition with the kind `producer` WHEN it is started through Almanac's OpenTelemetry tracer THEN the exported span has the kind PRODUCER.
- 1.10. (was 3.4) GIVEN a span definition without a kind WHEN it is started through Almanac's OpenTelemetry tracer THEN the exported span has the kind INTERNAL. This protects existing behaviour.
- 1.11. (was 3.5) GIVEN a span definition with the kind `consumer` WHEN it is started through the collecting tracer used in tests THEN the collected span shows the kind `consumer`.
- 1.12. (was 3.6) GIVEN a span started through Almanac's OpenTelemetry tracer WHEN its callback returns without throwing THEN the exported span has status Unset, not Ok. (Q77)
- 1.13. (was 3.7) GIVEN a span started through Almanac's OpenTelemetry tracer WHEN the code calls `scope.setStatus({ code: 'error', error })` with an `EmmettError` and returns without throwing THEN the exported span has status Error, `error.type` set to the error's type, and `{prefix}.error.code` when the error has a code, as a thrown error gives. The collecting tracer records status Error and the same `error.type`. With the default `attributeTarget`, calling it on a child scope also gives the main span status Error. (Q77, Q87, Q89)
- 1.14. (was 12.3) GIVEN Almanac scopes with the prefix `almanac` WHEN a scope with a correlation id logs through the OpenTelemetry logger, the log formatter or the Pino tracer THEN the record has `almanac.message.correlation_id`, and no attribute named `messaging.message.correlation_id` or `messaging.message.causation_id`.

Tests
- 1.1: rejects messaging.message.correlation_id as undefined in the messaging namespace - asserts one violation naming the namespace
- 1.2: rejects the deprecated messaging.system - asserts one violation
- 1.3: accepts registry names, error.type and exception.message - asserts no violations for the four names
- 1.4: accepts a key under a declared template prefix - asserts no violation for emmett.message.data.productId
- 1.5: rejects a template prefix used as a name - asserts a violation for emmett.message.data
- 1.6: accepts listed external names only - asserts messaging.kafka.message.key passes and messaging.kafka.message.offset fails
- 1.7: exports a consumer span definition as CONSUMER - asserts SpanKind.CONSUMER on the exported span
- 1.8: exports a client span definition as CLIENT - asserts SpanKind.CLIENT
- 1.9: exports a producer span definition as PRODUCER - asserts SpanKind.PRODUCER
- 1.10: exports a span definition without a kind as INTERNAL - asserts SpanKind.INTERNAL
- 1.11: collects the declared kind - asserts the collected span's kind is consumer
- 1.12: leaves a successful span unset - asserts the exported status code is UNSET
- 1.13: marks a span failed through setStatus without throwing - asserts status ERROR, error.type, almanac.error.code (the scope's prefix) on the exported span, the same on the collected span, and ERROR on the main span when called on a child scope
- 1.14: writes correlation ids under the configured prefix - asserts almanac.message.correlation_id on OTel logger, log formatter and Pino records, and no messaging.message.correlation_id or causation_id
- extra: setStatus on the noop and composite tracers - covers composite forwarding to every tracer and noop doing nothing
- extra: setStatus with target currentSpan on a child scope - covers the main span keeping status Unset
- extra: Pino tracer writes UNSET on success and ERROR after setStatus - covers both records
- extra: observable gauge callback - covers the OTel meter registering it, the composite meter forwarding it, the collecting meter calling an async callback on an awaited collect, and attributes
- extra: an Emmett operation under a caller's scope with the default prefix - covers emmett.message.correlation_id on the Emmett span and almanac.message.correlation_id on the caller's span
- extra: a thrown EmmettError with a code on an Emmett span - covers emmett.error.code and no almanac.error.code
- extra: a scope span with a generated correlation id and no Emmett setter - covers almanac.message.correlation_id and almanac.message.causation_id on the span
- extra: naming check on a name outside any OpenTelemetry namespace - covers it passing unchanged
- extra: messaging.message.body.size is not defined - covers MessagingAttributes no longer having it
- extra: object and array-of-object attribute values - covers the exported OTel attribute, the Pino record, the console line and the collected span keeping the structure

Existing tests this step breaks
Tests that expect status Ok, `messaging.system`, `messaging.message.correlation_id` or `{prefix}.scope.type`: update them. Emmett tests that assert `messaging.system` or the old correlation names: update them to the new names. The three Emmett OpenTelemetry specs: switch to the helper, keeping their assertions.
```

---

## Step 2. Emmett names, failure status and logs

```text
Use the `implement-step` skill.

What to build
Every Emmett name follows the spec's "Emmett names", "Metrics" and "Logs" decisions: the renamed attributes and metrics, `{message}` units, `error.type` on duration metrics only when an operation fails, and no `*.status` attribute or label anywhere (`emmett.command.status`, `emmett.stream.read.status`, `emmett.stream.append.status`, `emmett.stream.aggregate.status`, `emmett.processor.status` and `emmett.workflow.status`). `emmett.processor.result` keeps the handler's answer on the batch span. `emmett.scope.type` and the attribute `emmett.processor.lag` are removed. Append, read, aggregate, command, projection and workflow spans carry no `messaging.` attribute. Correlation and causation ids use `emmett.message.correlation_id` and `emmett.message.causation_id`. Each failure is logged once, as the spec's "Logs" section says. The sample Grafana dashboards, READMEs, the observability and error-handling guides, the Prometheus alert rule snippets with their tests, and the samples' integration tests use the new names, and failure panels filter on `error_type`. The processor's answer moves from `emmett.processor.status` to `emmett.processor.result` with the values `ack`, `skip` and `stop` in lower case. A batch that fails, whether the handler throws or returns `stop({ error })`, marks the message, batch and deliver spans with status Error and `error.type` through `setStatus`, and the processor and delivery durations get `error.type`; where `storeCheckpointResult.success` is false, a TODO to handle it is added (`processors.ts:1080`). `emmett.processor.checkpoint.after` is set once the checkpoint is stored. The `emmett.consumer.read` span starts when a read begins and ends when it ends, is not made the active span, and `emmett.consumer.read.duration` is removed. The poll span and `emmett.consumer.poll.duration` cover one fetch from the store: the polling message source records them around `readBatch`, with the poll tracing the consumer passes in an optional field of its read options, which custom sources may ignore; the processor count is read when each poll starts, as today for each batch (`consumers.ts:604`); a failing fetch ends the poll with status Error and `error.type`; deliver spans no longer nest under the poll: each is a root span, recorded when `pollTracing` is `active` or `verbose` and not when it is `off`, while `emmett.consumer.deliver.duration` is recorded in every mode (Q93); `emmett.consumer.poll.wait.duration` moves to the deliver span.

Context
- `src/packages/emmett/src/observability/attributes.ts` (constants) and `attributes.unit.spec.ts` (constants naming test).
- Collectors: `eventStore/observability/eventStoreCollector.ts`, `commandHandling/observability/commandHandlerCollector.ts`, `workflows/observability/workflowCollector.ts`, `processors/observability/processorCollector.ts`, `consumers/observability/consumerCollector.ts`, `eventStore/projections/handleInlineProjections.ts:44-63`.
- PostgreSQL inline projection refusal: `src/packages/emmett-postgresql/src/eventStore/projections/postgreSQLProjection.ts:186`.
- Dashboards: `samples/webApi/expressjs-with-postgresql/docker/observability/grafana/dashboards/emmett.json` and the honojs copy; sample READMEs; `src/docs/guides/observability.md`; `src/docs/snippets/observability/*.test.yml`.
- Processors: `src/packages/emmett/src/processors/processors.ts` (result at 1086-1089, checkpoint store at 1063-1083, `handleBatch` returning `stoppedBy(err)` at 1203-1216, retries at 1170-1197).
- Consumers: `consumers/consumers.ts` (delivery at 525-563, poll at 600-615, read recording at 351-362), `consumerReadRetry.ts:125-170`, `consumers/observability/consumerCollector.ts` (`tracePoll` at 84-114, `traceDelivery` at 134-158), `consumers/messageSources/pollingMessageSource.ts:110-130`.
- Sample tests: a new unit test in `src/packages/emmett/src/observability/` reads `samples/webApi/*/docker/observability/grafana/dashboards/emmett.json`, `src/docs/guides/` and `src/docs/snippets/observability/`.

Similar code
- The existing collector unit specs and the `*.observability.unit.spec.ts` files, which assert through `ObservabilitySpec`.
- The exception log rules already in `commandHandlerCollector.ts:133` (no log when the caller passes a scope) and the debug level for version conflicts in command handling.
- `processors.observability.unit.spec.ts`, `consumers.unit.spec.ts`, `consumerCollector.unit.spec.ts`, `pollingMessageSource.unit.spec.ts`; the step 1 in-memory exporter helper for the read span timing.
- OpenTelemetry receive and client duration: `research/raw/otel/messaging_messaging-spans.md:237`, `messaging_messaging-metrics.md:68`.

Blocked by
Step 1.

Acceptance criteria
2. A user finds each Emmett fact under one name that says what it is, reads failures and the handler's answer from span status, `error.type` and `emmett.processor.result`, sees each poll and read as what it measures, and sees each failure logged once.
- 2.1. (was 1.4) GIVEN every name in Emmett's attribute, metric and span constants WHEN Emmett's naming tests run THEN they report no violation.
- 2.2. (was 10.1) GIVEN an append of 2 messages to `shopping_cart-123` at version 4 WHEN it succeeds THEN the append span has `emmett.stream.name = shopping_cart-123`, `emmett.stream.append.message.count = 2`, `emmett.stream.version.after = 6` and status Unset, and no attribute starting with `messaging.`.
- 2.3. (was 10.2) GIVEN a stream `shopping_cart-123` with 3 messages of the types `ProductItemAdded` and `ShoppingCartConfirmed` WHEN it is read THEN the read span has `emmett.stream.name`, `emmett.stream.read.message.count = 3` and `emmett.stream.read.message.types = [ProductItemAdded, ShoppingCartConfirmed]`, and no attribute starting with `messaging.`.
- 2.4. (was 10.3) GIVEN a stream WHEN it is aggregated THEN the aggregate span has no attribute starting with `messaging.`.
- 2.5. (was 10.4) GIVEN a command `AddProductItem` whose decision returns 1 event WHEN it is handled THEN the command span has `emmett.command.type = AddProductItem`, `emmett.command.event.count = 1` and `emmett.command.event.types = [ProductItemAdded]`, and no attribute starting with `messaging.`.
- 2.6. (was 10.5) GIVEN an inline projection and an async projection WHEN each handles events THEN their `emmett.projection.handle` spans have no attribute starting with `messaging.`.
- 2.7. (was 10.6) GIVEN a workflow WHEN it handles an input THEN the workflow span has no attribute starting with `messaging.`.
- 2.8. (was 10.7) GIVEN a read, an append and an aggregation WHEN their spans end THEN they have `emmett.stream.operation` set to `read`, `append` and `aggregate`. This protects existing behaviour (Q37, Q43).
- 2.9. (was 12.1) GIVEN a command handled in a scope with the correlation id `corr-1` and the causation id `cmd-1` WHEN it appends events THEN the command span and the append span have `emmett.message.correlation_id = corr-1` and `emmett.message.causation_id = cmd-1`.
- 2.10. (was 12.4) GIVEN an Emmett command scope with the correlation id `corr-1` and the causation id `cmd-1` WHEN it logs THEN the record has `emmett.message.correlation_id = corr-1` and `emmett.message.causation_id = cmd-1`.
- 2.11. (was 18.3) GIVEN a consumer WHEN it delivers a batch to the processor `cart-summary` THEN the deliver span and the delivery duration metric have `emmett.processor.id = cart-summary`.
- 2.12. (was 18.4) GIVEN a reactor WHEN it handles a batch of `ProductItemAdded` and `ShoppingCartConfirmed` THEN the batch span has `emmett.processor.batch.message.types = [ProductItemAdded, ShoppingCartConfirmed]`.
- 2.13. (was 18.5) GIVEN an inline PostgreSQL projection whose lock is held by another instance WHEN 2 events, `msg-1` and `msg-2`, are appended to `shopping_cart-123` at positions 1 and 2 and the projection is refused THEN the projection span has `emmett.projection.event.count = 2`, `emmett.projection.event.ids = ["msg-1", "msg-2"]`, `emmett.projection.stream.names = ["shopping_cart-123", "shopping_cart-123"]` and `emmett.projection.stream.positions = ["1", "2"]`, with the positions as strings as today.
- 2.14. (was 18.6) GIVEN a workflow whose stream `order_workflow-123` is at version 3 WHEN the workflow handles an input and appends 2 messages THEN the workflow span has `emmett.stream.name = order_workflow-123`, `emmett.stream.version.before = 3` and `emmett.stream.version.after = 5`, as the command span does. (Q38)
- 2.15. (was 18.7) GIVEN a reactor whose handler throws for the message `msg-1` of type `ProductItemAdded` WHEN the failure is logged THEN the log has `emmett.message.id = msg-1`, `emmett.message.type = ProductItemAdded`, `emmett.stream.name` and `emmett.stream.position`, and no attribute starting with `messaging.`.
- 2.16. (was 18.8) GIVEN Emmett's attribute constants WHEN they are listed THEN none of these names exists: `emmett.stream.append.batch_size`, `emmett.stream.read.event.count`, `emmett.stream.read.event.types`, `emmett.event.type`, `emmett.processor.batch.size`, `emmett.processor.event_types`, `emmett.projection.event_count`, `emmett.projection.message_ids`, `emmett.consumer.batch_size`, `emmett.consumer.processor_count`, `emmett.consumer.read.messages`, `emmett.consumer.delivery.processor_id`, `emmett.consumer.read.duration`, `emmett.scope.type`, `emmett.command.status`, `emmett.stream.read.status`, `emmett.stream.append.status`, `emmett.stream.aggregate.status`, `emmett.processor.status` and `emmett.workflow.status`. (Q26, Q72)
- 2.17. (was 18.9) GIVEN Emmett's attribute constants WHEN they are listed THEN none of these names exists: `emmett.workflow.stream_position` and `emmett.workflow.state_rebuild.event_count`, whose facts the workflow span records under the names in 2.14, and the attribute `emmett.processor.lag`, whose fact the lag gauge records. (Q38, Q84)
- 2.18. (was 19.1) GIVEN an append of 2 `ProductItemAdded` messages WHEN it succeeds THEN the counter `emmett.stream.append.messages`, unit `{message}`, goes up by 2 with `emmett.message.type = ProductItemAdded`.
- 2.19. (was 19.2) GIVEN a read of 3 messages WHEN it succeeds THEN the counter `emmett.stream.read.messages`, unit `{message}`, goes up by 3 in total, one per message with its `emmett.message.type`.
- 2.20. (was 19.3) GIVEN an append of 2 messages and a read of 3 WHEN they succeed THEN the histograms `emmett.stream.append.message.count` and `emmett.stream.read.message.count`, unit `{message}`, record 2 and 3.
- 2.21. (was 19.4) GIVEN a command, a stream read, an append, an aggregation, a processor batch, a workflow input and a consumer delivery WHEN each finishes THEN its duration is recorded in seconds by `emmett.command.handle.duration`, `emmett.stream.read.duration`, `emmett.stream.append.duration`, `emmett.stream.aggregate.duration`, `emmett.processor.handle.duration`, `emmett.workflow.handle.duration` and `emmett.consumer.deliver.duration`.
- 2.22. (was 19.5) GIVEN an inline PostgreSQL projection that is refused because its lock is held WHEN the refusal is recorded THEN the counter `emmett.projection.handle.refusals`, unit `{refusal}`, goes up by 1.
- 2.23. (was 19.7) GIVEN an append that fails with a version conflict WHEN its duration is recorded THEN `emmett.stream.append.duration` has the `error.type` of the error and no `emmett.stream.append.status`. (Q72)
- 2.24. (was 19.8) GIVEN an append that succeeds WHEN its duration is recorded THEN `emmett.stream.append.duration` has no `error.type`.
- 2.25. (was 19.9) GIVEN a consumer, processors and an event store in use WHEN metrics are collected THEN no metric name starts with `messaging.`, and no metric has `emmett.stream.name` or `messaging.destination.name` as an attribute.
- 2.26. (was 19.10) GIVEN `emmett.consumer.poll.duration` WHEN it is recorded THEN its name is unchanged. This protects existing behaviour.
- 2.27. (was 19.12) GIVEN a poll whose message source throws an `EmmettError`, and a delivery whose processor stops with an error WHEN their durations are recorded THEN `emmett.consumer.poll.duration` and `emmett.consumer.deliver.duration` have `error.type = EmmettError`, and successful ones have no `error.type` and no status attribute. (Q72)
- 2.28. (was 19.13) GIVEN every Emmett metric WHEN it is recorded THEN none has an attribute ending in `.status`. (Q72)
- 2.29. (was 17.1) GIVEN a reactor whose handler returns nothing WHEN it handles a batch THEN the batch span has status Unset and `emmett.processor.result = ack`, and `emmett.processor.handle.duration` has no `error.type`.
- 2.30. (was 17.2) GIVEN a reactor whose handler returns `SKIP` for a message WHEN the batch ends THEN the batch span has `emmett.processor.result = skip` and status Unset.
- 2.31. (was 17.3) GIVEN a reactor whose handler returns `stop()` without an error WHEN the batch ends THEN the batch span has status Unset and `emmett.processor.result = stop`.
- 2.32. (was 17.4) GIVEN a reactor with no retries whose handler throws an `EmmettError` for the message `msg-1` WHEN the batch ends THEN the message span and the batch span have status Error and `error.type = EmmettError`, the consumer's deliver span has status Error, and `emmett.processor.handle.duration` has `error.type = EmmettError`.
- 2.33. (was 17.5) GIVEN a reactor whose handler returns `stop({ error: new EmmettError('boom') })` for the message `msg-1` WHEN the batch ends THEN the message span and the batch span have status Error and `error.type = EmmettError`, the batch span has `emmett.processor.result = stop`, and `emmett.processor.handle.duration` has `error.type = EmmettError`.
- 2.34. (was 17.6) GIVEN a reactor with 2 retries whose handler throws an `EmmettError` on every attempt WHEN the retries run out THEN the batch span has status Error and `error.type = EmmettError`.
- 2.35. (was 17.7) GIVEN a processor WHEN it stores the checkpoint `15` after a batch THEN the batch span has `emmett.processor.checkpoint.after = 15`.
- 2.36. (was 18.1) GIVEN a consumer with 2 active processors WHEN it polls 5 messages THEN the poll span has `emmett.consumer.poll.message.count = 5` and `emmett.consumer.processor.count = 2`.
- 2.37. (was 18.2) GIVEN a consumer WHEN a read of 7 messages ends THEN the `emmett.consumer.read` span started when the read began and ended when it ended, and it has `emmett.consumer.read.message.count = 7`, `emmett.consumer.read.end = completed` and no `emmett.consumer.read.duration`. (Q72)
- 2.38. (was 18.2.1) GIVEN a consumer whose message source throws an `EmmettError` while reading WHEN the read ends THEN the `emmett.consumer.read` span has `emmett.consumer.read.end = failed`, status Error and `error.type = EmmettError`. (Q77)
- 2.39. (was 20.2) GIVEN `handleWorkflow` called directly, with no outer Emmett operation WHEN the workflow's decide function throws `new Error('boom')` THEN one log `emmett.workflow.handle.exception` is written at level error, with `emmett.workflow.id`, `emmett.workflow.type`, `emmett.stream.name` and the exception. (Q15, Q39, Q45)
- 2.40. (was 20.3) GIVEN an append called directly WHEN it fails with a version conflict THEN one log `emmett.stream.append.exception` is written at level debug, because a version conflict is an expected failure, as in command handling. (Q15, Q39, Q45)
- 2.41. (was 20.4) GIVEN a stream read and an aggregation called directly WHEN each fails with `new Error('boom')` THEN each writes one log, `emmett.stream.read.exception` and `emmett.stream.aggregate.exception`, at level error. (Q15, Q39, Q45)
- 2.42. (was 20.5) GIVEN a command handled through `handleCommand` whose append fails with a version conflict WHEN it ends THEN `emmett.command.handle.exception` is written and `emmett.stream.append.exception` is not, so the exception is logged once. (Q15, Q39, Q45)
- 2.43. (was 20.6) GIVEN a workflow run by a workflow processor, whose decide function throws WHEN the message is handled THEN `emmett.processor.message.handle.exception` is written and `emmett.workflow.handle.exception` is not. (Q15, Q39, Q45, Q83)
- 2.44. (was 20.8) GIVEN a command handled with `observability: { scope }` set to the caller's own Almanac scope WHEN it fails with `new Error('boom')` THEN no `emmett.command.handle.exception` is written, because the caller owns the operation. This protects existing behaviour. (Q83)
- 2.45. (was 21.3) GIVEN the sample Grafana dashboards WHEN they are loaded THEN every metric and label they query exists in Emmett's metric constants with the new names, and failure panels filter on `error_type` instead of the removed `*_status` labels (Q14, Q72).
- 2.46. (was 21.4) GIVEN the observability and error-handling guides, the Prometheus alert rule snippets with their tests, and the samples' integration tests WHEN they are read or run THEN every telemetry name they use exists in Emmett's constants.
- 2.47. (new in r19) GIVEN a consumer reading from `pollingMessageSource` with poll tracing `verbose` WHEN a poll fetches 3 messages and a processor handles them THEN the `emmett.consumer.poll` span ends when the fetch returns, before the batch is handled, and the deliver span is not its child. (Q91)
- 2.48. (new in r19) GIVEN a consumer that waited for a batch WHEN it delivers the batch THEN the deliver span has `emmett.consumer.poll.wait.duration` and the poll span doesn't. (Q91)

Tests
- 2.1: Emmett constants pass the naming check - asserts no violations over every attribute, metric and span constant
- 2.2: append span holds Emmett names only - asserts stream name, message count 2, version after 6, status Unset and no messaging.* attribute
- 2.3: read span holds message count and types - asserts read.message.count = 3, read.message.types and no messaging.*
- 2.4: aggregate span has no messaging attributes - asserts no messaging.* attribute
- 2.5: command span holds type and event facts only - asserts command.type, event.count = 1, event.types and no messaging.*
- 2.6: projection spans have no messaging attributes - asserts no messaging.* on inline and async projection spans
- 2.7: workflow span has no messaging attributes - asserts no messaging.* attribute
- 2.8: store spans keep emmett.stream.operation - asserts read, append and aggregate values
- 2.9: command and append spans carry the scope's ids - asserts correlation_id = corr-1 and causation_id = cmd-1 on both. It checks step 1's prefix through Emmett, so it passes once step 1 lands
- 2.10: command scope logs carry Emmett id names - asserts emmett.message.correlation_id and causation_id on the log record. It checks step 1's prefix through Emmett, so it passes once step 1 lands
- 2.11: deliver span and delivery metric use emmett.processor.id - setup: poll tracing active; asserts the attribute on the span and the metric
- 2.12: batch span lists message types - asserts emmett.processor.batch.message.types
- 2.13: refused inline projection records its events under the new names - asserts the values the criterion lists on the projection span
- 2.14: workflow span records stream name and versions - asserts stream name, version before 3 and after 5
- 2.15: handler failure log carries message facts - asserts message id, type, stream name and position on the log
- 2.16: old names are gone from the constants - asserts none of the listed names exists
- 2.17: workflow and lag attributes are gone - asserts the three names don't exist
- 2.18: append counter counts messages per type - asserts emmett.stream.append.messages +2 with message type and unit {message}
- 2.19: read counter counts messages per type - asserts emmett.stream.read.messages +3 in total and unit {message}
- 2.20: append and read histograms record message counts - asserts 2 and 3 with unit {message}
- 2.21: durations are recorded in seconds under the listed names - asserts each histogram name and unit s
- 2.22: refused projection increments the refusal counter - asserts emmett.projection.handle.refusals +1, unit {refusal}
- 2.23: failed append duration has error.type - asserts error.type and no emmett.stream.append.status
- 2.24: successful append duration has no error.type - asserts the attribute is absent
- 2.25: no messaging metrics and no high-cardinality metric attributes - asserts no metric name starts with messaging. and no stream or destination attribute
- 2.26: poll duration keeps its name - asserts emmett.consumer.poll.duration
- 2.27: poll and delivery durations carry error.type on failure only - setup: a polling source whose readBatch throws EmmettError once, and a reactor whose handler returns stop({ error: new EmmettError('boom') }); asserts EmmettError on those durations and no error.type or status on successful ones
- 2.28: no metric attribute ends in .status - asserts over every recorded metric
- 2.29: ack batch is Unset with result ack - asserts status, result and no error.type on the duration
- 2.30: skip batch records result skip - asserts result skip and status Unset
- 2.31: stop without error is Unset - asserts status Unset and result stop
- 2.32: thrown error marks message, batch and deliver spans - setup: poll tracing active; asserts status Error, error.type on spans and duration
- 2.33: returned stop with an error marks the spans failed - asserts status Error, error.type, result stop and duration error.type
- 2.34: exhausted retries mark the batch failed - asserts status Error and error.type
- 2.35: stored checkpoint is recorded on the batch span - asserts emmett.processor.checkpoint.after = 15
- 2.36: poll span uses the renamed counts - setup: pollingMessageSource with a readBatch that returns 5 messages; asserts poll.message.count = 5 and processor.count = 2
- 2.37: read span covers the whole read - on the real SDK with the in-memory exporter, asserts the read span starts before the first message is read and ends after the source ends, with read.message.count = 7, read.end = completed and no read.duration
- 2.38: failed read marks the read span - asserts read.end = failed, status Error and error.type
- 2.39: direct workflow failure logs once at error - asserts one emmett.workflow.handle.exception with workflow id and type
- 2.40: direct append conflict logs at debug - asserts one emmett.stream.append.exception at debug
- 2.41: direct read and aggregate failures log at error - asserts one log each with the listed names
- 2.42: command append conflict logs once - asserts command exception written and append exception not written
- 2.43: processor-run workflow failure logs on the processor - asserts emmett.processor.message.handle.exception written and workflow exception not
- 2.44: caller-owned command scope writes no exception log - asserts no emmett.command.handle.exception
- 2.45: dashboards query existing metrics and labels - a unit test reads both samples' emmett.json, maps each Prometheus name back (dots became underscores; strips _seconds, _total, _bucket, _count and _sum) and asserts each exists in Emmett's metric constants, each label in its attributes, and failure panels use error_type
- 2.46: guides, alert rules and sample tests use existing names - the same unit test scans src/docs/guides and src/docs/snippets/observability for Emmett names and asserts each exists in the constants; the alert rule snippets' tests are run once with promtool test rules in Docker
- 2.47: poll covers the fetch only - on the real SDK with the in-memory exporter; setup: pollingMessageSource whose readBatch returns 3 messages, a handler that waits 50 ms; asserts the poll span's end time is before the deliver span's start time and the deliver span has no poll parent
- 2.48: wait time is on the deliver span - setup: pollingMessageSource and poll tracing verbose; asserts emmett.consumer.poll.wait.duration on the deliver span and not on the poll span
- extra: a failed command duration has error.type and no status label - covers the command metric
- extra: workflow duration on failure - covers error.type on emmett.workflow.handle.duration
- extra: aggregate failure - covers status Error and error.type on the aggregate span
- extra: log level for a version conflict inside a workflow - covers the expected-failure level
- extra: the poll pause between fetches - on the real SDK, with a pollingMessageSource pause of 100 ms; covers two poll spans with the pause between their end and start times
- extra: poll tracing off - covers no deliver span and emmett.consumer.deliver.duration still recorded
- extra: poll tracing active - covers the deliver span being a root
- extra: in-memory consumer, a subscription source - covers no poll span and no emmett.consumer.poll.duration
- extra: processor count after one of two processors stops - covers the next poll span having processor.count = 1
- extra: pollTracing active with an empty fetch - covers no poll span and a poll duration still recorded
- extra: pollTracing active with a slow fetch that returns messages - covers the poll span starting before the fetch (Q98)
- extra: pollTracing active with a failed fetch - covers a poll span with status Error and error.type (Q98)
- extra: Almanac scope with recordIf - covers no span when the check fails, a span with the start reading when it passes or the function throws, in the OpenTelemetry (real SDK), Pino, console and collecting tracers, and child scopes being roots (Q98)
- extra: storeCheckpointResult.success false - covers no checkpoint.after on the batch span

Existing tests this step breaks
Every test that asserts an old name, a `*.status` attribute or label, `{event}` units, `emmett.stream.operation` aside, or a `messaging.` attribute on a non-messaging span: update it to the new name or remove the assertion. This includes the drivers' end-to-end and consumer specs that assert names (PostgreSQL, SQLite, MongoDB, EventStoreDB, `emmett-tests`). Tests that expect `emmett.processor.status` with `ACK`, `SKIP` or `STOP`, `emmett.consumer.read.duration`, a read span recorded after the read, or deliver spans under the poll span: update them. `consumers.unit.spec.ts:1125` ("records how long each batch took…") measures handling time as the poll duration on the custom `testSource`: rewrite it on `pollingMessageSource` to measure the fetch.
```

---

## Step 3. Processors and consumers as messaging consumers

```text
Use the `implement-step` skill.

What to build
Poll spans are CLIENT and processor batch and message spans are CONSUMER, with the messaging attributes the spec lists (without a destination for the in-memory store). The naming assertions fail when a span whose definition has no messaging kind carries a `messaging.` attribute. Almanac's OpenTelemetry tracer, in `links` mode, makes a scope started inside another scope its child, makes an explicit `parent` the real parent, and turns only `links` options into links; Emmett's processor collector passes the creation contexts as `links` in `links` mode and as the parent in `propagate` mode, so in the default mode a batch is one trace: the batch span is the root and links to every message's creation context, each message span is its child with one link to its own creation context, and handler work nests under the message span. Retries stay under the same batch span. The message span carries `emmett.message.correlation_id`, `emmett.message.causation_id` and `messaging.message.conversation_id` (with a TODO to use Emmett's own conversation id once it exists). Lag: `emmett.processor.lag` is an observable gauge, unit `{message}`, attribute `emmett.processor.id`, measured at collection as the number of messages between the processor's last handled position and the store's last checkpoint. A message source can provide an optional function that returns how many messages lie between two of its checkpoints (Q92), computed from the two checkpoints without reading the store; given no position, it counts every message up to the last checkpoint. A consumer whose source has none records no lag. The in-memory source provides it. The processor keeps its last handled position in memory, updated after each handled batch with or without a checkpoint store, kept when a batch fails, starting from the checkpoint it resumed from, or 0 when it has none; `lastCheckpoint` stays as it is. The dashboards and READMEs keep the lag panel and row in messages.

Context
- `src/packages/emmett/src/processors/processors.ts` (checkpointer at 631-643, `lastCheckpoint` at 866, batch handling at 1003-1106, retries at 1170-1197, start at 1290-1376) and `processors/observability/processorCollector.ts` (batch and message scopes, links at 69, `recordLag` at 232).
- `src/packages/emmett/src/consumers/consumers.ts` (read recording at 351-362, last checkpoint read at 406), `consumerReadRetry.ts:125-170`, `consumers/observability/consumerCollector.ts`, `consumers/messageSources/pollingMessageSource.ts`, `consumers/inMemoryMessageSource.ts`.
- `src/packages/emmett/src/eventStore/consumers/` (in-memory consumer) and `inMemoryEventStore.ts:120,282` (`readLastMessageCheckpoint`).
- Almanac `consoleTracer` (`src/packages/almanac/src/providers/console/consoleTracer.ts`).
- Almanac `providers/otel/otelTracer.ts:59-80` (parent and links in `links` mode), `testing/namingAssertions.ts`, `testing/observabilitySpec.ts:158,177`.
- `consumers/messageSources/messageSource.ts:54` (`readLastMessageCheckpoint`).

Similar code
- `processors.observability.unit.spec.ts` and `processorCollector.unit.spec.ts` (ObservabilitySpec); `consumers.unit.spec.ts`, `consumerCollector.unit.spec.ts`; `inMemoryEventStoreConsumer.handling.unit.spec.ts`.
- Real OpenTelemetry checks through the step 1 in-memory exporter helper, which `workflowCollector.otel.int.spec.ts` uses after step 1.
- Eventuous lag: `research/raw/eventuous/SubscriptionMetrics.cs:109-117`, `CheckpointCommitHandler.cs:71-78`.

Blocked by
Step 2.

Acceptance criteria
3. An operator sees processors and consumers as OpenTelemetry messaging consumers: with their span kinds and messaging attributes, one trace per batch, and the lag; messaging names can't leak onto internal spans.
- 3.1. (was 2.1) GIVEN a span definition without a kind WHEN a test records that span with `messaging.operation.type = process` and runs the naming assertions THEN the assertion fails and names the span and the attribute.
- 3.2. (was 2.2) GIVEN a span definition with the kind `consumer` WHEN a test records that span with `messaging.operation.type = process` and runs the naming assertions THEN the assertion passes.
- 3.3. Changed in step 4 (Q101).
- 3.4. (was 4.1) GIVEN a consumer with poll tracing set to `verbose` WHEN it polls a batch THEN the `emmett.consumer.poll` span has the kind CLIENT.
- 3.5. (was 4.2) GIVEN a reactor and a projector WHEN each handles a batch THEN each `emmett.processor.handle` span has the kind CONSUMER.
- 3.6. (was 4.3) GIVEN a reactor WHEN it handles a message THEN the `emmett.processor.message.handle` span has the kind CONSUMER.
- 3.7. (was 7.2) GIVEN a reactor WHEN it handles a batch of 1 message THEN the batch span still has `messaging.batch.message_count = 1`, because it is a batch operation.
- 3.8. (was 8.2) GIVEN a message appended without a correlation id WHEN a reactor handles it and appends the message `msg-2` THEN the message span's `emmett.message.correlation_id` and `messaging.message.conversation_id` hold the same id as the correlation id in the metadata of `msg-2`. (Q76)
- 3.9. (was 8.3) GIVEN a message span WHEN it ends THEN `messaging.batch.message_count` is not on it, because it covers one message. This protects existing behaviour.
- 3.10. (was 9.1) GIVEN a reactor WHEN it handles a batch of the messages `msg-1` and `msg-2` THEN the batch span has none of `emmett.message.id`, `emmett.message.type`, `emmett.stream.name`, `emmett.stream.position`, `messaging.message.id` and `messaging.message.conversation_id`. This protects existing behaviour.
- 3.11. (was 9.2) GIVEN a reactor whose `eachMessage` calls `context.observabilityScope.setAttributes({ 'shop.product.id': 'p-1' })` without a target WHEN it handles 2 messages THEN each message span has `shop.product.id` and the batch span doesn't. This protects existing behaviour after the trace fix. (Q81)
- 3.12. (was 11.8) GIVEN the in-memory event store WHEN a processor handles a batch THEN its spans have neither `messaging.destination.name` nor `messaging.destination.partition.id`. Changed by Q108: step 7 gives them `emt:in_memory` and `emt:default`.
- 3.13. (was 12.2) GIVEN a message `msg-1` with the correlation id `corr-1` WHEN a reactor handles it THEN the message span has `emmett.message.correlation_id = corr-1` and `emmett.message.causation_id = msg-1`, and `messaging.message.conversation_id = corr-1`.
- 3.14. Changed in step 4 (Q101).
- 3.15. Changed in step 4 (Q101).
- 3.16. Changed in step 4 (Q101).
- 3.17. (was 13.4) GIVEN a projector with the default propagation WHEN it handles a batch of messages from trace A and trace B THEN the batch span is the root of a new trace and links to both creation contexts. This protects existing behaviour.
- 3.18. (was 14.1) GIVEN the default propagation WHEN a handler starts an Almanac child scope THEN the child span is a child of the message span, in the same trace, with no link.
- 3.19. (was 14.2) GIVEN `propagate` WHEN a handler starts an Almanac child scope THEN the child span is a child of the message span. This protects existing behaviour.
- 3.20. (was 14.3) GIVEN any propagation WHEN a handler calls code instrumented by another library, such as a database driver THEN that library's span is a child of the current Almanac span. This protects existing behaviour.
- 3.21. Changed in step 4 (Q101).
- 3.22. (was 15.2) GIVEN a reactor with `propagate` WHEN it handles a batch THEN the batch span links to the creation context of every message. This protects existing behaviour.
- 3.23. Changed in step 4 (Q101).
- 3.24. (was 18.23) GIVEN a reactor whose `eachMessage` calls `context.observabilityScope.setAttributes({ 'shop.product.id': 'p-1' }, { target: 'currentSpan' })` WHEN it handles 2 messages THEN each message span has `shop.product.id` and the batch span doesn't. (Q56) Criterion 3.11 covers the call without a target. This protects existing behaviour.
- 3.25. (was 19.6.2 in-memory part) GIVEN an in-memory processor that handled up to global position 2 of 6 WHEN metrics are collected THEN the gauge is 4. (Q80)
- 3.26. (was 19.6.4) GIVEN the sample Grafana dashboards and READMEs WHEN they are read THEN the lag panel and row show `emmett_processor_lag_count` in messages. (Q14, Q38, Q110)
- 3.27. (was 19.6.5) GIVEN a processor started from the beginning and a processor started from the end, in a store at global position 14, neither of which has handled a message WHEN metrics are collected THEN both gauges are 14, as Eventuous counts a missing position as 0. (Q80)
- 3.28. (was 20.1) GIVEN `consoleTracer({ mode: 'simple' })` WHEN a reactor handles a message THEN the line for the message span shows its attributes, including `emmett.message.id` and `emmett.message.correlation_id`. This protects existing behaviour with the new names.

Tests
- 3.1: fails when an internal span carries a messaging attribute - asserts the error names the span and messaging.operation.type
- 3.2: passes a consumer span with messaging attributes - asserts no error
- 3.3: changed in step 4 (Q101).
- 3.4: poll span is CLIENT - setup: pollingMessageSource with a readBatch that returns 1 message, poll tracing verbose; asserts kind client
- 3.5: batch spans are CONSUMER - asserts kind consumer for a reactor and a projector
- 3.6: message span is CONSUMER - asserts kind consumer
- 3.7: single-message batch still counts - asserts messaging.batch.message_count = 1 on the batch span
- 3.8: message span carries the id stamped on appended messages - asserts correlation_id and conversation_id equal msg-2's metadata correlation id
- 3.9: message span has no batch count - asserts messaging.batch.message_count absent
- 3.10: batch span has no per-message attributes - asserts the six names absent
- 3.11: untargeted setAttributes in eachMessage lands on the message span - asserts shop.product.id on each message span and not on the batch span
- 3.12: in-memory processor spans have no destination - asserts both destination attributes absent. This protects existing behaviour
- 3.13: message span carries the message's ids - asserts correlation_id corr-1, causation_id msg-1, conversation_id corr-1
- 3.14: changed in step 4 (Q101).
- 3.15: changed in step 4 (Q101).
- 3.16: changed in step 4 (Q101).
- 3.17: projector batch is a root linking creation contexts - asserts root and two links
- 3.18: handler child scope nests under the message span - asserts parent, same trace, no link
- 3.19: handler child scope nests under the message span with propagate - asserts parent
- 3.20: other library spans nest under the Almanac span - asserts parent on the real OTel SDK
- 3.21: changed in step 4 (Q101).
- 3.22: propagate batch links every creation context - asserts links
- 3.23: changed in step 4 (Q101).
- 3.24: targeted setAttributes stays on the message span - asserts shop.product.id on each message span and not on the batch span
- 3.25: in-memory processor lag - setup: append 2 messages and wait until the handler has handled position 2; then make the handler await a promise, append 4 more, collect metrics inside when while it waits, and release the promise; asserts gauge 4
- 3.26: dashboards and READMEs show lag in messages - asserts the lag panel and row query emmett_processor_lag_count with unit messages
- 3.27: new processors show the whole store - setup: 14 messages, one processor from BEGINNING and one from END, each handler awaiting a promise before its first message; asserts both gauges 14
- 3.28: console simple mode shows message span attributes - asserts the line has emmett.message.id and emmett.message.correlation_id
- extra: lag of a processor whose checkpoint store fails to store - covers the gauge following the handled position
- extra: two processors on one consumer - covers one gauge value per processor id and one last-checkpoint read per collection
- extra: stopped consumer - covers no lag value after stop
- extra: projector without message spans under propagate - covers the batch span links
- extra: in-memory lag after a failed batch - setup: two reactors on one consumer, one with no retries whose handler throws for position 3 after positions 1 and 2 were handled in an earlier batch; the other keeps the consumer running; covers the failed reactor's gauge counting from 2
- extra: in-memory processor resumed from a stored checkpoint - covers the gauge counting from it
- extra: in-memory reactor without a checkpoint store - covers the gauge following the handled position
- extra: a source without the count function - covers no gauge recorded
- extra: explicit parent in links mode on the real SDK - covers the span joining the parent's trace with no link
- extra: Almanac shape specs on the real SDK - a CONSUMER batch span with CONSUMER message spans under it, each linking its creation context; the same with the creation context as the message span's parent; a PRODUCER span inside an INTERNAL span; a CLIENT span as a root; covers kind, parent and links matching what the collecting tracer records for the same calls
- extra: lag counting a source with no position - covers the count function returning every message up to the last checkpoint

Existing tests this step breaks
The processor observability specs that expect a message span without a parent, a parent from the message metadata in the default mode, and linked message spans per retry attempt: update them to the new trace structure. The OpenTelemetry tracer tests that expect a `parent` to become a link in `links` mode: update them. Emmett tests that pass `naming` to `ObservabilitySpec` (`processors.observability.unit.spec.ts:29`, `processorCollector.unit.spec.ts:45`, the SQLite e2e and consumer handling specs, the EventStoreDB e2e spec) pass once the processor spans have their kinds in this step.
```

---

## Step 4. One propagation rule for every tracer

```text
Use the `implement-step` skill.

What to build
`parent` is only for starting a trace or connecting it to another one. Almanac's scope applies the propagation mode to the `parent` of a root scope (`startScope`, with or without `recordIf`) before it calls the tracer: with `links` the parent becomes a link and no parent is passed; with `propagate` or no mode it stays the parent. Child scopes don't go through it and keep their scope's span as parent. Every built-in tracer records parent and links the same way: the console and collecting tracers take the trace id from the parent, and the Pino tracer generates ids and writes `trace_id`, `span_id`, `parent_span_id` and `links` in its span entries and the span's ids in logs written in it. The processor passes the message's creation context as `parent` and the batch span as a link, and no longer reads the mode. `creationContextOf` in the processor collector is renamed `traceContextOf`. (Q101) Almanac exports `rootContext`: a root scope given it as `parent` starts a new trace with no parent and no link to it, in every mode; the processor passes `traceContextOf(message) ?? rootContext`. `compositeTracer` and `compositeMeter` are removed from Almanac and from Emmett's exports. (Q103)

Context
- `src/packages/almanac/src/scopes/scope.ts`: child scopes at 214-256, `startRecordedIf` at 335-407, `startScope` at 409-463.
- `src/packages/almanac/src/providers/otel/otelTracer.ts:78-88` (explicit parent always the parent; `links` with no parent starts from `ROOT_CONTEXT`).
- `src/packages/almanac/src/providers/console/consoleTracer.ts:52-62,104-121`, `testing/collectingTracer.ts:46-56`, `providers/pino/pinoTracer.ts:25-110`, `tracers/compositeTracer.ts` and `meters/compositeMeter.ts` (removed in this step).
- `src/packages/emmett/src/processors/observability/processorCollector.ts:92-99,194-258`.

Similar code
- `scope.unit.spec.ts` for scope behaviour on the collecting tracer; `otelTracer.int.spec.ts` with the in-memory exporter helper; `consoleTracer.unit.spec.ts`; `pinoTracer.int.spec.ts`.
- `processors.observability.unit.spec.ts` and `processors.otel.int.spec.ts` for the processor trace structure.

Blocked by
Step 3.

Acceptance criteria
- 1.15. (new in r26) GIVEN a root scope started with a `parent` from trace A and the `links` propagation WHEN it runs through any built-in tracer THEN its span starts a new trace, has no parent, and links to that parent. (Q101)
- 1.16. (new in r26) GIVEN a root scope started with a `parent` from trace A and the `propagate` propagation, or no propagation WHEN it runs through any built-in tracer THEN its span is in trace A, a child of that parent, with no link to it. (Q101)
- 1.17. (new in r26) GIVEN a root scope started with the `links` propagation and no `parent` WHEN it runs through any built-in tracer THEN its span starts a new trace. This protects existing behaviour.
- 1.18. (new in r26) GIVEN a scope with links passed in its options WHEN it runs through any built-in tracer THEN the span records those links. This protects existing behaviour for the OpenTelemetry, console and collecting tracers.
- 1.19. (new in r26) GIVEN a child scope WHEN it runs through the console, collecting or Pino tracer THEN its span has its parent's trace id and records its parent's span id, as the OpenTelemetry tracer does. (Q101)
- 1.20. (new in r26) GIVEN the Pino tracer WHEN a span ends THEN its entry has `trace_id`, `span_id`, `parent_span_id` when it has a parent, and `links` when it has links, and logs written in the span have its `trace_id` and `span_id`, with the field names the Pino tracer already uses for logs. (Q101, Q102)
- 1.21. (new in r27) GIVEN `ObservabilitySpec` with no propagation in its config WHEN it gives its config to the code under test THEN the config has no mode, so the code's own default applies. (Q102)
- 1.22. (new in r28) GIVEN a root scope started with `rootContext` as its `parent`, inside another span WHEN it runs through any built-in tracer, with any propagation THEN its span starts a new trace, has no parent and no link to `rootContext`. (Q103)
- 3.3. (was 14.4) GIVEN any Almanac scope started as a child of another scope WHEN it runs with the `links` propagation THEN it is a child of its scope, not a new trace, with no link, in every tracer. (Q101)
- 3.14. (was 13.1) GIVEN a reactor with the default propagation and two messages created in trace A and trace B WHEN it handles them in one batch THEN the batch span is the root of a new trace and links to both creation contexts, and each message span is the root of a trace of its own, with a link to the batch span and a link to its own creation context. (Q101)
- 3.15. (was 13.2) GIVEN the same reactor WHEN it handles a batch THEN no message span is a child of the batch span or of its creation context. (Q101)
- 3.16. (was 13.3) GIVEN a message without a trace context WHEN a reactor handles it, with any propagation THEN its message span is the root of a trace of its own, with one link, to the batch span, on every tracer. (Q101, Q103)
- 3.21. (was 15.1) GIVEN a reactor with `propagate` and a message created in trace A WHEN it handles the message THEN the message span is a child of the message's creation context in trace A, with one link, to the batch span. (Q101)
- 3.23. (was 16.1) GIVEN a reactor whose handler fails once with a transient error and succeeds on retry WHEN the batch is handled THEN both attempts' message spans link to the same batch span. (Q101)
- 4.2. (was 14.5) GIVEN no propagation set WHEN a command handler's `handle` is called with `observability.parent` set to a span context from trace A THEN the `emmett.command.handle` span is a child of that span context in trace A and has no link to it; GIVEN the `links` propagation THEN the span starts a new trace and links to that span context. (Q82, Q101)
- 4.3. (new in r27) GIVEN no propagation set WHEN a workflow's `handle` is called with `observability.parent` set to a span context from trace A THEN the `emmett.workflow.handle` span is a child of that span context in trace A and has no link to it. (Q102)

Tests
- 1.15 to 1.18, 1.22: one Almanac spec that runs each scope through the OpenTelemetry tracer with the in-memory exporter, and the console, collecting and Pino tracers - asserts the same parent, trace and links for each tracer
- 1.19: child scope on the console, collecting and Pino tracers - asserts the parent's trace id and span id
- 1.20: Pino span entry and log - asserts trace_id, span_id, parent_span_id and links
- 3.3: child scope in links mode keeps its scope's span as parent - on every tracer
- 3.14, 3.15: default reactor batch - asserts the batch root with two links and each message span a root with links to the batch span and its creation context, on the collecting tracer and on the real SDK
- 3.16: message without a trace context - asserts a root with one link to the batch span, in both modes, on the collecting tracer and on the real SDK
- 1.22: `rootContext` as the parent of a root scope - asserts no parent, no link to it and the `links` mode passed to the tracer, in every mode
- 3.21: propagate - asserts the message span's parent is its creation context in trace A and its one link is the batch span, on the collecting tracer and on the real SDK
- 3.23: retried attempts link the same batch span
- 4.2: explicit parent with no mode is the real parent, and with links becomes a link - on the real SDK
- 4.3: workflow `handle` with an explicit parent and no mode - asserts the parent and no link to it
- 1.21: workflow and processor collector specs resolve the `ObservabilitySpec` config through `workflowObservability` and `processorObservability`, so they run with the production defaults

Existing tests this step breaks
The processor observability and OpenTelemetry specs and the processor collector spec that expect message spans under the batch span; the scope tests that expect a root scope with a parent in links mode to pass that parent to the tracer; the console and collecting tracer tests that expect a fresh trace id for a span with a parent; the workflow observability spec that expects `propagation` to default to `links`. Update them to the new rule. The composite tracer and meter specs are removed with the composites.
```

---

## Step 5. Command decide spans

```text
Use the `implement-step` skill.

What to build
Each handler of `CommandHandler` and each command of `DeciderCommandHandler` runs in its own INTERNAL child span `emmett.command.decide {command type}`, also when there is one, covering the decision middleware and the decision; each retry attempt gets its own decide spans. The decide span's type follows the rule in the spec: array `commandType` paired by position, a single `commandType`, `CommandHandler`'s `name`, the handler function's name, `unnamed`; `DeciderCommandHandler` uses each command's type. The type is passed at span start; `emmett.command.result` (`append`, `skip`, `stop`, `reject`, `append_and_stop`), `emmett.command.event.count` and `emmett.command.event.types` are set with `target: 'currentSpan'`, so they never overwrite the command span's values. A `reject` or `skip` keeps status Unset. The command span keeps `emmett.command.type` as today (a string for one command, an array for several) and the totals. `emmett.command.handle.duration` has `emmett.command.type` only for one command; `emmett.command.decide.duration` records per type and result. The TODOs at `handleCommand.ts:140-144` and `handleCommandWithDecider.ts:90-93` are removed. Every non-messaging span listed in the spec is INTERNAL. An explicit per-call `observability.parent` on `handle` stays the parent unless the call passes `observability.propagation: 'links'`, which turns it into a link in a new trace, as in step 4.

Context
- `src/packages/emmett/src/commandHandling/handleCommand.ts` (type precedence at 145-149, handler loop, decisions at 220-234, `handlerNames` at 355-360, retry at 164 and 315), `handleCommandWithDecider.ts:75-104`, `middleware.ts:10-15`, `observability/commandHandlerCollector.ts` (type attribute at 114-116).
- Inline projections already give each projection its own child span with start attributes: `eventStore/projections/handleInlineProjections.ts:44-63`.

Similar code
- `handleCommand.observability.unit.spec.ts`, `handleCommandWithDecider.observability.unit.spec.ts`, `handleInlineProjections.observability.unit.spec.ts`, `commandHandlerCollector.unit.spec.ts`.

Blocked by
Step 3.

Acceptance criteria
4. An operator sees each command decision as its own span and measures decisions per command type.
- 4.1. (was 4.4) GIVEN a command handled through `handleCommand`, a workflow handled through its handler, an append with an inline projection, and an in-memory consumer with poll tracing `verbose` running a reactor WHEN they run THEN the command, command decide, workflow, read, aggregate, append, projection, hook, consumer read, deliver, start, close, lock and checkpoint spans all have the kind INTERNAL.
- 4.3. (was 18.24) GIVEN `DeciderCommandHandler` called with the commands `AddProductItem` and `ConfirmCart` WHEN they decide 1 and 2 events THEN the `emmett.command.handle` span has `emmett.command.type = ["AddProductItem", "ConfirmCart"]` and `emmett.command.event.count = 3`, and it has two child spans, `emmett.command.decide AddProductItem` with `emmett.command.type = AddProductItem`, `emmett.command.result = append` and `emmett.command.event.count = 1`, and `emmett.command.decide ConfirmCart` with `emmett.command.type = ConfirmCart`, `emmett.command.result = append` and `emmett.command.event.count = 2`. Under the default `attributeTarget`, after both decide spans end, the command span's `emmett.command.type` is still the array, its `emmett.command.event.count` is still 3, and it has no `emmett.command.result`. With `includeMessagePayloads` on, the command span has no attribute starting with `emmett.message.data.`. (Q58, Q61, Q62, Q63, Q65, Q81)
- 4.4. (was 18.25) GIVEN `DeciderCommandHandler` called with one command WHEN it runs THEN the command span has one child span, `emmett.command.decide {command type}`. (Q62, Q63)
- 4.5. (was 18.26) GIVEN a `CommandHandler` with two handlers where the second rejects WHEN it runs THEN the second `emmett.command.decide` span has `emmett.command.result = reject` and status Unset, and nothing is appended. (Q63, Q65, Q77)
- 4.6. (was 18.27) GIVEN a `CommandHandler` call with the handlers `[addItem, confirm]` WHEN it runs with `commandType: ['AddItem', 'Confirm']`, then with `commandType: 'AddItem'`, then with no `commandType` and the handlers named functions `addItem` and `confirm`, then with two anonymous arrow functions, then with no `commandType`, the named functions and `CommandHandler`'s `name: 'Cart'` THEN the decide spans are named `AddItem` and `Confirm`; `AddItem` and `AddItem`; `addItem` and `confirm`; `unnamed` and `unnamed`; `Cart` and `Cart`. (Q71)
- 4.7. (was 18.28) GIVEN a decision middleware that returns `skip` for a step WHEN the command is handled THEN that step's decide span has `emmett.command.result = skip` and its events are not appended. (Q65)
- 4.8. (was 18.28.1) GIVEN the real OpenTelemetry SDK and a decision middleware that starts a span through `@opentelemetry/api`, as 3.20 does for other libraries WHEN the command is handled THEN that span is a child of the step's `emmett.command.decide` span. (Q84)
- 4.9. (was 18.28.2) GIVEN a `CommandHandler` whose first append fails with a version conflict and whose retry succeeds WHEN it runs THEN each attempt has its own `emmett.command.decide` span, and the first attempt's decide span is not reused for the second. (Q84)
- 4.10. (was 18.29) GIVEN `DeciderCommandHandler` called with one command `AddProductItem` WHEN it runs THEN the command span has `emmett.command.type = AddProductItem`, and `emmett.command.handle.duration` has `emmett.command.type = AddProductItem`. With the two commands of 4.3, the duration has no `emmett.command.type`. (Q81)
- 4.11. (was 19.11) GIVEN `DeciderCommandHandler` called with the commands `AddProductItem` and `ConfirmCart`, where `ConfirmCart` is rejected WHEN it runs THEN `emmett.command.decide.duration`, in seconds, records one value with `emmett.command.type = AddProductItem` and `emmett.command.result = append`, and one with `emmett.command.type = ConfirmCart` and `emmett.command.result = reject`. (Q66)

Tests
- 4.1: non-messaging spans are INTERNAL - asserts kind internal for every listed span. Only the decide span is new; the rest protects existing behaviour
- 4.3: two decider commands get two decide spans - asserts the command span's type array, count 3, no result and no payload, and each decide span's type, result and count
- 4.4: one decider command gets one decide span - asserts one child named emmett.command.decide {type}
- 4.5: rejected step keeps status Unset - asserts result reject, status Unset and no append
- 4.6: decide span names follow the type rule - asserts the five name pairs
- 4.7: middleware skip shows on the decide span - asserts result skip and no append of those events
- 4.8: middleware spans nest under the decide span - asserts parent on the real OTel SDK
- 4.9: retry attempts get their own decide spans - asserts distinct decide spans per attempt
- 4.10: one command labels the duration with its type - asserts command.type on span and duration, and no type label for two commands
- 4.11: decide duration per command type - asserts two values with type and result labels
- extra: append_and_stop result - covers the decide span result and the append
- extra: commandType array of a different length than the handlers - covers falling back to the next rule
- extra: decide span for a handler that throws - covers status Error and error.type on the decide and command spans

Existing tests this step breaks
Command observability tests that expect the command's attributes directly on the command span without a decide child, and tests that expect `emmett.command.type` on the duration for several commands: update them.
```

---

## Step 6. Create spans and message payloads in Emmett core

```text
Use the `implement-step` skill.

What to build
Command context and overload (Q106, Q107): both command handlers give each step a context that sets attributes on its decide span; `CommandHandler`'s handle function gets the command overload `handle(store, id, command | command[], (command, state, context) => events, options)`, with no `commandType`, decide span types from `command.type` and payloads applied to the command; `CommandHandler` takes an optional command type parameter for `commandType`; `DeciderCommandHandler` calls the overload and `HandleOptions` has no `commands` field. Everything that works on main keeps working.
Inside the INTERNAL append, each message gets a PRODUCER span `emmett.stream.message.append {message type}` with `messaging.operation.type = create` and the attributes in the spec's create span example; the store writes that span's trace and span id into the message's metadata instead of the append span's, and the span ends right after. A message whose metadata already holds a trace context keeps it and gets no create span. `spanPerAppendedMessage: boolean` (default `true`) is accepted by `EmmettInstrumentation` and the event store's setup; the store's setup wins. This step builds the shared part in the event store collector and uses it in the in-memory store. `includeMessagePayloads` (`true` or a per-type field list) and `messageAttributes` are accepted by `EmmettInstrumentation` and by the setup of the event store, command handlers, processors and workflows; the closest setup wins, and for create spans recorded while a handler appends, the store's setup applies. Payload fields become `emmett.message.data.<field>` on the create span, the processor message span, the workflow span and `DeciderCommandHandler`'s decide span, taken from the JSON form (objects and arrays stay structured, dates become ISO strings), serialised only when the option is on, never on batch spans or metrics, and no `messaging.message.body.size`. For `DeciderCommandHandler`, the command's fields and its `messageAttributes` output are passed at decide span start, handed down per step on the same path as the type. A throwing `messageAttributes` is caught and logged as `{span definition}.attributes.exception` at warning. Per-call `observability.attributes` on `handle` and `appendToStream` keep working.

Context
- `src/packages/emmett/src/eventStore/observability/eventStoreCollector.ts:164-215` (append scope), `eventStore/inMemoryEventStore.ts:280-300` (metadata with trace ids).
- `src/packages/emmett/src/observability/options.ts` (`EmmettObservabilityConfig` with `pollTracing` and `includeMessagePayloads`), `observability/otel` (`EmmettInstrumentation`).
- `commandHandling/handleCommandWithDecider.ts:75-104`, `workflows/observability/workflowCollector.ts`, `processors/observability/processorCollector.ts`.
- Almanac's template prefix from step 1.
- Almanac's structured attribute values from step 1.

Similar code
- `eventStoreCollector.unit.spec.ts`, `inMemoryEventStore.observability.unit.spec.ts`, `handleWorkflow.observability.unit.spec.ts`, `processors.observability.unit.spec.ts`.
- OpenTelemetry Kafka instrumentation catching hook errors: `research/raw/otel/js_kafkajs_instrumentation.ts`; Wolverine per-type audited members: `research/raw/wolverine/logging.md:209-257`.

Blocked by
Step 5.

Acceptance criteria
5. An operator sees where each message was created, and, when opted in, the message's data on the spans that describe one message.
- 5.1. (was 5.6 in-memory part) GIVEN an append of 2 messages to the in-memory store WHEN it succeeds THEN the store records 2 create spans, with no `messaging.destination.name`. Changed by Q108: step 7 gives them `emt:in_memory` and `emt:default`.
- 5.2. (was 18.10) GIVEN `includeMessagePayloads` on WHEN the message `msg-1` of type `ProductItemAdded` with the data `{"productId":"p-1","quantity":2,"price":{"amount":10,"currency":"EUR"}}` is appended and a reactor handles it THEN its create span and its processor message span have `emmett.message.data.productId = "p-1"`, `emmett.message.data.quantity = 2` and `emmett.message.data.price` as in 5.6, and no `messaging.message.body.size`, because Emmett never holds the serialised bytes. (Q44, Q47, Q78)
- 5.3. (was 18.11) GIVEN `includeMessagePayloads` on WHEN the command `AddProductItem` with the data `{"productId":"p-1","quantity":2}` is handled through `DeciderCommandHandler`, and a workflow handles an input with the same data THEN the `emmett.command.decide AddProductItem` span and the workflow span have `emmett.message.data.productId = "p-1"` and `emmett.message.data.quantity = 2`, and no `messaging.message.body.size`. (Q44, Q47, Q58, Q63, Q78)
- 5.4. (was 18.12) GIVEN `includeMessagePayloads` on WHEN a processor handles a batch of 2 messages THEN the batch span has no attribute starting with `emmett.message.data.`, because it covers many messages. (Q47) It limits the new payload attributes and is checked together with 5.2, which fails today. It passes today because nothing reads the option, so it guards against the feature over-reaching once 5.2 and 5.14 pass.
- 5.5. (was 18.13) GIVEN `includeMessagePayloads` off, the default WHEN the same command, append and message handling run THEN no span has an attribute starting with `emmett.message.data.`. (Q44, Q78) It limits the new payload attributes and is checked together with 5.2, which fails today. It passes today because nothing reads the option, so it guards against the feature over-reaching once 5.2 and 5.14 pass.
- 5.6. (was 18.14) GIVEN `includeMessagePayloads` on WHEN a message with the data `{"price":{"amount":10,"currency":"EUR"},"lines":[{"productId":"p-1"}],"addedAt":"2026-12-06T10:00:00.000Z"}`, where `addedAt` was a `Date` before serialisation, is appended THEN its create span has `emmett.message.data.price` holding the object `{ amount: 10, currency: "EUR" }` with `amount` a number, `emmett.message.data.lines` holding the array `[{ productId: "p-1" }]`, and `emmett.message.data.addedAt = "2026-12-06T10:00:00.000Z"`. (Q48, Q60)
- 5.7. (was 18.15) GIVEN `includeMessagePayloads` on in `EmmettInstrumentation` WHEN a command is handled through `CommandHandler` THEN no span has an attribute starting with `emmett.message.data.` for the command, because `CommandHandler` never gets the command. Its events still get their fields on their create spans. (Q58) It limits the new payload attributes and is checked together with 5.2, which fails today. It passes today because nothing reads the option, so it guards against the feature over-reaching once 5.2 and 5.14 pass.
- 5.8. (was 18.16) GIVEN a `CommandHandler` call with `observability: { attributes: { 'shop.product.id': 'p-1' } }` WHEN it runs THEN the `emmett.command.handle` span has `shop.product.id = "p-1"`. (Q56, Q58) This protects existing behaviour.
- 5.9. (was 18.17) GIVEN an `appendToStream` call with `observability: { attributes: { 'shop.product.id': 'p-1' } }` WHEN it runs THEN the `emmett.stream.append` span has `shop.product.id = "p-1"`. (Q56) This protects existing behaviour.
- 5.10. (was 18.18) GIVEN `includeMessagePayloads: { ProductItemAdded: ['productId'] }` WHEN a `ProductItemAdded` message with `productId` and `quantity` and a `CartConfirmed` message are appended THEN the create span of `ProductItemAdded` has `emmett.message.data.productId` and no `emmett.message.data.quantity`, and the create span of `CartConfirmed` has no attribute starting with `emmett.message.data.`. (Q56)
- 5.11. (was 18.19) GIVEN `messageAttributes: (message) => ({ 'shop.message.kind': message.type })` WHEN a message is appended and a reactor handles it THEN its create span and its processor message span have `shop.message.kind` set to the message type. (Q56)
- 5.12. (was 18.20) GIVEN a `messageAttributes` function that throws WHEN a message is appended THEN the append succeeds, the create span has no attributes from the function, and a warning log `emmett.stream.message.append.attributes.exception` is written. (Q56)
- 5.13. (was 18.21) GIVEN `includeMessagePayloads` on in `EmmettInstrumentation` and off in a processor's setup WHEN the processor handles a message THEN its message span has no attribute starting with `emmett.message.data.`, because the setup closest to the span wins. (Q56) It limits the new payload attributes and is checked together with 5.2, which fails today. It passes today because nothing reads the option, so it guards against the feature over-reaching once 5.2 and 5.14 pass.
- 5.14. (was 18.22) GIVEN `includeMessagePayloads` on in the event store's setup WHEN a message is appended THEN its create span has the message's fields. (Q56)
- 5.15. (was 18.22.1) GIVEN `includeMessagePayloads` on in a `DeciderCommandHandler`'s setup and off in the event store's setup WHEN the handler appends an event THEN the decide span has the command's fields and the event's create span has no attribute starting with `emmett.message.data.`, because the store records the create span. (Q84)
- 5.16. (was 20.7) GIVEN 2 messages appended with the create spans on WHEN the append succeeds THEN no log is written. This protects existing behaviour.

Tests
- 5.1: in-memory append records create spans without destination - asserts 2 create spans and no destination, on the collecting tracer and on the real SDK through the step 1 helper
- 5.2: payload fields go on create and message spans - asserts the three data attributes on both spans and no body size
- 5.3: payload fields go on decide and workflow spans - asserts the two data attributes on both spans and no body size
- 5.4: batch span gets no payload - asserts no emmett.message.data.* on the batch span
- 5.5: payloads off by default - asserts no emmett.message.data.* anywhere
- 5.6: structured payload values keep their shape - asserts the map, the array and the ISO date string
- 5.7: CommandHandler records no command payload - asserts no command data attribute and event data on create spans
- 5.8: per-call attributes go on the command span - asserts shop.product.id
- 5.9: per-call attributes go on the append span - asserts shop.product.id
- 5.10: per-type field list limits payload attributes - asserts productId only for ProductItemAdded and nothing for CartConfirmed
- 5.11: messageAttributes output goes on create and message spans - asserts shop.message.kind on both
- 5.12: throwing messageAttributes doesn't break the append - asserts success, no attributes from it and a warning log with the listed name
- 5.13: closest setup wins for the processor - asserts no payload on the message span
- 5.14: store setup turns payloads on for create spans - asserts the fields on the create span
- 5.15: store setup governs create spans during a handler append - asserts command fields on the decide span and none on the create span
- 5.16: successful append with create spans logs nothing - asserts no log records
- extra: includeMessagePayloads with a message whose data is not an object - covers no data attributes and no error
- extra: messageAttributes returning an attribute inside an OpenTelemetry namespace - covers the naming assertions rejecting it
- extra: spanPerAppendedMessage false in the store setup with true in the instrumentation - covers no create spans
- extra: in-memory read-back metadata holds each create span's ids - covers the ids per message
- extra: in-memory message with a user trace context - covers no create span and unchanged ids
- extra: messageAttributes on the decide and workflow spans - covers its output on both
- extra: messageAttributes throwing on the processor and decide paths - covers the message handled and the command appended, with the warning log
- extra: decide span payload never reaches the command span - covers no emmett.message.data.* on emmett.command.handle with two decider commands

Existing tests this step breaks
In-memory tests that expect messages to hold the append span's trace and span id: update them to the create span's ids.
```

---

## Step 7. PostgreSQL: create spans, destination and lag

```text
Use the `implement-step` skill.

What to build
PostgreSQL uses the create spans and message payloads from step 6 when it builds each message's metadata, and accepts `includeMessagePayloads`, `messageAttributes` and `spanPerAppendedMessage` in its setup. Its consumer, processor and create spans carry the destination the spec gives for PostgreSQL. Its message source provides the count of messages between two global positions, so its consumers record lag (Q92). The PostgreSQL message source passes its partition to `readBatch`, so a source with a partition reads only that partition.

Table and partition (Q108): `MessageSource` gets two optional fields, `name` and `partition`. The PostgreSQL source sets them from its own setup: `emt_messages` with the schema prefix when one is set, and its partition or the default. The in-memory source sets `emt:in_memory` and `emt:default`. The consumer reads both from its source and puts them into the processor context it passes to `handle`; the processor's batch and message spans read them from that context, and the poll span from the source. The processor's own `partition` option goes into no span attribute. Create spans get the table and `emt:default` (the partition `PostgresEventStore.appendToStream` writes to); the PostgreSQL schema function `appendToStream` passes its `partition` on to `appentToStreamRaw`. The in-memory store's create spans get `emt:in_memory` and `emt:default`. This changes criteria 3.12 and 5.1 from steps 3 and 6, now 6.22 and 6.23. Handlers find both values under one context key, `messageSource: { name, partition }`, typed inline as `Pick<MessageSource, 'name' | 'partition'>`, with no separate type name such as `MessageSourceOrigin`.

Lag and clock (Q109): the PostgreSQL source's count function counts rows with a query instead of subtracting positions, because one global position sequence serves every partition. The query has the poll's conditions (`readMessagesBatch.ts:100-117`): the source's partition, `is_archived = FALSE`, `(transaction_id, global_position)` above the processor's position and up to the checkpoint, and `transaction_id < pg_snapshot_xmin(pg_current_snapshot())`, so it uses the existing `(transaction_id, global_position)` index and needs no migration. The in-memory source keeps subtracting positions. A second gauge, `emmett.processor.lag.duration`, unit `s`, records the clock's now minus the `timestamp` of the last message the processor handled, or 0 when the count is 0; the processor keeps that timestamp next to its last handled position and records nothing when the message has none. The gauge `emmett.processor.lag` is renamed `emmett.processor.lag.count`, because Q4 forbids a name that is also a namespace (Q110); the sample dashboards, READMEs and the step 3 lag tests (3.25, 3.26) use the new name. Recorded metadata gets an optional `timestamp: Date`. On append, the PostgreSQL store takes the metadata `timestamp` the caller set when a helper in Emmett core converts it to a valid date (a valid `Date`, or a string in the exact `toISOString()` form `2026-12-01T08:00:00.000Z`), or its clock's time otherwise, with no error (Q113, Q114), and passes it to the append procedure, which writes it into `created`; a null value keeps the database's `now()` (Q111). The read takes `timestamp` from the stored metadata when it converts to a valid date, otherwise from `created` (Q113). The procedure change goes into the 0.43.0 procedure (`emt_append_to_stream_v_0_43_0`) and a 0.43.0 migration, because 0.43.0 isn't released; never 0.44.0. The in-memory store keeps the caller's time, converted by the same helper, or its clock's time. Emmett's clock becomes a copy of Almanac's: a `Clock` type `{ now(): number }` and `systemClock`, both returning milliseconds since 1970 from the calculation in `emmett/src/taskProcessing/clock.ts:2-5`; Almanac's `systemClock` switches to the same calculation. The PostgreSQL and in-memory stores, the processors and the task processor take a `clock?` option, defaulting to `systemClock`; `unrefTimer` stays a helper next to Emmett's clock.

Context
- `src/packages/emmett-postgresql/src/eventStore/schema/appendToStream.ts:61,250-270` (metadata with trace ids, default partition), `consumers/messageSource/postgreSQLMessageSource.ts:55-59` (`readBatch` doesn't pass the partition), `schema/readMessagesBatch.ts:111,146`, `consumers/postgreSQLEventStoreConsumer.ts`, `consumers/postgreSQLProcessor.ts`.
- The destination is the `emt_messages` table, with the schema when one is configured, and the partition goes into `messaging.destination.partition.id`. The processor's `partition` only places the checkpoint.
- Lag and clock: `schema/tables.ts:45-65` (shared sequence, `created DEFAULT now()`, the `(transaction_id, global_position)` index, partitions split by `is_archived` at `:133-134`), `schema/readMessagesBatch.ts:100-117` (poll conditions), `emmett/src/typing/message.ts:96-105` (recorded metadata), `emmett/src/taskProcessing/clock.ts` and `taskProcessor.ts:295,309,322` (Emmett clock), `almanac/src/meters/clock.ts` (Almanac clock).
- Others: Eventuous `gap.seconds` (`research/raw/eventuous/SubscriptionMetrics.cs:51-56,74`), Axon `EventProcessorLatencyMonitor` (`research/raw/axon/axon5_metrics.html:464`).

Similar code
- `postgreSQLEventStoreConsumer.handling.int.spec.ts` and `postgreSQLEventStore.e2e.spec.ts` (ObservabilitySpec), `postgreSQLProjection.lock.int.spec.ts`.

Blocked by
Step 6.

Acceptance criteria
6. An operator using PostgreSQL sees each message's create span, tells consumers apart by the table and partition they read, finds polls and batches by their messaging attributes, and charts the processor lag.
- 6.1. (was 5.1) GIVEN the default configuration WHEN 2 messages, `msg-1` of type `ProductItemAdded` and `msg-2` of type `ProductItemRemoved`, are appended to `shopping_cart-123` in PostgreSQL THEN the append span has 2 child spans `emmett.stream.message.append ProductItemAdded` and `emmett.stream.message.append ProductItemRemoved`, each of kind PRODUCER, with the attributes shown in the create span example in "Solution".
- 6.2. (was 5.2) GIVEN the same append WHEN the messages are read back THEN each message's metadata holds the trace and span id of its own create span, not of the append span.
- 6.3. (was 5.3) GIVEN a message whose metadata already holds a trace and span id WHEN it is appended THEN it gets no create span and its metadata keeps the ids it had.
- 6.4. (was 5.4) GIVEN `spanPerAppendedMessage: false` in Emmett's observability configuration WHEN 2 messages are appended THEN no create span is recorded and both messages hold the trace and span id of the append span. This protects existing behaviour for users who switch them off.
- 6.5. (was 5.4.1) GIVEN `spanPerAppendedMessage: false` in `EmmettInstrumentation` and `true` in the event store's setup WHEN 2 messages are appended THEN each message gets its create span. (Q84)
- 6.6. (was 5.5) GIVEN an append that fails with a version conflict WHEN it ends THEN the append span has status Error and `error.type`, and the create spans that were recorded have status Unset.
- 6.7. (was 6.1) GIVEN a PostgreSQL consumer with the id `c-1`, poll tracing `verbose`, no schema configured and the default partition WHEN it polls 3 messages THEN the poll span has `messaging.system.name = emmett`, `messaging.operation.name = poll`, `messaging.operation.type = receive`, `messaging.client.id = c-1`, `messaging.batch.message_count = 3`, `messaging.destination.name = emt_messages` and `messaging.destination.partition.id = emt:default`, next to `emmett.consumer.id = c-1` and `emmett.consumer.poll.message.count = 3`.
- 6.8. (was 6.2) GIVEN the same consumer with poll tracing `verbose` WHEN a poll returns no messages THEN the poll span has `messaging.batch.message_count = 0` and `emmett.consumer.poll.empty = true`.
- 6.9. (was 7.1) GIVEN a projector `cart-summary` on PostgreSQL WHEN it handles a batch of 2 messages THEN the batch span has `messaging.system.name = emmett`, `messaging.operation.name = handle`, `messaging.operation.type = process`, `messaging.consumer.group.name = cart-summary`, `messaging.batch.message_count = 2`, `messaging.destination.name = emt_messages` and `messaging.destination.partition.id = emt:default`, next to `emmett.processor.id = cart-summary`, `emmett.processor.type = projector` and `emmett.processor.batch.message.count = 2`.
- 6.10. (was 8.1) GIVEN a reactor `shopping-cart-summary` on PostgreSQL and a message `ProductItemAdded` with the id `msg-1`, the correlation id `corr-1`, from the stream `shopping_cart-123` at position 42 WHEN the reactor handles it THEN the message span has exactly the attributes shown in the processor message span example in "Solution".
- 6.11. (was 11.1) GIVEN a PostgreSQL store with the schema `orders` WHEN a consumer polls and a processor handles a batch THEN the poll, batch and message spans have `messaging.destination.name = orders.emt_messages`.
- 6.12. (was 11.2) GIVEN a PostgreSQL message source with the partition `tenant-a`, and the messages `msg-1` in the partition `tenant-a` and `msg-2` in the default partition WHEN a processor handles what the source reads THEN it handles `msg-1` only, and its spans have `messaging.destination.partition.id = tenant-a`. (Q70)
- 6.13. (was 11.2.1) GIVEN a PostgreSQL processor whose checkpoint partition is `tenant-b`, reading from a source with the default partition WHEN it handles a batch THEN its spans have `messaging.destination.partition.id = emt:default`. (Q70)
- 6.14. (was 11.9 PostgreSQL part) GIVEN an append to a PostgreSQL store with the schema `orders` WHEN it succeeds THEN its create spans have `messaging.destination.name = orders.emt_messages` and `messaging.destination.partition.id = emt:default`.
- 6.15. (was 11.10) GIVEN any store WHEN spans and metrics are recorded THEN the destination is never part of a span name and never a metric attribute.
- 6.16. (was 18.2.2) GIVEN a PostgreSQL consumer with `pollTracing: 'active'`, the default propagation and a reactor WHEN a read is open and a poll delivers a batch THEN the poll span and the batch span have no parent, and neither is a child of the `emmett.consumer.read` span. (Q72)
- 6.17. (was 19.6) GIVEN a PostgreSQL processor `cart-summary` whose last handled message has the global position 10, in a store whose last message has the global position 14 WHEN metrics are collected THEN the gauge `emmett.processor.lag.count` is 4, with the unit `{message}` and `emmett.processor.id = cart-summary`. (Q38, Q44, Q80, Q110)
- 6.18. (was 19.6.1) GIVEN the same processor WHEN it handles the messages up to position 14, and metrics are collected again THEN the gauge is 0. (Q80)
- 6.19. (was 19.6.6) GIVEN a PostgreSQL reactor created without `checkpoints` that handled up to global position 10, in a store at 14 WHEN metrics are collected THEN the gauge is 4. (Q85)
- 6.20. (was 19.6.7) GIVEN a PostgreSQL processor that handled up to global position 10 and whose next batch fails WHEN metrics are collected THEN the gauge still counts from position 10. (Q85)
- 6.21. (was 19.6.8) GIVEN a processor restarted with a stored checkpoint at global position 10, in a store at 14 WHEN metrics are collected before it handles a message THEN the gauge is 4. (Q88)
- 6.22. (was 3.12, Q108) GIVEN the in-memory event store WHEN a processor handles a batch THEN its spans have `messaging.destination.name = emt:in_memory` and `messaging.destination.partition.id = emt:default`.
- 6.23. (was 5.1, Q108) GIVEN an append of 2 messages to the in-memory store WHEN it succeeds THEN the store records 2 create spans, with `messaging.destination.name = emt:in_memory` and `messaging.destination.partition.id = emt:default`.
- 6.24. GIVEN a PostgreSQL processor reading the partition `tenant-a` that handled the first 2 messages of `tenant-a`, after which 3 more messages are appended to `tenant-a` and 5 to the default partition WHEN metrics are collected THEN `emmett.processor.lag.count` is 3. (Q109, Q110)
- 6.25. GIVEN a PostgreSQL store whose clock is fixed at 2026-12-09T10:00:00Z WHEN a message is appended and read back THEN its metadata has `timestamp` 2026-12-09T10:00:00Z. (Q109, Q110)
- 6.26. GIVEN a PostgreSQL processor `cart-summary` whose last handled message has the `timestamp` 10:00:00, with messages after it, and a clock at 10:00:30 WHEN metrics are collected THEN the gauge `emmett.processor.lag.duration` is 30, with the unit `s` and `emmett.processor.id = cart-summary`. (Q109)
- 6.27. GIVEN the same processor once it has handled every message WHEN metrics are collected THEN `emmett.processor.lag.duration` is 0. (Q109)
- 6.28. GIVEN the in-memory store with a clock fixed at 2026-12-09T10:00:00Z WHEN a message is appended and read back THEN its metadata has `timestamp` 2026-12-09T10:00:00Z, and a processor that handled it with messages after it, at a clock of 10:00:30, has `emmett.processor.lag.duration` 30. (Q109)
- 6.29. GIVEN Almanac's and Emmett's `systemClock` WHEN `now()` is read THEN both return milliseconds since 1970, and a stopwatch started on Almanac's still measures elapsed seconds. (Q109)
- 6.30. GIVEN a task processor with a clock and `maxTaskIdleTime` WHEN a queued task has waited longer than that by the clock THEN it expires. (Q109)
- 6.31. GIVEN a PostgreSQL store whose clock is fixed at 2026-12-09T10:00:00Z WHEN a message with the metadata `timestamp` 2026-12-01T08:00:00Z is appended THEN its `created` column and its read-back `timestamp` are 2026-12-01T08:00:00Z. (Q110, Q111)
- 6.32. GIVEN a call to the append procedure with no timestamp for a message WHEN the message is read THEN `created` holds the database time and the read-back `timestamp` equals it. (Q111)
- 6.33. GIVEN a PostgreSQL store whose clock is fixed at 2026-12-09T10:00:00Z WHEN a message with the metadata `timestamp` '2026-12-01T08:00:00.000Z' as a string is appended THEN its `created` column and its read-back `timestamp` are 2026-12-01T08:00:00Z. (Q113)
- 6.34. GIVEN a PostgreSQL store and the in-memory store, each with a clock fixed at 2026-12-09T10:00:00Z, WHEN a message with the metadata `timestamp` 'not a date' is appended THEN the append succeeds and the read-back `timestamp` is 2026-12-09T10:00:00Z; in-memory, a processor that handled it with messages after it, at a clock of 10:00:30, has `emmett.processor.lag.duration` 30. (Q113)
- 6.35. GIVEN a PostgreSQL row whose stored metadata has `timestamp` 2026-12-01T08:00:00Z and whose `created` is another time WHEN it is read THEN its `timestamp` is 2026-12-01T08:00:00Z. (Q113)

Tests
- 6.1: PostgreSQL append records one create span per message - asserts names, kind producer and the attributes the criterion lists
- 6.2: read-back metadata holds each create span's ids - asserts trace and span id per message
- 6.3: user-provided trace context is kept - asserts no create span and unchanged ids
- 6.4: create spans off keeps the append span context - asserts no create span and append span ids in metadata
- 6.5: store setup overrides the instrumentation for create spans - asserts 2 create spans
- 6.6: failed append marks only the append span - asserts append status Error with error.type and create spans Unset
- 6.7: PostgreSQL poll span messaging attributes - asserts each attribute the criterion lists
- 6.8: empty poll records zero - asserts batch.message_count = 0 and poll.empty = true
- 6.9: PostgreSQL batch span messaging attributes - asserts each attribute the criterion lists
- 6.10: PostgreSQL message span has exactly the example attributes - asserts the full attribute set
- 6.11: schema goes into the destination - asserts orders.emt_messages on poll, batch and message spans
- 6.12: message source reads its partition - asserts only msg-1 handled and partition.id = tenant-a
- 6.13: checkpoint partition doesn't change the destination - asserts partition.id = emt:default
- 6.14: PostgreSQL create spans carry schema and default partition - asserts orders.emt_messages and emt:default
- 6.15: destination never in span names or metric attributes - asserts over recorded spans and metrics
- 6.16: read span is not a parent - asserts poll and batch spans have no parent while a read is open. This protects step 2's behaviour for PostgreSQL
- 6.17: PostgreSQL lag gauge - setup: append 10 messages and wait until the handler has handled position 10; then make the handler await a promise, append 4 more and collect inside when while it waits; asserts 4 with unit {message} and processor id
- 6.18: lag drops to zero when caught up - setup: release the promise and wait until position 14 is handled; asserts 0
- 6.19: lag without a checkpoint store - setup as 19.6 with no checkpoints option; asserts 4
- 6.20: lag keeps the last handled position after a failed batch - setup: two reactors on one consumer; positions 1 to 10 handled in an earlier batch, then one reactor with no retries throws for position 11 while the other keeps the consumer running; asserts the failed reactor's gauge counts from 10
- 6.21: restarted processor counts from its stored checkpoint - setup: stored checkpoint 10, store at 14, handler awaiting a promise before its first message; asserts 4
- 6.22: in-memory processor spans carry `emt:in_memory` and `emt:default` - asserts both attributes on the batch and message spans; replaces the step 3 test that asserted them absent
- 6.23: in-memory create spans carry `emt:in_memory` and `emt:default` - asserts both attributes on the 2 create spans; replaces the step 6 assertion of no destination
- 6.24: PostgreSQL lag counts only the source's partition - setup: handler awaiting a promise after the 2nd `tenant-a` message, then 3 appends to `tenant-a` and 5 to the default partition; asserts 3
- 6.25: PostgreSQL timestamp comes from the store's clock - asserts the read-back `timestamp` equals the fixed time
- 6.26: PostgreSQL time lag - setup: store clock at 10:00:00 for the handled message, then the processor's clock at 10:00:30 with messages after it; asserts 30 with unit s and processor id
- 6.27: time lag is zero when caught up - asserts 0
- 6.28: in-memory timestamp and time lag - asserts the read-back `timestamp` and a gauge of 30
- 6.29: both system clocks return milliseconds since 1970 - asserts each `now()` is within a second of `Date.now()`, and a stopwatch on a fixed clock measures the difference
- 6.30: task processor expiry follows its clock - asserts a task expires once the clock passes `maxTaskIdleTime`
- 6.31: a passed-in timestamp is kept - asserts `created` and the read-back `timestamp` are the passed-in one, not the store clock's
- 6.32: no timestamp falls back to the database time - setup: call the append procedure with a null timestamp; asserts `created` is set and the read-back `timestamp` equals it
- 6.33: a `toISOString()` string timestamp is kept - asserts `created` and the read-back `timestamp` are the passed-in time
- 6.34: a timestamp that isn't a date falls back to the clock - PostgreSQL and in-memory; asserts the append succeeds, the read-back `timestamp` is the clock's time and, in-memory, the lag duration gauge is 30
- 6.35: a stored metadata timestamp wins over `created` on read - setup: insert a row whose jsonb metadata has `timestamp` and whose `created` differs; asserts the read-back `timestamp` is the metadata one
- unit: the timestamp helper - a valid `Date` and a string in the exact `toISOString()` form give that date; an invalid `Date`, epoch milliseconds, a date-only string, a string with no zone, with an offset or without milliseconds, a day that doesn't exist (`'2026-02-30T08:00:00.000Z'`), a non-date string, an object and no value give undefined (Q114)
- extra: lag for a processor with no position - PostgreSQL processor with no stored checkpoint and messages already appended; asserts `emmett.processor.lag.count` equals the number of messages
- extra: Almanac clock anchors - stubbed `performance` and `globalThis.Temporal`, as Emmett's clock tests do; asserts milliseconds since 1970 in both branches and re-anchoring when either changes
- extra: a processor whose last handled message has no `timestamp` - covers no `emmett.processor.lag.duration` value
- extra: lag counting does not count messages of a transaction that hasn't committed - covers the `pg_snapshot_xmin` condition
- extra: a custom message source without `name` and `partition` - covers processor and poll spans with neither attribute
- extra: PostgreSQL append with no schema - covers emt_messages without a prefix
- extra: poll tracing off - covers no poll span and lag still recorded
- extra: version conflict with create spans off - covers the append span marked Error
- extra: includeMessagePayloads and messageAttributes in the PostgreSQL store's setup with the instrumentation's off - covers the fields and attributes on its create spans
- extra: spanPerAppendedMessage false in the PostgreSQL store's setup - covers no create spans

Existing tests this step breaks
PostgreSQL tests that expect messages to hold the append span's ids: update them to the create span's ids. In-memory tests that assert no destination on processor or create spans (3.12, 5.1): update them to 6.22 and 6.23. Tests that read back recorded metadata with exact equality: add `timestamp`. Tests that use Emmett's `Clock.now()` from task processing: switch to the copied clock.
```

---

## Step 8. SQLite, MongoDB, EventStoreDB and the telemetry naming document

```text
Use the `implement-step` skill.

What to build
SQLite, MongoDB and EventStoreDB each use the create spans and message payloads from step 6 when they build each message's metadata, and accept `includeMessagePayloads`, `messageAttributes` and `spanPerAppendedMessage` in their setup. Every store, including `inMemoryEventStore`, builds create spans from the stored (downcast) message after running `downcast` once per appended message (Q115). Their consumer, processor and create spans carry the destination the spec gives for each store. The SQLite message source counts the messages between two global positions with a query, as PostgreSQL does in step 7 (Q109), and an EventStoreDB source reading one stream subtracts two revisions, so they record lag; SQLite writes the caller's metadata `timestamp`, converted by the step 7 helper, or its clock's time, into its `created` column and reads `timestamp` from the stored metadata or else `created`, as PostgreSQL does in step 7 (Q111, Q113); MongoDB and EventStoreDB convert the caller's value with the same helper (Q113); MongoDB and EventStoreDB write it into the message's metadata, unless it is already there, and EventStoreDB falls back to the recorded event's `created` when the metadata has no valid `timestamp` (Q110); SQLite and EventStoreDB record `emmett.processor.lag.duration`; EventStoreDB sources reading `$all` and MongoDB sources don't, so they record none (Q92). Once the three stores are done, `src/packages/almanac/TELEMETRY_NAMING.md` is rewritten from the spec: the contract (Emmett names plus the stable OpenTelemetry parts), the naming rules, the messaging layer with semantic conventions v1.45.0, the span kind of each Emmett span, span status rules, how forwarders are instrumented, and which consumers record no lag. Each rule is an instruction with an example, a reason of one or two sentences and a permalink to its source; no history of the names, no comparison of options, no claim without a source (Q27). It describes what steps 1 to 8 built, so it is written at the end of this step. This step covers three stores and the document together at Oskar's request to merge as many steps as possible (Q90); the stores follow one pattern, and the document needs all of them.

Context
- `src/packages/emmett-sqlite/src/eventStore/schema/appendToStream.ts:90-100` (metadata with trace ids), `eventStore/consumers/messageSource/sqliteMessageSource.ts` (no partition option), `eventStore/consumers/sqliteEventStoreConsumer.ts`.
- SQLite: the destination is `emt_messages`, with the schema when one is configured, and the partition in `messaging.destination.partition.id`. SQLite has the sqlite3, D1 and Durable Object storages; the specs mirror paths under `storage/{driver}/`.
- `src/packages/emmett-mongodb/src/eventStore/mongoDBEventStore.ts:515-530` (metadata with trace ids), `eventStore/consumers/messageSource/mongoDBMessageSource.ts`, `mongoDBSubscription.ts`.
- MongoDB: the destination is the collection for single-collection storage (`emt:streams` or custom); with one collection per stream type, the source reads several collections and leaves `name` empty (Q108). MongoDB records no lag, because its checkpoint is a change stream resume token.
- `src/packages/emmett-esdb/src/eventStore/eventstoreDBEventStore.ts:325-340` (metadata with trace ids), `eventStore/consumers/messageSource/eventStoreDBMessageSource.ts`, `readLastCommittedMessageCheckpoint.ts`.
- EventStoreDB: the destination is `$all` or the subscribed stream; create spans get `$all`. Consumers of one stream record lag from stream revisions; consumers of `$all` record none, because `$all` positions are transaction log positions.
- `src/packages/almanac/TELEMETRY_NAMING.md` (current rules) and its link from `AGENTS.md`.
- Sources: `brainstorms/otel-refactoring/research/sources.md` and the pinned links already in `spec.md`.

Similar code
- `storage/sqlite3/eventStore/SQLiteEventStore.e2e.spec.ts` and `storage/sqlite3/eventStore/consumers/sqliteEventStoreConsumer.handling.int.spec.ts`; the D1 and Durable Object e2e specs.
- `mongoDBEventStore.e2e.spec.ts`, `consumers/mongoDBEventStoreConsumer.handling.int.spec.ts`.
- `eventstoreDBEventStore.observability.int.spec.ts`, `consumers/eventStoreDBEventStoreConsumer.handling.int.spec.ts`, `consumers/eventStoreDBEventStoreConsumer.observability.unit.spec.ts`, `src/packages/emmett-tests/src/eventStore/esdb/eventstoreDBEventStore.e2e.spec.ts`.
- The current `TELEMETRY_NAMING.md` structure (Rules, How Almanac helps, How Emmett applies them, References).
- Step 7 (PostgreSQL) for the pattern of create spans, destination, setup options and lag tests.

Blocked by
Step 7.

Acceptance criteria
7. An operator using SQLite sees each message's create span, the destination its consumers read and the processor lag.
- 7.1. (was 5.6 SQLite part) GIVEN an append of 2 messages to SQLite without a schema WHEN it succeeds THEN the store records 2 create spans, with `messaging.destination.name = emt_messages` and `messaging.destination.partition.id = emt:default`.
- 7.2. (was 11.3) GIVEN a SQLite store WHEN a processor handles a batch THEN its spans have `messaging.destination.name = emt_messages`, with the schema when one is configured, and `messaging.destination.partition.id` set to the partition.
- 7.3. (was 19.6.2 SQLite part) GIVEN a SQLite processor that handled up to global position 3 in a store at 5 WHEN metrics are collected THEN the gauge is 2. (Q80)
8. An operator using MongoDB sees each message's create span and the collection its consumers read.
- 8.1. (was 5.6 MongoDB part) GIVEN an append of 2 messages to MongoDB WHEN it succeeds THEN the store records 2 create spans, with the destination as in 8.4.
- 8.2. (was 11.4) GIVEN a MongoDB store with one collection for all streams WHEN a processor handles a batch THEN its spans have `messaging.destination.name = emt:streams`.
- 8.3. (was 11.5) GIVEN a MongoDB store with one collection per stream type WHEN a processor handles a batch with messages from `emt:shopping_cart` and `emt:orders` THEN neither the batch span nor the message spans have `messaging.destination.name`, because the source reads several collections and leaves its `name` empty. (Q108)
- 8.4. (was 11.9 MongoDB part) GIVEN an append to a MongoDB collection `emt:shopping_cart` WHEN it succeeds THEN its create spans have `messaging.destination.name = emt:shopping_cart`.
- 8.5. (was 19.6.3 MongoDB part) GIVEN a MongoDB consumer WHEN metrics are collected THEN it records neither `emmett.processor.lag.count` nor `emmett.processor.lag.duration`. (Q38, Q44, Q110)
9. An operator using EventStoreDB sees each message's create span, the stream its consumers read, and the processor lag where it is a message count.
- 9.1. (was 5.6 EventStoreDB part) GIVEN an append of 2 messages to EventStoreDB WHEN it succeeds THEN the store records 2 create spans, with the destination as in 9.4.
- 9.2. (was 11.6) GIVEN an EventStoreDB consumer subscribed to `$all` WHEN a processor handles a batch THEN its spans have `messaging.destination.name = $all`.
- 9.3. (was 11.7) GIVEN an EventStoreDB consumer subscribed to the stream `shopping_cart-123` WHEN a processor handles a batch THEN its spans have `messaging.destination.name = shopping_cart-123`.
- 9.4. (was 11.9 EventStoreDB part) GIVEN an append to EventStoreDB WHEN it succeeds THEN its create spans have `messaging.destination.name = $all`.
- 9.5. (was 19.6.2 EventStoreDB part) GIVEN an EventStoreDB consumer of the stream `shopping_cart-123` that handled up to revision 1 of 4 WHEN metrics are collected THEN the gauge is 3. (Q80)
- 9.6. (was 19.6.3 EventStoreDB part) GIVEN an EventStoreDB consumer of `$all` WHEN metrics are collected THEN it records neither `emmett.processor.lag.count` nor `emmett.processor.lag.duration`. (Q38, Q44, Q110)
10. A developer who adds telemetry finds every rule with its reason and its source, short enough to use as an agent skill.
- 10.1. (was 21.1) GIVEN the telemetry naming document WHEN a developer reads it THEN it states the contract, the naming rules, the messaging layer with the semantic conventions version it follows, and the span kind of each Emmett span, and each rule has a one- or two-sentence reason and a permalink to the source it relies on.
- 10.2. (was 21.2) GIVEN the telemetry naming document WHEN it is read THEN each rule is an instruction with an example, and it has no history of the names, no comparison of options and no claims without a source (Q27).
- 10.3. (was 21.5) GIVEN the telemetry naming document WHEN a developer plans a forwarder THEN it states that a forwarder uses the processor's CONSUMER spans, passes each message's creation context on unchanged, sends with a CLIENT span `emmett.processor.message.send {destination}` (or `emmett.processor.send {destination}` for a batch send, with `messaging.batch.message_count` and one link per message) that links to that context, and sets `messaging.system.name` to the broker and `messaging.message.body.size` from the sent bytes on the send span, each with a permalink to its source (Q28, Q67, Q78).

Tests
- 7.1: SQLite append records create spans with destination - asserts 2 create spans, emt_messages and emt:default
- 7.2: SQLite processor spans carry destination and partition - asserts emt_messages (with schema when set) and partition.id
- 7.3: SQLite lag gauge - setup: append 3 messages and wait until position 3 is handled; then make the handler await a promise, append 2 more and collect inside when; asserts 2
- extra: SQLite store with a schema - covers the schema in the destination
- extra: D1 and Durable Object storages - cover the same create spans
- extra: includeMessagePayloads and messageAttributes in the SQLite store's setup with the instrumentation's off - covers the fields and attributes on its create spans
- extra: spanPerAppendedMessage false in the SQLite store's setup - covers no create spans
- 8.1: MongoDB append records create spans with destination - asserts 2 create spans and the collection
- 8.2: single-collection store destination - asserts emt:streams
- 8.3: per-stream-type collections - asserts no destination name on the batch span and on the message spans
- 8.4: MongoDB create spans carry the collection - asserts emt:shopping_cart
- 8.5: MongoDB records no lag - asserts no emmett.processor.lag.count and no emmett.processor.lag.duration. This protects step 3's behaviour for MongoDB
- extra: singleCollectionName storage forms - covers string 'SINGLE_COLLECTION', custom collectionName, default collectionName, and per-stream-type returning undefined
- extra: includeMessagePayloads and messageAttributes in the MongoDB store's setup with the instrumentation's off - covers the fields and attributes on its create spans
- extra: spanPerAppendedMessage false in the MongoDB store's setup - covers no create spans
- 9.1: EventStoreDB append records create spans with destination - asserts 2 create spans and $all
- 9.2: $all consumer destination - asserts $all
- 9.3: stream consumer destination - asserts shopping_cart-123
- 9.4: EventStoreDB create spans carry $all - asserts $all
- 9.5: EventStoreDB stream consumer lag - setup: append revisions 0 and 1 to shopping_cart-123 and wait until revision 1 is handled; then make the handler await a promise, append revisions 2 to 4 and collect inside when; asserts 3
- 9.6: $all consumer records no lag - asserts no emmett.processor.lag.count and no emmett.processor.lag.duration
- extra: stream consumer that hasn't handled a message, on a stream with revisions 0 to 4 - covers the gauge showing 5
- extra: includeMessagePayloads and messageAttributes in the EventStoreDB store's setup with the instrumentation's off - covers the fields and attributes on its create spans
- extra: spanPerAppendedMessage false in the EventStoreDB store's setup - covers no create spans
- 10.1: naming document states contract, rules, messaging layer and span kinds - checked by reading: each rule has a reason and a permalink
- 10.2: naming document rules are instructions with examples - checked by reading: no history, no option comparison, no unsourced claim
- 10.3: naming document describes forwarders - checked by reading: the criterion's statements are present
- extra: every span, metric and attribute name the document mentions exists in Almanac's or Emmett's constants - checked by a search over the constants

Existing tests this step breaks
SQLite, MongoDB and EventStoreDB tests that expect messages to hold the append span's ids: update them. The naming document: validate the changed file (links resolve, names exist in the constants).
```
