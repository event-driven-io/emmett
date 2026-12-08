# Analysis: telemetry names for Emmett 1.0

Status: superseded by `spec.md` (revision 17) and `qa.md` (up to Q89). This file is the early analysis and is kept as history; where it differs from the spec, the spec holds. Facts and their sources are in `research/findings.md`.

What the spec decided on each section:

- Section 1 and 2, the contract: as recommended. Users build on `emmett.` names and the stable OpenTelemetry parts (Q19).
- Section 3, the messaging layer: option A. Messaging span attributes pinned to v1.45.0, no messaging metrics (spec criterion 19.9).
- Section 4, which operations are messaging: poll, processor batch and processor message, as recommended, plus one PRODUCER create span per appended message inside the INTERNAL append (Q34). `spanPerAppendedMessage: false` turns the create spans off (Q69).
- Section 5, span kinds and trace structure: K1, the batch span is CONSUMER (Q51). The trace structure changed: in `links` mode the message span is a child of the batch span and links to its creation context, instead of a root (Q21). An explicit `parent` is always the real parent (Q82).
- Section 6, destination: not D1. The destination is what the consumer reads, such as `emt_messages`, with the partition in `messaging.destination.partition.id` (Q35, Q41, Q70).
- Section 7, correlation and causation: as recommended. Every scope span carries the ids from its context, generated ones included (Q76, Q86).
- Section 9, counts: as recommended.
- Section 10, inconsistencies: every `*.status` attribute and label is removed instead of being unified; span status and `error.type` say whether an operation failed, and `emmett.processor.result` keeps `ack`, `skip` or `stop` (Q24, Q72). Successful spans keep status Unset, and returned failures are marked with `scope.setStatus` (Q77, Q87, Q89). `emmett.stream.operation` stays, as Eventuous and the KurrentDB client keep the operation on store spans (Q43).
- Section 11, what Almanac enforces: as recommended, plus `externalNames` for names from other OpenTelemetry namespaces (Q79).
- Topics this analysis didn't cover are in the spec: command decide spans (Q61 to Q71, Q81), message payloads (Q44, Q47, Q56), lag (Q80, Q85, Q88), forwarders (Q67) and logs (Q83).

The goal is a set of names that Emmett keeps after 1.0. For every name Emmett emits, this analysis asks who owns it, how stable its source is, what it means in Emmett, and what comparable tools do.

## 1. What can change after 1.0

No stable Emmett release has this telemetry. Version 0.42.5 has no Almanac, and the names exist only in the 0.43.0 beta and release-candidate builds. So 1.0 is the first promise. Changing a name now costs users of stable versions nothing. Changing it after 1.0 breaks their dashboards and alerts.

Names under `emmett.` change only when Emmett changes them.

The OpenTelemetry parts have different status:

- Stable: the general naming rules (`{object}.{property}`, one name per kind, no application names inside an OpenTelemetry namespace), requirement levels, metric units, and the `error.type` attribute.
- Development: the rules for metric names, span types and system-specific names, the page on recording errors, and every messaging span, metric and attribute.

The messaging conventions change often. Breaking renames happened in v1.45.0 (`messaging.system` became `messaging.system.name`), v1.44.0 (one span definition per operation type), v1.27.0 (metrics renamed and merged, `publish` became `send`), v1.26.0 (`messaging.operation` became `messaging.operation.type`) and v1.17.0 (most attributes renamed). The naming guide also says the messaging metric names do not share a prefix with their span types yet, and issues #4291 and #4292 are open to change that.

OpenTelemetry gives one migration path for messaging instrumentations: keep emitting the current version by default until messaging is stable, then add `OTEL_SEMCONV_STABILITY_OPT_IN` with `messaging` (new names only) and `messaging/dup` (both), and drop the old names in the next major version. The text addresses instrumentations on v1.24.0 or older. It is the only path the spec documents.

So anything Emmett emits under `messaging.` will change at least once after 1.0. Anything under `emmett.` will not, unless we decide so.

## 2. The 1.0 contract

Recommendation: users build dashboards, alerts and queries on `emmett.` names and on the stable OpenTelemetry parts: span status, span kind, `error.type`, `exception.*` and durations in seconds. The documentation says so. The `messaging.` names are an extra layer for messaging-aware tools, and the documentation names the semantic-conventions version they follow.

Why: it is the only split where an OpenTelemetry change does not break a user's dashboard. Axon (`axoniq.*`), Marten, Eventuous and Wolverine all keep their own namespace for their own concepts. Wolverine shows the cost of the other way round. Its envelope spans still carry messaging names that v1.17.0 replaced, and in 7.0 it had to move `message.type` to `wolverine.message.type` because backends renamed the old name on ingest.

## 3. The messaging layer in 1.0

Option A: span kinds and messaging span attributes on the messaging operations, pinned to semantic conventions v1.45.0. No messaging metrics.

Option B: span kinds only. Add messaging attributes when messaging becomes stable. That change only adds names, so it breaks nobody.

Option C: everything the spec lists, the four messaging metrics included.

Recommendation: A.

- Span kinds belong to the OpenTelemetry trace API, and backends act on them. Axon, KurrentDB, Eventuous and Wolverine all mark message handling as CONSUMER.
- The messaging attributes let people who know OpenTelemetry, and tools that read messaging attributes, find Emmett operations without learning Emmett names. That is the "both" you asked for.
- Both means: every span keeps all its `emmett.` attributes, and the messaging spans also get the `messaging.` attributes. Where both describe the same thing, they hold the same value, for example `messaging.consumer.group.name` and `emmett.processor.id`.
- Pinning the version in Almanac keeps the future migration in one place. `MessagingAttributes` lists the v1.45.0 names, and the opt-in switch goes there when messaging becomes stable.
- No messaging metrics, for three reasons. The naming guide says they will be renamed (#4291, #4292). They would record every poll and batch duration a second time. The Emmett metrics already measure the same operations. Adding them later breaks nobody.

Cost of A: one migration after messaging becomes stable, done in Almanac, following the opt-in rules above.

## 4. Which operations are messaging

OpenTelemetry defines messaging as a producer sending messages to an intermediary, and a consumer receiving, processing and settling them. Each Emmett operation, checked against that definition:

- Append stores messages in a stream. It delivers nothing, and a message is read by a processor only if one exists and handles its type. Many events are only ever read back by their own aggregate. So append is a store write, not a send. Agreed: "Append is a store write (INTERNAL). - yes". Correction after the agreement: Axon's storage span (`EventStorageEngine.appendTransaction`) is INTERNAL, but Axon also adds a PRODUCER span per event (`EventSink.publish`), and the KurrentDB client makes its append PRODUCER. Eventuous makes it Server with `db.*` tags, and Marten has no append span. None of them puts `messaging.*` attributes on it. Oskar: "Streams are definitely internal, external depends on where we publish it." The append span's context is still stored in each message, and processors link to it. The spec allows this: "If a user provides a custom creation context in a message, this context SHOULD NOT be modified".
- Consumer poll pulls messages from the store for its processors. Operation type `receive`.
- Processor batch and processor message hand delivered messages to the handlers. Operation type `process`.
- Storing the processor checkpoint tells the store that messages are processed. Operation type `settle`.
- Stream read and aggregate load one stream to rebuild state for a decision. Nothing is delivered, settled or checkpointed. Axon models this as `Repository.load`, INTERNAL. On `main`, read is tagged `receive` and aggregate `process`, which is wrong by these definitions.
- Command handling receives the command through a function call, usually from an HTTP handler. No intermediary.
- Workflow handling: when a processor delivers the input, the processor message span is already the process span. When code calls `handleWorkflow` directly, there is no intermediary.
- Inline projections and after-commit hooks run inside the append call.
- Async projection handling runs inside the processor batch span, which is already the process span.

Recommendation: only poll, processor batch and processor message carry messaging attributes and a non-INTERNAL kind. Every other span, append included, is INTERNAL with Emmett names only.

## 5. Span kinds and trace structure

Emmett today:

- Processors default to `propagation: 'links'`. The batch span is a root span that links to the creation context of each message. The message span is also a root span, linked to its message's creation context and to the batch span.
- With `propagation: 'propagate'`, the message span becomes a child of the append span that produced the message.
- Poll spans are off by default.

This already matches the spec. Links are the default, and a single-message process span MAY use the creation context as its parent if the instrumentation documents it and makes it configurable.

Tempo pairs spans only through parent and child. A CONSUMER root span without a PRODUCER parent shows as an edge from a `user` node. Because append is INTERNAL, Tempo draws no edge from the appending service to the processing service in either mode. In `propagate` mode the trace view still shows the message span under the append span.

Options for the processor batch span:

- K1: CONSUMER. It is the spec's batch process span: one span, many messages, a link to each creation context. The message span is CONSUMER too.
- K2: INTERNAL, like Axon's `StreamingEventProcessor.batch`. Only the message span is CONSUMER.

Recommendation: K1. Projectors handle the whole batch and have no message span, so under K2 a projector would have no consumer span, although it is a consumer. Under K1 every processor has a process span, and each span definition has one fixed kind. The cost: a reactor has a CONSUMER span for the batch and one for each message, and with links each CONSUMER root adds to the `user` edge in Tempo.

Append is INTERNAL (agreed). Poll is CLIENT, as the spec defines receive. A CLIENT span without a peer attribute creates no virtual node in Tempo.

## 6. Messaging destination

The spec says the destination "SHOULD uniquely identify a specific queue, topic or other entity within the broker". A span must carry it when it applies to the single message, or to all messages of a batch. In span names and on metrics it must be low-cardinality, and `messaging.destination.template` is the low-cardinality form.

"If the broker doesn't have such notion, it SHOULD uniquely identify the broker."

Since append is a store write, a stream is not "where messages are sent to". Processors do not read streams either. They read what the consumer polls:

- PostgreSQL: the `emt_messages` table in the configured database schema, filtered by one partition (`emt:default` unless set).
- EventStoreDB: `$all`, or one stream the consumer subscribes to.
- The other stores: their whole message log.

So the thing processors consume from is the event store's log. To put that in `messaging.destination.name`, Emmett would need a name that identifies one event store, for example `shop` for the store in the `shop` schema of some PostgreSQL database. Emmett has no such name today. A store is created from a connection string and options, and has no `name` option. Building one from the connection string would put host and database names into telemetry, and different stores would need different rules.

Options:

- D1: no destination. Document it as a deviation: Emmett has no name for an event store. Processor message spans keep `emmett.stream.name`, which says where the message was appended.
- D2: add a `name` option to event stores, and use it as the destination on poll and processor spans. This is a new concept and needs your request.
- D3: the message's stream name on the processor message span, as `main` did for append. This repeats `emmett.stream.name` under a name whose meaning, "where messages are sent to", no longer fits.

Recommendation: D1. Adding a store name later (D2) only adds an attribute, so it breaks nobody.

Never in span names or metric attributes, whatever the option: stream names are high-cardinality.

## 7. Correlation and causation ids

They belong to Almanac's scope context (`ObservabilityContext`), not to Emmett. Almanac's OpenTelemetry logger, log formatter and Pino tracer write them as `messaging.message.correlation_id` and `messaging.message.causation_id`. Neither name exists in the OpenTelemetry registry, and the naming guide advises against new names inside an OpenTelemetry namespace. Emmett sets them on command, workflow and append spans, but not on processor message spans, although those take both ids from the message.

Recommendation:

- Almanac names them `{prefix}.message.correlation_id` and `{prefix}.message.causation_id`, with the prefix it already uses for `{prefix}.scope.type` and `{prefix}.scope.main`. In Emmett they become `emmett.message.correlation_id` and `emmett.message.causation_id`. Underscores, because `correlation.id` would turn "correlation" into an object.
- Every scope span carries both, processor message spans included. Logs already do.
- Processor message spans also get `messaging.message.conversation_id` with the correlation id. Poll and batch spans cover many messages with different correlation ids, so they do not. The spec describes that attribute as "Sometimes called Correlation ID". Causation has no messaging counterpart.

## 8. Events and messages

Agreed earlier. "Message" for anything that goes into or comes out of the store, because workflows already store commands and the store is becoming a message store. "Event" only where the types guarantee events: the output of `decide` and command handlers (`emmett.command.event.*`) and what projections handle (`emmett.projection.event.*`). Workflow outputs stay `emmett.workflow.output.*`, because they can be commands or events.

## 9. Counts

I told you earlier that `.size` means bytes in OpenTelemetry. That was wrong. `db.operation.batch.size` and `cassandra.page.size` are counts. The registry uses `.size`, `.count` (`messaging.batch.message_count`) and plural nouns (`db.response.returned_rows`) for numbers of things.

Recommendation: attributes say what they count, as `{object}.{thing}.count`, for example `emmett.stream.append.message.count` and `emmett.command.event.count`. With the event and message rule, the noun carries meaning, and `.size` hides it. Histograms of counts use a plural noun, as `db.client.response.returned_rows` does: `emmett.stream.append.messages` and `emmett.stream.read.messages`. Units are `{message}` or `{event}` to match.

## 10. Inconsistencies in the code

Each one is fixed in the same sweep.

- `emmett.processor.status` has two value sets. The batch span gets `ACK`, `SKIP`, `STOP`, or lowercase `ack` when the handler returns nothing. The duration metric gets `success` or `failure`. Recommendation: `emmett.processor.status` is `success` or `failure` everywhere, like every other `*.status`, and the handler result becomes `emmett.processor.result` with `ack`, `skip` or `stop`.
- `emmett.workflow.state_rebuild.event_count` holds the stream version, not an event count. The command handler records the same fact as `emmett.stream.version.before`. Recommendation: workflows record `emmett.stream.version.before` and `after`, and the state-rebuild attribute goes.
- `emmett.processor.checkpoint.after` is defined but never set, so the settle step leaves no trace. Recommendation: set it on the batch span after the checkpoint is stored.
- `emmett.workflow.stream_position` is defined but never set. Recommendation: remove it.
- `emmett.consumer.delivery.processor_id` is the processor id under a second name. Recommendation: use `emmett.processor.id`.
- `emmett.stream.operation` repeats the span name. The SQLite and EventStoreDB end-to-end tests assert it, so removing it needs your approval. Recommendation: remove it.
- `scope.setAttributes` on a child scope also writes to the root span by default. So the append span's correlation ids, status and version also land on the command span. For Emmett names that is intended. For messaging names it would put producer attributes on an INTERNAL span. Rule: messaging attributes are set only as start attributes of the messaging span, never through `setAttributes`.
- Duration metrics carry `*.status` but no `error.type` on failure. Spans already get `error.type` from the tracer. Recommendation: add `error.type` to duration metrics on failure.
- The command span and the append span set `messaging.batch.message_count`, although neither is messaging. The processor batch span is a batch operation, so it always sets it. The processor message span handles one message, so it never sets it.
- `{event}` is the unit of `emmett.processor.lag` and of the stream histograms and counters, although they count messages.

## 11. What Almanac enforces

These checks make the rules hold without review:

- `MessagingAttributes` contains only v1.45.0 registry names: `system.name`, `operation.name`, `operation.type`, `message.id`, `message.conversation_id`, `batch.message_count`, `consumer.group.name`, `client.id`. The made-up correlation and causation names go.
- `telemetryNameViolations` accepts a name inside an OpenTelemetry namespace only if Almanac defines it. Today it accepts anything under `messaging.`, which is how the made-up names got in.
- `spanDefinition` takes a kind: `producer`, `consumer` or `client`. Without one the span is INTERNAL.
- The naming assertions fail when an INTERNAL span carries a `messaging.` attribute.

## 12. Decisions for you

Agreed: append is a store write, INTERNAL, with no messaging attributes.

Agreed: messaging spans carry both their `emmett.` attributes and the `messaging.` attributes. Oskar: "Fine with both."

1. Contract (section 2): `emmett.` names plus the stable OpenTelemetry parts, with messaging as a versioned extra layer.
2. Messaging layer (section 3): A, B or C. I recommend A.
3. Processor batch span kind (section 5): K1 or K2. I recommend K1.
4. Destination (section 6): D1, D2 or D3. I recommend D1, no destination.
5. Correlation and causation (section 7): `emmett.message.correlation_id` and `emmett.message.causation_id` through Almanac's prefix, plus `messaging.message.conversation_id` on processor message spans.
6. Processor status (section 10): `status` as success or failure, and `result` as ack, skip or stop.
7. `emmett.stream.operation` (section 10): remove it, which changes asserted behaviour.
