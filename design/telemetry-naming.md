# Telemetry naming

Almanac and Emmett name spans, metrics, attributes and logs by the rules on this page, so a dashboard or a trace query written for one part of the system works for the rest. Each rule says what to do, gives an example, says why, and links to its source.

Links to the OpenTelemetry semantic conventions point to commit [`c5d086c`](https://github.com/open-telemetry/semantic-conventions/tree/c5d086c70a51511cc290d562e1fb884a4cad9696), the v1.45.0 release line. Links to the OpenTelemetry specification point to commit [`7394f21`](https://github.com/open-telemetry/opentelemetry-specification/tree/7394f2119f3bf3708b202fda0b454b94c70c0136).

## Contract

Build dashboards, alerts and queries on `emmett.` names and on the stable parts of OpenTelemetry: span status, span kind, `error.type`, `exception.*` and durations in seconds. Treat `messaging.*` attributes as a copy for tools that understand them.

Why: Emmett decides when its own names change. The messaging conventions are marked Development and may still rename attributes ([messaging-spans.md:7](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/messaging/messaging-spans.md#L7)), while `error.type` is Stable ([messaging-spans.md:407](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/messaging/messaging-spans.md#L407)).

## Naming rules

### Prefix every name you define

Start a name you define with your project's prefix: `emmett.processor.id`, not `processor.id` or `messaging.processor.id`. Keep standard names, such as `error.type`, as OpenTelemetry spells them.

Why: OpenTelemetry owns the unprefixed namespaces and warns that reusing them "may result in a name clash in the future" ([naming.md:199-204](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/general/naming.md#L199-L204)). One prefix also finds all Emmett telemetry with one query, `emmett.*`.

### Write names in lowercase snake_case, with dots between namespaces

Write `emmett.projection.handling_type`, not `emmett.projection.handlingType` or `emmett.projection_handling_type`.

Why: names "SHOULD be lowercase", dots delimit namespaces and underscores separate words ([naming.md:64-85](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/general/naming.md#L64-L85)).

### Put the object before its property or operation

Write `emmett.processor.lock.acquire` and `emmett.command.event.count`, not `emmett.processor.acquire_lock` or `emmett.command.event_count`.

Why: OpenTelemetry uses `{object}.{property}` and says to avoid an underscore "if this object could have other properties" ([naming.md:74-77](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/general/naming.md#L74-L77)). A query for `emmett.command.event.*` then finds every property of the events.

### Never use a name as a namespace too

Name checkpoint values `emmett.processor.checkpoint.before` and `emmett.processor.checkpoint.after`, never also `emmett.processor.checkpoint`. The rule covers attribute and metric names together, so the lag gauges are `emmett.processor.lag.count` and `emmett.processor.lag.duration`.

Why: "Names SHOULD NOT coincide with namespaces", because "every existing name prohibits existence of an equally named namespace in the future" ([attribute-naming.md, specification v1.20.0](https://github.com/open-telemetry/opentelemetry-specification/blob/v1.20.0/specification/common/attribute-naming.md)).

### Name spans `{operation} {target}`, with a target from a small set

Name a span with a fixed operation, a space and an optional target, such as a message type, projection name or processor id: `emmett.command.handle AddProductItem`, `emmett.processor.handle carts-projector`, `emmett.stream.append`. Never put a stream name or a message id in the span name; put it in an attribute.

Why: a span name identifies a class of spans, so "get_user" is a good name and "get_user/314159" is not ([trace/api.md:332](https://github.com/open-telemetry/opentelemetry-specification/blob/7394f2119f3bf3708b202fda0b454b94c70c0136/specification/trace/api.md#L332)). Tempo makes one span metric series per span name by default ([span-metrics-metrics-generator.md:86](https://github.com/grafana/tempo/blob/011fe7133af8124ef07eea0478bc77d347247e8b/docs/sources/tempo/metrics-from-traces/span-metrics/span-metrics-metrics-generator.md#L86)).

### Keep the span kind out of the name

Write `emmett.processor.handle`, not `emmett.consumer.processor.handle`.

Why: each Emmett operation runs on one side only, and OpenTelemetry leaves the side out of a name when the area already implies it ([naming.md:418-421](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/general/naming.md#L418-L421)).

### Name counters with a plural noun, and values that go up and down with `.count`

Name a counter `emmett.stream.append.messages` or `emmett.projection.handle.refusals`, and a gauge of a number of things `emmett.processor.lag.count`. Never end a name with `_total`.

Why: counters "SHOULD prefer pluralization", up-down values use `.count`, and neither appends `_total` because up-down counters would look like monotonic sums and counters would be confusing in delta backends ([naming.md:340-358](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/general/naming.md#L340-L358)).

### Start every operation metric with its span name, and match span count attributes

Start every metric about an operation with its span's operation name: `emmett.stream.append.duration`, `emmett.stream.append.messages` and `emmett.stream.append.message.count` for `emmett.stream.append`. Name a count attribute `{object}.{thing}.count` (`emmett.stream.append.message.count`, not `batch_size`), and give a histogram of the same value that exact attribute name.

Why: a span type and the metrics describing the same operation "SHOULD share a prefix" ([naming.md:452-454](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/general/naming.md#L452-L454)), and using `{object}.{property}` keeps related count attributes and histograms under one namespace ([naming.md:74-77](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/general/naming.md#L74-L77)).

### Use `message` for store and consumer operations, and `event` only where types guarantee events

Name store, consumer and processor telemetry with `message` (`emmett.stream.append.messages`, `emmett.processor.batch.message.count`), and use `event` only for what `decide` and command handlers return and what projections handle (`emmett.command.event.count`, `emmett.projection.event.count`).

Why: Emmett's stores and consumers carry both events and commands as `Message` values (`src/packages/emmett/src/typing/message.ts`), while OpenTelemetry's messaging conventions name units of transport `message` ([messaging-spans.md:235](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/messaging/messaging-spans.md#L235)).

### Name a duration `{operation}.duration` and record it in seconds

Name the duration of an operation after its span, `emmett.stream.append.duration` for `emmett.stream.append`, and record seconds with the unit `s`.

Why: a histogram of operation durations "should be called `{operation name}.duration`" ([naming.md:398-400](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/general/naming.md#L398-L400)), and a span type and its metrics share a prefix ([naming.md:452-454](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/general/naming.md#L452-L454)). With seconds everywhere, Emmett and HTTP latency fit on one panel, as `http.server.request.duration` uses `s` ([http-metrics.md](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/http/http-metrics.md#L75)).

### Put units in the unit field, not in the name

Give `emmett.processor.lag.count` the unit `{message}` and `emmett.processor.lag.duration` the unit `s`. Count messages with `{message}` everywhere.

Why: "Units do not need to be specified in the names since they are included during instrument creation" ([naming.md:409-411](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/general/naming.md#L409-L411)).

### Write operation values the way the span names the operation

Set `emmett.stream.operation` to `append` on the `emmett.stream.append` span, not `appendToStream`, and `messaging.operation.name` to the last segment of the span operation: `poll`, `handle` or `append`.

Why: one spelling for names and values lets one filter find them all, as OpenTelemetry's own values such as `process` and `receive` do ([messaging-spans.md:235-239](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/messaging/messaging-spans.md#L235-L239)).

### Name message fields from a template, and only on spans

Put a message's top-level field `productId` in `emmett.message.data.productId`. Declare `emmett.message.data.` as a template prefix; never use the prefix as a name, and never put message data on metrics.

Why: OpenTelemetry defines dynamic names as a template whose last segment is dynamic ([how-to-write-conventions/README.md:116](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/how-to-write-conventions/README.md#L116)). High-cardinality and unbounded values belong on spans, not on metric attributes ([how-to-write-conventions/README.md:480-482](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/how-to-write-conventions/README.md#L480-L482)).

## Messaging layer

Emmett follows the messaging semantic conventions v1.45.0 ([CHANGELOG.md:12](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/CHANGELOG.md#L12)). Almanac's `MessagingAttributes` holds the only copy of these names.

### Give each Emmett span its kind

- `emmett.stream.message.append {message type}`: PRODUCER, one for each appended message, as a child of `emmett.stream.append`.
- `emmett.consumer.poll`: CLIENT, one fetch from the store.
- `emmett.processor.handle {processor id}`: CONSUMER, one batch.
- `emmett.processor.message.handle {message type}`: CONSUMER, one message of a reactor.
- Every other Emmett span, such as `emmett.command.handle`, `emmett.command.decide`, `emmett.stream.append`, `emmett.projection.handle` and `emmett.consumer.deliver`, is INTERNAL and carries no `messaging.` attribute.

Why: OpenTelemetry gives `create` the kind PRODUCER, `receive` CLIENT and `process` CONSUMER ([messaging-spans.md:243-251](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/messaging/messaging-spans.md#L243-L251)). A create span "always refer[s] to a single message" and gives it a unique creation context ([messaging-spans.md:235](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/messaging/messaging-spans.md#L235)).

### Set the messaging attributes on messaging spans only

Give a messaging span `messaging.system.name = emmett`, `messaging.operation.name`, `messaging.operation.type` and the destination. A poll span also gets `messaging.batch.message_count` and `messaging.client.id`; a batch span gets `messaging.batch.message_count` and `messaging.consumer.group.name`; a create span gets `messaging.message.id`; and a processor message span gets `messaging.message.id` and `messaging.message.conversation_id`. Almanac's naming check fails a span whose definition has no messaging kind and that carries a `messaging.` attribute.

Why: these are the attributes the messaging spans define, `messaging.operation.name` and `messaging.system.name` being Required ([messaging-spans.md:405-406](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/messaging/messaging-spans.md#L405-L406)).

### Repeat each messaging value in its `emmett.` name

Set `messaging.consumer.group.name` and `emmett.processor.id`, `messaging.message.id` and `emmett.message.id`, and `messaging.client.id` and `emmett.consumer.id` to the same value.

Why: the contract above promises the `emmett.` names, so they stay on the span while the messaging names may change ([messaging-spans.md:7](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/messaging/messaging-spans.md#L7)).

### Record where a consumer reads as its destination

Set `messaging.destination.name` to the place the messages are read from or written to, and `messaging.destination.partition.id` to its partition:

- PostgreSQL and SQLite: `emt_messages`, prefixed with the schema when one is configured (`orders.emt_messages`), and the partition, such as `emt:default`.
- MongoDB: the collection, such as `emt:shopping_cart`. A source that reads a collection per stream type sets no name.
- EventStoreDB: `$all` or the subscribed stream, such as `shopping_cart-123`. Create spans get `$all`.
- In-memory: `emt:in_memory` and `emt:default`.

Why: OpenTelemetry removed `messaging.source.*` to "use `messaging.destination.*` attributes on producer and consumer to describe messaging queue or topic" ([CHANGELOG.md:1916-1917](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/CHANGELOG.md#L1916-L1917)). A batch span gets the destination only when it "applies to all messages in the batch" ([messaging-spans.md:447](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/messaging/messaging-spans.md#L447)).

### Link processing to the creation context

Store each message's create span context in its metadata. In the default `links` mode, start each message span as a new trace that links to the batch span and to the creation context. With `propagate`, make the creation context the parent.

Why: a producer "SHOULD attach a message creation context to each message" ([messaging-spans.md:186-188](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/messaging/messaging-spans.md#L186-L188)), and using it as the parent of a process span is "NOT RECOMMENDED" by default ([messaging-spans.md:343](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/messaging/messaging-spans.md#L343)).

### Let users turn create spans off

Accept `spanPerAppendedMessage: false` in `EmmettInstrumentation` and the event store setup; the messages then carry the append span's context.

Why: OpenTelemetry finds it "RECOMMENDED to provide a configuration option allowing to disable 'Create' span creation" ([messaging-spans.md:286-287](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/messaging/messaging-spans.md#L286-L287)).

## Span status

Leave a successful span with status Unset. Mark a failed operation with status Error and `error.type`, whether the error is thrown or returned, for example a handler that returns `stop({ error })`. Keep an answer that is not a failure, such as a command `reject` or a processor `skip`, Unset.

Why: libraries "SHOULD leave the status code as `Unset` unless there is an error" ([trace/api.md:617-618](https://github.com/open-telemetry/opentelemetry-specification/blob/7394f2119f3bf3708b202fda0b454b94c70c0136/specification/trace/api.md#L617-L618)), and a failed operation "SHOULD set the span status code to `Error`" and `error.type` ([recording-errors.md:49-50](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/general/recording-errors.md#L49-L50)). An HTTP server leaves a 4xx unset in the same way ([http-spans.md:101](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/http/http-spans.md#L101)).

Add `error.type` to a duration metric only when the operation failed, and add no status label.

Why: `error.type` is set "If and only if the messaging operation has failed" ([messaging-metrics.md:76](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/messaging/messaging-metrics.md#L76)).

## Processor lag

Record `emmett.processor.lag.count` and `emmett.processor.lag.duration` when metrics are collected, labelled `emmett.processor.id`. Record no lag for consumers whose positions are not message counts: MongoDB consumers, whose checkpoint is a change stream resume token, and EventStoreDB consumers of `$all`, whose positions are transaction log positions. EventStoreDB consumers of one stream count revisions.

Why: Eventuous measures the "Gap between the last processed event and the stream tail" when metrics are collected ([SubscriptionMetrics.cs:43-48](https://github.com/Eventuous/eventuous/blob/6c4bc8617feec559baec221fb4efc8cf047b90e5/src/Core/src/Eventuous.Subscriptions/Diagnostics/SubscriptionMetrics.cs#L43-L48)). A difference of two log positions or resume tokens is not a number of messages.

## Forwarders

A forwarder is a processor with `emmett.processor.type = forwarder` that sends messages to a broker. Instrument it as follows:

- Handle messages with the CONSUMER batch and message spans every processor has.
- Pass each message's creation context on unchanged in the message you send. Why: the creation context SHOULD be attached "in such a way that it cannot be changed by intermediaries" ([messaging-spans.md:186-188](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/messaging/messaging-spans.md#L186-L188)).
- Send with a CLIENT span `emmett.processor.message.send {destination}`, a child of the message span, that links to the creation context. For a batch send, use `emmett.processor.send {destination}` with `messaging.batch.message_count` and one link per message. Why: a send is PRODUCER only "if the context of the 'Send' span is used as creation context" ([messaging-spans.md:248](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/messaging/messaging-spans.md#L248)), and it "SHOULD always link to the creation context" ([messaging-spans.md:279-280](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/messaging/messaging-spans.md#L279-L280)).
- On the send span, set `messaging.system.name` to the broker, such as `kafka`, `messaging.destination.name` to the topic or queue, `messaging.operation.name = send`, `messaging.operation.type = send`, and `messaging.message.body.size` from the sent bytes. Why: the system name is the system the span talks to, from OpenTelemetry's list of values ([messaging-spans.md:488-499](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/messaging/messaging-spans.md#L488-L499)), and the body size is defined in bytes ([registry/attributes/messaging.md](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/registry/attributes/messaging.md)). Store spans never set it, because Emmett never holds the serialised bytes.

## Logs

Name a log after the span of the operation it is about, followed by what happened: `emmett.processor.message.handle.exception`, `emmett.consumer.start.retry`, `emmett.processor.start.completed`. Name it so even when another span writes it, such as `emmett.processor.close.exception` written by a consumer. Name a log that no span covers in full, object first: `emmett.server.listening`.

Why: OpenTelemetry asks for "a fully qualified, domain-specific name when the event is tied to a specific operation", such as `http.client.request.exception` ([events.md:81-83](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/general/events.md#L81-L83)).

Keep the name the same for every occurrence: put what differs in attributes or the level. `emmett.consumer.stop.completed` is `info` after a clean stop and `error`, with the error, after a failure. Why: event names "MUST NOT include dynamic values", and a query for one name "should get events that comply with" one definition ([events.md:74-80](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/general/events.md#L74-L80)).

Do not log what a span already records:

- Do not log the start or end of an operation that has a span.
- Record the outcome of a whole operation as a span attribute, such as `emmett.processor.lock.acquire.result`.
- Log lifecycle moments at `info`, such as `emmett.processor.start.completed` and `emmett.consumer.stop.completed`, so an application that only collects logs sees them.
- Log warnings and errors, such as `emmett.processor.message.handle.retry` and `emmett.command.handle.exception`.

Why: OpenTelemetry records operations with a duration as spans, and data that "describes the operation as a whole" as span attributes ([events.md:43-46](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/general/events.md#L43-L46), [events.md:58](https://github.com/open-telemetry/semantic-conventions/blob/c5d086c70a51511cc290d562e1fb884a4cad9696/docs/general/events.md#L58)).

### Seeing spans without OpenTelemetry

Use `consoleTracer()` or `pinoTracer(pino)` to write one line for each span when it ends, with its duration and attributes. `consoleTracer({ mode: 'simple' })` writes the name, the duration in seconds, `[failed]` for a failure, and the attributes as `key=value`:

```text
[span] test.lock.acquire (0.002s) test.processor.id=carts test.reason="held by other" test.count=2
```

Why: Micrometer's `ObservationTextPublisher` publishes observations as log lines in the same way ([Micrometer observation components](https://docs.micrometer.io/micrometer/reference/observation/components.html)), and Go's [`slog.TextHandler`](https://pkg.go.dev/log/slog#TextHandler) writes `key=value` pairs after the message, so a line says which processor it is about.

## How Almanac helps

Almanac expresses these rules in its API and checks them in tests.

`spanDefinition(operation)` defines a span without a target, `spanDefinition(operation, { requiresTarget: true })` one that needs a target, and `kind` declares `client`, `producer` or `consumer`:

```ts
const Spans = {
  streamAppend: spanDefinition('emmett.stream.append'),
  messageAppend: spanDefinition('emmett.stream.message.append', {
    requiresTarget: true,
    kind: 'producer',
  }),
};

await scope.scope(Spans.messageAppend, record, { target: 'CartOpened' });
```

A span that requires a target does not compile without `target`, and Almanac builds the `{operation} {target}` name. Span, metric and log names have the type `TelemetryName`, a lowercase string with at least one dot.

A meter accepts only metric definitions, and each requires a unit. `durationDefinition(name)` records seconds with the unit `s` and suggests bucket boundaries; its timer takes the attributes at the end, when the failure is known:

```ts
const Metrics = {
  appendedMessages: counterDefinition('emmett.stream.append.messages', {
    unit: '{message}',
  }),
  appendDuration: durationDefinition('emmett.stream.append.duration'),
};

const timer = meter.duration(Metrics.appendDuration).startTimer();
try {
  await append();
  timer.stop();
} catch (error) {
  timer.stop({ 'error.type': errorType(error) });
  throw error;
}
```

`scope.setStatus({ code: 'error', error })` marks a span failed without throwing. A log takes its name first: `scope.log(LogEvent.warn('emmett.processor.message.handle.retry', { body, attributes, error }))`.

`TelemetryNaming` states the convention, and `ObservabilitySpec.for({ naming })` checks every span, metric, attribute and log name a test records against it:

```ts
const naming: TelemetryNaming = {
  prefix: 'emmett',
  standardNamespaces: OpenTelemetryNamespaces,
  templatePrefixes: ['emmett.message.data.'],
  externalNames: ['request'],
};
```

A name inside an OpenTelemetry namespace passes only if `MessagingAttributes` defines it, it is `error.type` or `exception.*`, or `externalNames` lists it. `telemetryNamespaceViolations(names)` reports a name that is also the namespace of another name.

## How Emmett applies them

Emmett keeps every span, metric and attribute name in [attributes.ts](../src/packages/emmett/src/observability/attributes.ts): `EmmettSpans`, `EmmettMetrics` and `EmmettAttributes`. Code uses these constants and never writes a name as a string literal. Log names are built from the span definition, such as `` `${EmmettSpans.processor.close.operation}.exception` ``.

`EmmettTelemetryNaming` is the convention for Emmett, and [attributes.unit.spec.ts](../src/packages/emmett/src/observability/attributes.unit.spec.ts) checks every constant against it. Observability tests use `ObservabilitySpec.for({ naming: EmmettTelemetryNaming })` and list names that stand in for application code in `externalNames`.

To add a span, metric or attribute:

1. Add it to `EmmettSpans`, `EmmettMetrics` or `EmmettAttributes`, and to the expectations in `attributes.unit.spec.ts`.
2. Give a span its target and kind in the definition, and a metric its unit.
3. Assert the name, kind, attributes and unit in a test that uses `ObservabilitySpec.for({ naming })`.
4. Update the sample Grafana dashboards and the docs if they show the name.

To add a log, first check that it is not an operation outcome or a start or end, then name it after its span and assert it with `logged(level, name, { attributes, error })`.
