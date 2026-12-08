# Proposal: telemetry names for Emmett

Status: not agreed yet.

Facts and sources are in `research/findings.md` and `research/sources.md`. Local copies of every source are in `research/raw/`.

## 1. What Emmett does, seen from telemetry

Emmett does two kinds of work, and they need different telemetry.

**Deciding.** A command handler reads a stream, folds it into state, runs `decide`, and appends the resulting events with an expected stream version. A workflow does the same for one input message and records its outputs. Inline projections and after-commit hooks run inside that append. All of this happens inside one call in one process. No message is delivered and nothing is received or settled, so this is not messaging. It is not a database client call either: the PostgreSQL, SQLite, MongoDB and KurrentDB drivers sit underneath Emmett and have their own instrumentation. Axon models the same work as INTERNAL spans (`Repository.load`, `EventStorageEngine.appendTransaction`).

**Delivering.** Appending also publishes the messages. A consumer polls the store and hands batches to processors (projectors, reactors, workflow processors). Each processor keeps its own checkpoint, handles the messages and stores the new checkpoint. This is the messaging model as OpenTelemetry defines it: a producer sends to an intermediary, and a consumer receives, processes and settles. A processor with its own checkpoint is a consumer group, which "manages offset for each group independently". Axon, KurrentDB, Eventuous and Wolverine all mark this side with PRODUCER and CONSUMER spans and connect them through the trace context stored in the message.

**Append belongs to both.** For the decider it is a store write with an expected version. For processors it is the send.

## 2. Rules

**Rule 1. Every Emmett concept has one `emmett.*` name, used everywhere it applies.** Stream, message, processor, consumer, projection, workflow and command keep Emmett names on every span, log and metric. A query on `emmett.stream.name` or `emmett.processor.id` finds every operation, whatever its kind. This is what Axon (`axoniq.*`), Marten, Eventuous and Wolverine do.

**Rule 2. A messaging operation also carries the OpenTelemetry messaging names.** Only append, poll and processor handling are messaging operations. They get the span kind, the Required and Recommended messaging attributes, and the messaging metrics, with values exactly as the spec defines them. Other operations get no messaging names.

**Rule 3. General conventions apply to every operation.** A failure sets span status `Error` and `error.type` on the span and on its duration metric. Durations are `{operation}.duration` in seconds. Counters are plural with a `{unit}`.

**Rule 4. No new names inside an OpenTelemetry namespace.** A name under `messaging.`, `error.`, `exception.` or `server.` must exist in the OpenTelemetry registry. Emmett-specific facts go under `emmett.`.

**Rule 5. Names follow `{object}.{property}`.** An underscore joins words only when a dot would change the meaning (`task_processor`, `correlation_id`). A span definition and the metrics of the same operation share a prefix (`emmett.stream.append` and `emmett.stream.append.duration`). Things the store and the processors handle are messages. Only the output of `decide` is called events.

## 3. Operations

### Messaging operations

**Append** (`emmett.stream.append`): span kind PRODUCER, because its context is the creation context stored in each message.

- Emmett: `emmett.stream.name`, `emmett.stream.append.message.count`, `emmett.stream.version.after`, `emmett.stream.append.status`, `emmett.message.correlation_id`, `emmett.message.causation_id`.
- Messaging: `messaging.system.name = emmett`, `messaging.operation.name = append`, `messaging.operation.type = send`, `messaging.destination.name` = stream name, `messaging.message.conversation_id` = correlation id, `messaging.batch.message_count` only when more than one message is appended.

**Poll** (`emmett.consumer.poll`): span kind CLIENT.

- Emmett: `emmett.consumer.id`, `emmett.consumer.poll.message.count`, `emmett.consumer.processor.count`, `emmett.consumer.poll.empty`, `emmett.consumer.poll.wait.duration`.
- Messaging: `messaging.system.name = emmett`, `messaging.operation.name = poll`, `messaging.operation.type = receive`, `messaging.client.id` = consumer id, `messaging.batch.message_count` only when more than one message is polled. No destination, because a poll reads the whole log, not one stream.

**Processor batch** (`emmett.processor.handle`): span kind CONSUMER. It links to the creation context of every message, as it does today. Every processor has this span, projectors included.

- Emmett: `emmett.processor.id`, `emmett.processor.instance.id`, `emmett.processor.type`, `emmett.processor.batch.message.count`, `emmett.processor.batch.message.types`, `emmett.processor.checkpoint.before`.
- Messaging: `messaging.system.name = emmett`, `messaging.operation.name = handle`, `messaging.operation.type = process`, `messaging.consumer.group.name` = processor id, `messaging.client.id` = processor instance id, `messaging.batch.message_count` only when the batch has more than one message.

**Processor message** (`emmett.processor.message.handle`): span kind CONSUMER. It uses the message's creation context as its parent and links to the batch span, as it does today. The spec allows a parent only for single-message spans, which this is. It exists only for processors that handle one message at a time.

- Emmett: `emmett.processor.id`, `emmett.processor.type`, `emmett.message.id`, `emmett.message.type`, `emmett.stream.name`, `emmett.stream.position`, `emmett.message.correlation_id`, `emmett.message.causation_id`.
- Messaging: `messaging.system.name = emmett`, `messaging.operation.name = handle`, `messaging.operation.type = process`, `messaging.consumer.group.name`, `messaging.client.id`, `messaging.message.id`, `messaging.message.conversation_id`, `messaging.destination.name` = the message's stream name.

The generic process span does not list `messaging.consumer.group.name`, but `messaging.process.duration` does, and the registry leaves its meaning to each messaging system. Emmett defines it as the processor id and sets it on both process spans, so a span and its metric carry the same value.

**Settle**: storing the checkpoint. Emmett records it as `emmett.processor.checkpoint.after` on the batch span and has no settle span. See section 6.

### Other operations

These are INTERNAL spans with Emmett names only. Their messaging names are removed.

- Command handling (`emmett.command.handle`): removes `messaging.system` and `messaging.destination.name`. Keeps `emmett.command.type`, `emmett.command.status`, `emmett.command.event.count`, `emmett.command.event.types`, `emmett.stream.name` and the correlation and causation ids.
- Stream read (`emmett.stream.read`): removes `messaging.operation.type = receive`, `messaging.destination.name` and `messaging.system`.
- Stream aggregate (`emmett.stream.aggregate`): removes `messaging.operation.type = process`, `messaging.destination.name` and `messaging.system`.
- Workflow handling (`emmett.workflow.handle`): removes `messaging.system`.
- Projection handling (`emmett.projection.handle`), inline and async: removes `messaging.operation.type = process`. An async projection runs inside the processor batch span, which already carries the messaging names.
- Consumer delivery, processor start, close, lock, checkpoint read and hooks: Emmett names only, as today.

Logs carry Emmett names only. They describe an operation whose span already carries the messaging names.

## 4. Emmett attribute names

Renamed to follow rules 1 and 5:

- `emmett.event.type` becomes `emmett.message.type`.
- `messaging.message.correlation_id` becomes `emmett.message.correlation_id`, and `messaging.message.causation_id` becomes `emmett.message.causation_id`.
- `messaging.message.id` used as Emmett's own message id on logs becomes `emmett.message.id`.
- `emmett.stream.read.event.count` and `event.types` become `emmett.stream.read.message.count` and `message.types`.
- `emmett.stream.append.batch_size` becomes `emmett.stream.append.message.count`.
- `emmett.projection.handling_type` becomes `emmett.projection.handling.type`.
- `emmett.projection.event_count` becomes `emmett.projection.message.count`.
- `emmett.projection.message_ids` becomes `emmett.projection.message.ids`.
- `emmett.projection.lock.failure_reason` becomes `emmett.projection.lock.failure.reason`.
- `emmett.processor.instance_id` becomes `emmett.processor.instance.id`.
- `emmett.processor.batch.size` becomes `emmett.processor.batch.message.count`.
- `emmett.processor.event_types` becomes `emmett.processor.batch.message.types`.
- `emmett.workflow.state_rebuild.event_count` becomes `emmett.workflow.state.rebuild.message.count`.
- `emmett.workflow.stream_position` is removed. It is never set, and `emmett.stream.position` is the name for a stream position.
- `emmett.consumer.batch_size` becomes `emmett.consumer.poll.message.count`.
- `emmett.consumer.processor_count` becomes `emmett.consumer.processor.count`.
- `emmett.consumer.read.messages` becomes `emmett.consumer.read.message.count`.
- `emmett.consumer.delivery.processor_id` becomes `emmett.processor.id`. It is the same processor id.

Unchanged: `emmett.command.event.count` and `event.types` (the output of `decide` is events), `emmett.task_processor.task_group.id`, and every other name in `EmmettAttributes`.

## 5. Metrics

Emmett metrics, renamed to share the prefix of their span (rule 5):

- `emmett.command.handling.duration` becomes `emmett.command.handle.duration`.
- `emmett.stream.reading.duration` becomes `emmett.stream.read.duration`.
- `emmett.stream.appending.duration` becomes `emmett.stream.append.duration`.
- `emmett.stream.aggregating.duration` becomes `emmett.stream.aggregate.duration`.
- `emmett.stream.reading.size` becomes `emmett.stream.read.messages`, unit `{message}`. In OpenTelemetry `.size` means bytes. A histogram of counted things is plural, as in `db.client.response.returned_rows`.
- `emmett.stream.appending.size` becomes `emmett.stream.append.messages`, unit `{message}`.
- `emmett.events.appended` and `emmett.events.read` become `emmett.messages.appended` and `emmett.messages.read`, unit `{message}`, labelled `emmett.message.type`.
- `emmett.processor.processing.duration` becomes `emmett.processor.handle.duration`.
- `emmett.processor.lag` keeps its name, unit `{message}`.
- `emmett.workflow.processing.duration` becomes `emmett.workflow.handle.duration`.
- `emmett.consumer.delivery.duration` becomes `emmett.consumer.deliver.duration`, labelled `emmett.processor.id`.
- `emmett.consumer.poll.duration` and `emmett.projection.refusals` keep their names.

Every duration metric keeps its `*.status` label and gets `error.type` on failure (rule 3).

Messaging metrics (rule 2). All four are Recommended, so they are emitted by default:

- `messaging.client.sent.messages`, recorded by append: `messaging.system.name`, `messaging.operation.name = append`, `error.type` on failure.
- `messaging.client.operation.duration`, recorded by append and poll: `messaging.system.name`, `messaging.operation.name`, `messaging.operation.type`, `error.type` on failure.
- `messaging.client.consumed.messages`, recorded by poll: `messaging.system.name`, `messaging.operation.name = poll`.
- `messaging.process.duration`, recorded by the processor batch: `messaging.system.name`, `messaging.operation.name = handle`, `messaging.operation.type = process`, `messaging.consumer.group.name`, `error.type` on failure. Its value is the batch span duration, as the spec asks.

None of them has `messaging.destination.name`. On metrics the spec allows it only for low-cardinality destinations, and a stream name is not one.

The cost is that append, poll and processor durations are recorded twice: once with Emmett labels, once with messaging labels.

## 6. Known deviations

- **Span names.** The messaging spec says a messaging span SHOULD be named `{messaging.operation.name} {destination}`. Emmett's destination is a stream name, which is too high in cardinality for a span name, and a poll has no destination. The spec form would leave bare `append`, `poll` and `handle`, which do not say they come from Emmett. Emmett keeps its own span names, as Axon, Marten and Eventuous do. The messaging attributes and span kinds carry the messaging meaning.
- **Span types.** The `{area}.[{kind}.]{operation}` pattern is for span definitions in semantic conventions and has Development status. Emmett span definitions stay `emmett.{object}.{operation}`.
- **No settle span.** Storing a checkpoint is the settlement. Emmett records it on the batch span and does not add a span.
- **No destination template.** Emmett has no low-cardinality form of a stream name, so `messaging.destination.template` is not set.

## 7. Almanac changes

- `MessagingAttributes` holds only registry names: `messaging.system.name` (renamed from `messaging.system`), `messaging.operation.name` (new), `messaging.operation.type`, `messaging.destination.name`, `messaging.message.id`, `messaging.message.conversation_id`, `messaging.message.body.size`, `messaging.batch.message_count`, `messaging.consumer.group.name` (new), `messaging.client.id` (new). `correlationId` and `causationId` are removed.
- `spanDefinition` gets an optional `kind`: `producer`, `client` or `consumer`. Without it the span is INTERNAL, as today.
- `MessagingMetrics` holds the four messaging metric definitions.
- `telemetryNameViolations` accepts a name in an OpenTelemetry namespace only if Almanac defines it (`MessagingAttributes`, `MessagingMetrics`, `error.type`, `exception.*`, `server.port`). Today it accepts anything under `messaging.`, which is how the made-up correlation and causation names got in. It accepts the four messaging metric names.
- `telemetryNamespaceViolations` checks attributes and metrics separately, as the Weaver policy does.

## 8. Changes to agreed or existing behaviour

These need explicit approval, because they change what users see today:

- Stream read, stream aggregate, command handling, workflow handling and projection handling lose their messaging attributes. The read, aggregate and command ones are on `main`.
- The processor batch span becomes a messaging process span with kind CONSUMER.
- The metric names from earlier commits on this branch change again (section 5), to share the span prefix.
- Four messaging metrics are added.
- `messaging.message.correlation_id` and `causation_id` disappear. Dashboards that use them must switch to `emmett.message.correlation_id` or `messaging.message.conversation_id`.

## 9. Where the changes go

- `src/packages/almanac`: `attributes/attributes.ts`, `naming/telemetryNaming.ts`, `testing/namingAssertions.ts`, the span definition and the OpenTelemetry tracer (span kind), `TELEMETRY_NAMING.md` (rewritten from this proposal), and their specs.
- `src/packages/emmett`: `observability/attributes.ts`, the event store, command handler, processor, consumer and workflow collectors, `processors/processors.ts`, `consumers/consumers.ts`, `eventStore/projections/handleInlineProjections.ts`, `eventStore/afterCommit`, and their specs.
- `src/packages/emmett-postgresql`: `postgreSQLProjection.ts`, `postgreSQLProcessorLock.ts`, and their specs.
- Docs: `src/docs` observability and error-handling pages.
- Samples: READMEs, `stack.ts`, `api.int.spec.ts`, Grafana dashboards.
