# Telemetry naming

Almanac and Emmett name spans, metrics, attributes and logs the same way, so that a dashboard or a trace query written for one part of the system works for the rest. This page states the rules, shows how Almanac checks them, and explains how Emmett applies them.

The rules follow the [OpenTelemetry semantic conventions](https://opentelemetry.io/docs/specs/semconv/general/naming/). Backends such as Grafana, Tempo, Jaeger and Prometheus, and the OpenTelemetry Collector, expect names in that shape. When our names match, users can put Emmett telemetry next to their HTTP, database and messaging telemetry without renaming or translating it.

## Rules

Every name that a library or an application defines starts with its own prefix, for example `emmett.`. Standard OpenTelemetry names, such as `messaging.operation.type` or `error.type`, keep their own spelling.

Why: OpenTelemetry owns the names without a prefix, such as `messaging.*`, `db.*` or `http.*`, and adds new ones in each release. A custom name without a prefix can clash with a future standard name, and then one attribute has two meanings. The conventions recommend a project or company namespace for custom names. The prefix also lets users find all Emmett telemetry with one query, such as `emmett.*`. We use the standard names where they fit, because backends and dashboards already understand them.

Names are lowercase. Dots separate namespaces, and underscores separate words inside one namespace: `emmett.projection.handling_type`, not `emmett.projection.handlingType` or `emmett.projection_handling_type`.

Why: this is the OpenTelemetry rule for all names. Some backends do not treat names as case-sensitive, and Prometheus turns dots into underscores. With mixed casing, `handlingType` and `handling_type` can end up as two series or two attributes for the same thing. The dot also has a meaning: it starts a namespace. `emmett.projection_handling_type` puts the attribute outside the `emmett.projection` namespace, so a query for `emmett.projection.*` misses it.

A name puts the object before the property or operation: `emmett.processor.lock.acquire`, not `emmett.processor.acquire_lock`. Related names then share a prefix, so `emmett.processor.lock.*` finds every lock span and attribute.

Why: OpenTelemetry names go from the general to the specific, such as `http.request.method` or `messaging.destination.name`. A new name then fits into an existing namespace, and does not start a new one. For example, a future `emmett.processor.lock.wait.duration` sits next to the lock spans without renaming them.

When an object has more than one property, its properties go into its namespace: `emmett.command.event.count` and `emmett.command.event.types`, not `emmett.command.event_count` and `emmett.command.event_types`. The same holds when the namespace already exists: `emmett.processor.batch.size` sits next to `emmett.processor.batch.checkpoint.first`.

Why: the [OpenTelemetry naming conventions](https://opentelemetry.io/docs/specs/semconv/general/naming/) use `{object}.{property}` and say to avoid an underscore "if this object could have other properties". A query for `emmett.command.event.*` then finds every property of the events, as a query for `emmett.projection.*` finds every projection attribute.

A name is never also a namespace. A checkpoint that has `before` and `after` properties is `emmett.processor.checkpoint.before`, `emmett.processor.checkpoint.after` and `emmett.processor.checkpoint.last`, never `emmett.processor.checkpoint` on its own. This holds for attribute and metric names together.

Why: OpenTelemetry stated it as a rule: "Names SHOULD NOT coincide with namespaces", because "every existing name prohibits existence of an equally named namespace in the future". It renamed its own names to follow it, for example `db.system` to `db.system.name` and `deployment.environment` to `deployment.environment.name`. Its metric conventions add that "metric names and attributes exist within a single universe and a single hierarchy". Some backends store dotted names as nested objects. Elasticsearch, for example, cannot map `emmett.processor.checkpoint` as a value and as an object that holds `before` at the same time.

### Spans

A span name is `{operation} {target}`. The operation is a fixed name, such as `emmett.projection.handle`. The optional target, after a single space, says what the operation works on, such as the projection name:

```text
emmett.command.handle AddProductItem
emmett.projection.handle cart_summary
emmett.processor.handle carts-projector
emmett.stream.append
```

The target must come from a small set of values, such as message types, projection names or processor ids. Never use a stream name, a message id or another value that grows with the data. Put those in attributes instead.

Spans of one operation share the name prefix, so a backend can group them, and the target stays readable in trace views. The same values are also set as attributes, such as `emmett.projection.name`, for filtering.

Why: the [OpenTelemetry tracing API](https://opentelemetry.io/docs/specs/otel/trace/api/#span) says a span name identifies a class of spans, not one span. Its example is `get_user`, not `get_user/314159`. Backends group spans by name to show latency and error rates, and some, such as Tempo's span metrics, create one metric series for each span name. A stream name or a message id in the span name gives one group per stream, which hides the pattern and can overload the backend. The semantic conventions use the `{operation} {target}` pattern for this reason: [messaging spans](https://opentelemetry.io/docs/specs/semconv/messaging/messaging-spans/#span-name) are named like `process orders`, and HTTP server spans like `GET /users/{id}`. The target always has a small set of values, such as a queue name or a route template. We start the operation with `emmett.` so that Emmett spans do not look like the standard messaging spans that a broker client creates.

### Metrics

Counters that only go up use a plural noun instead of a `.count` or `_total` suffix: `emmett.events.appended`, `emmett.projection.refusals`.

Why: the [OpenTelemetry metric conventions](https://opentelemetry.io/docs/specs/semconv/general/metrics/) say that a counter of separate things, such as events or refusals, has a plural name. They keep `.count` for an up-down counter of the things in a namespace, such as `system.process.count`, and they forbid `_total`, because the Prometheus exporter adds `_total` itself. A counter named `emmett.projection.refusals.count` would reach Prometheus as `emmett_projection_refusals_count_total`.

Units go into the unit field of the instrument, not into the name. `emmett.processor.lag` records events, so it has the unit `{event}`. Durations such as `emmett.stream.appending.duration` are recorded in seconds, with the unit `s`.

Why: OpenTelemetry sends the unit with each metric, so the backend can show it and convert it. A unit in the name, such as `duration_ms`, repeats it, and the exporter may add it again: `duration_ms_milliseconds`. Units in curly braces, such as `{event}`, are annotations from the [UCUM](https://ucum.org/) standard that OpenTelemetry uses for counts of things.

Why seconds: the [OpenTelemetry metric conventions](https://opentelemetry.io/docs/specs/semconv/general/metrics/#instrument-units) record durations in seconds, as `http.server.request.duration` and `db.client.operation.duration` do. .NET, Micrometer's Prometheus registry and the OpenTelemetry Node instrumentations do the same. When every duration uses one unit, a dashboard can show Emmett and HTTP latency on one panel without converting. Seconds need different histogram buckets than milliseconds: the default OpenTelemetry buckets, `0, 5, 10, 25 … 10000`, are sized for milliseconds, and almost every duration in seconds lands in the first one. `meter.duration` sets the unit and the buckets that OpenTelemetry suggests for HTTP durations, from 5 ms to 10 s.

Exporters may add suffixes. The Prometheus translation in the OpenTelemetry Collector turns `emmett.events.appended` into `emmett_events_appended_total` and `emmett.stream.appending.duration` with unit `s` into `emmett_stream_appending_duration_seconds`. Units in curly braces, such as `{event}`, add no suffix.

### Attributes

Attributes follow the same rules as metric names. Values that name an operation are lowercase snake_case too, and match the operation in the span name: `emmett.stream.operation` is `append` on the `emmett.stream.append` span, not `appendToStream`.

Why: attributes become labels in metric backends and filters in trace backends. One spelling for keys and values means one filter finds them all. The standard attributes do the same, for example `messaging.operation.type` is `process` or `receive`.

### Logs

A log is an OpenTelemetry event: a record with a name that says what happened. Every log has a name, and the name follows the same rules as other names: a prefix, lowercase and dots.

A log about an operation that has a span is named after the span's operation, followed by what happened: `emmett.processor.message.handle.exception`, `emmett.consumer.start.retry`, `emmett.processor.start.completed`. This holds even when another span writes the log. For example, a consumer that fails to close a processor writes `emmett.processor.close.exception`.

A log that no span covers uses its full name, object before what happened: `emmett.server.listening`, `emmett.migration.completed`.

The last part of the name is a noun or a fixed state, such as `exception`, `retry`, `completed`, `skipped` or `ended`. A name stays the same for every occurrence that has the same structure. Differences go into the attributes or the level. For example, `emmett.consumer.stop.completed` is written at `info` level after a clean stop, and at `error` level with the error after a failure.

Why: the [OpenTelemetry event conventions](https://opentelemetry.io/docs/specs/semconv/general/events/) ask for "a fully qualified, domain-specific name when the event is tied to a specific operation", for example `http.client.request.exception`, which sits next to the metric `http.client.request.duration`. A log named after its span shows which operation it belongs to, even when a backend shows logs without traces. A name must identify one structure, so `feature_flag.evaluation` keeps the result in an attribute instead of having one name per result.

Not everything is a log. The OpenTelemetry conventions use spans for operations that take time, and span attributes for data that "describes the operation as a whole". Emmett applies this as follows:

- The start or end of an operation that has a span is not logged, because the span already records both.
- The outcome of a whole operation is a span attribute. For example, `emmett.processor.lock.acquire.result` is `acquired`, `not_acquired` or `reused` on the `emmett.processor.lock.acquire` span.
- Lifecycle moments are logged at `info` level, so an application that only collects logs can see when a processor or consumer started or stopped: `emmett.processor.start.completed`, `emmett.processor.close.completed`, `emmett.consumer.start.completed` and `emmett.consumer.stop.completed`.
- Warnings and errors are logged, because they describe something that needs attention: `emmett.projection.handle.skipped`, `emmett.processor.handle.retry`, `emmett.command.handle.exception`.

### Seeing spans without OpenTelemetry

An application that does not use OpenTelemetry can still see each span and its attributes. `consoleTracer()` and `pinoTracer(pino)` write one line for each span when it ends, with its duration and all its attributes. This is the same approach as Micrometer's `ObservationTextPublisher` and Rust tracing's `FmtSpan::CLOSE`: writing spans as log lines is a tracer that you choose, not something the logger does on its own.

`consoleTracer({ mode: 'simple' })` writes one short line for each span: its name, its duration in seconds, `[failed]` if it failed, and its attributes as `key=value`. Text with spaces and other values are written as JSON:

```text
[span] test.lock.acquire (0.002s) test.processor.id=carts test.reason="held by other" test.event_types=["CartOpened"] test.count=2 test.lock.result=acquired
```

Logs in simple mode have the same shape: the level, the body, the attributes, and for an error its type and message, with the names that the OpenTelemetry log format uses:

```text
[error] Operation failed test.id=op-1 exception.type=TypeError exception.message="value is not valid"
```

Why: the readable output of other structured loggers keeps the attributes and the error. Go's `slog.TextHandler` writes `key=value` pairs after the message, Python structlog's `ConsoleRenderer` writes `key=value` pairs and the exception, and pino-pretty shows the logged object and the error unless told to hide them. Without the attributes, a line such as "Processor started" does not say which processor started.

An application that configures only a logger, and no tracer, gets the logs described above: lifecycle moments, warnings and errors. It does not get span attributes such as the lock result.

## How Almanac helps

Almanac expresses these rules in its API and checks them in tests.

`scope.scope(span, fn, options)` and `startScope(span, fn, options)` take a span definition, not a string. `spanDefinition(operation)` defines a span without a target, and `spanDefinition(operation, { requiresTarget: true })` defines one that needs a target:

```ts
const Spans = {
  streamAppend: spanDefinition('emmett.stream.append'),
  projectionHandle: spanDefinition('emmett.projection.handle', {
    requiresTarget: true,
  }),
};

await scope.scope(Spans.streamAppend, append);
await scope.scope(Spans.projectionHandle, handle, { target: 'cart_summary' });
```

A span that requires a target does not compile without the `target` option, and a span without a target does not accept one. The target may be `undefined` when the value is not known, for example a command handler that handles several command types; the span then has only the operation name. Almanac builds the `{operation} {target}` span name, so code never builds a span name from strings. The sampler sees only the operation, not the target.

Span, metric and log names have the type `TelemetryName`: a lowercase string with at least one dot. `'Processor started'` or `'requests'` does not compile as a name.

A meter accepts only metric definitions. `counterDefinition(name, { unit })`, `histogramDefinition(name, { unit })` and `gaugeDefinition(name, { unit })` require a unit, and the meter passes it to OpenTelemetry. A definition without a unit does not compile, and neither does a unit such as `'ms'`. A definition also states its instrument, so a counter definition cannot create a gauge:

```ts
const Metrics = {
  eventsAppended: counterDefinition('emmett.events.appended', {
    unit: '{event}',
  }),
  handlingDuration: durationDefinition('emmett.command.handling.duration'),
};

meter.counter(Metrics.eventsAppended).add(1);
```

`assertThatMetrics(meter).haveCounterNamed(name).hasUnit(unit)` checks the unit in tests.

For durations, use `durationDefinition(name)` and `meter.duration(definition)`. It records seconds with the unit `s`, and its timer measures the elapsed time:

```ts
const timer = meter.duration(Metrics.handlingDuration).startTimer();
let status: OperationStatus = 'failure';
try {
  await handle();
  status = 'success';
} finally {
  timer.stop({ 'emmett.command.status': status });
}
```

`stop` takes the attributes, because some of them, such as the status, are known only at the end. For a duration measured elsewhere, call `handlingDuration.record(seconds, attributes)`.

The timer reads the meter's clock. By default it is `performance.now()`, which a change of the system time does not affect, unlike `Date.now()`. Tests pass their own clock, so they can check an exact value without waiting and without faking global timers:

```ts
let now = 0;
const given = ObservabilitySpec.for({ naming, clock: { now: () => now } });
```

`otelMeter(name, { clock })` and `collectingMeter({ clock })` take the clock in the same way.

`durationDefinition` uses `DurationInSeconds`, which sets the unit `s` and suggests bucket boundaries to OpenTelemetry through `advice.explicitBucketBoundaries`. A view registered in the application's `MeterProvider` still overrides them. Pass `DurationInSeconds` to `histogramDefinition` only when you need a plain histogram.

A log takes its name first, then its data, in the same shape as the event it creates:

```ts
scope.log(
  LogEvent.warn('emmett.processor.message.handle.retry', {
    body: 'Processor retrying: message handling failed',
    attributes: { 'emmett.processor.retry.attempt': 1 },
    error,
  }),
);
```

A log without a name does not compile.

`telemetryNameViolations(kind, name, naming)` returns the rules that a span, counter, histogram, gauge or attribute name breaks. `naming` is a `TelemetryNaming`:

```ts
const naming: TelemetryNaming = {
  prefix: 'emmett',
  standardNamespaces: OpenTelemetryNamespaces,
  externalNames: ['request'],
};
```

`standardNamespaces` lists the OpenTelemetry namespaces that attributes may use without the prefix. `OpenTelemetryNamespaces` holds the ones Almanac itself sets: `messaging`, `error` and `exception`. `externalNames` lists names that application code defines and that the convention does not cover, such as the `request` span of a web framework.

`telemetryNamespaceViolations(names)` checks a set of attribute and metric names together. It reports a name that is also the namespace of another name, and properties of one object that sit outside its namespace.

`ObservabilitySpec.for({ naming })` runs both checks on every span, metric, attribute and log name that a test records, and fails the test with the list of broken names. `assertTelemetryNames(spans, meter, naming)` runs the same check on spans and metrics collected in other ways.

Tests assert telemetry by names and attributes. When several spans or recordings share a name, the attributes pick the one to check:

```ts
spans
  .hasSingleSpanNamed('emmett.processor.message.handle OrderPlaced', {
    attributes: { 'emmett.processor.retry.attempt': 1 },
  })
  .hasError(failure)
  .logged('warn', 'emmett.processor.message.handle.retry', { error: failure });

metrics
  .haveHistogramNamed('emmett.consumer.delivery.duration', {
    attributes: { 'emmett.consumer.delivery.processor_id': 'p2' },
  })
  .recordedValues([0.4]);
```

`spans.logged(level, name, match)` and `spans.loggedCount(n, level)` check logs across all spans, for example that a failure was logged once and not again by each parent span.

## How Emmett applies them

Emmett keeps every span, metric and attribute name in one place, [attributes.ts](../emmett/src/observability/attributes.ts): `EmmettAttributes`, `EmmettMetrics` and `EmmettSpans`. `EmmettSpans` holds span definitions, so each span states whether it requires a target. `EmmettMetrics` holds metric definitions, with their units. Code uses these constants and never writes a span, metric or attribute name as a literal string.

Log names are not constants. Code builds a log name from the span definition, for example `` `${EmmettSpans.processor.close.operation}.exception` ``, or writes the full name where no span covers the log. Each name then appears in full, either in the span definition or at the call site, so searching the code for a name seen in a backend finds it.

`EmmettTelemetryNaming` is the convention for Emmett: the `emmett` prefix and the OpenTelemetry namespaces. Unit tests in [attributes.unit.spec.ts](../emmett/src/observability/attributes.unit.spec.ts) check every constant against it, and check all attribute and metric constants together with `telemetryNamespaceViolations`. The keys of `EmmettAttributes` follow the names, so `EmmettAttributes.processor.checkpoint.before` is `emmett.processor.checkpoint.before`.

Observability tests across Emmett and its event stores use `ObservabilitySpec.for({ naming })` with `EmmettTelemetryNaming`. When a test opens its own spans or writes its own logs to stand in for application code, it lists their names in `externalNames`:

```ts
const naming = {
  ...EmmettTelemetryNaming,
  externalNames: ['request', 'app.update', 'test.lock_attempt'],
};

const given = ObservabilitySpec.for({ naming });
```

To add a span, metric or attribute:

1. Add the name to `EmmettSpans`, `EmmettMetrics` or `EmmettAttributes`, and to the expectations in `attributes.unit.spec.ts`.
2. For a span with a target, define it with `requiresTarget: true` and pass the target through the `target` option.
3. For a metric, define it with its unit in `EmmettMetrics`. For a duration, use `durationDefinition(name)` and the timer of `meter.duration(definition)`.
4. Assert the name, the attributes and, for a metric, the unit in a test that uses `ObservabilitySpec.for({ naming })`.
5. Update the Grafana dashboards in the samples and the docs if they show the name.

To add a log:

1. Decide whether it is a log at all: the outcome of a whole operation is a span attribute, and the start or end of an operation is already its span.
2. Name it after the span of the operation it is about, built from the span definition, or write the full name if no span covers it.
3. Assert it in a test with `logged(level, name, { attributes, error })`.

## References

- [OpenTelemetry event conventions](https://opentelemetry.io/docs/specs/semconv/general/events/): when to use an event, a span or a span attribute, and how to name events.
- [OpenTelemetry semantic conventions package](https://app.unpkg.com/@opentelemetry/semantic-conventions@1.40.0/files/build/esm/experimental_events.d.ts): the registered event names, such as `http.client.request.exception` and `session.start`.
- [Micrometer observation components](https://docs.micrometer.io/micrometer/reference/observation/components.html): `ObservationTextPublisher` writes observations as log lines when you register it.
- [Rust tracing-subscriber `Compact` format](https://hax.cryspen.com/frontend/docs/tracing_subscriber/fmt/format/struct.Compact.html): span lines with all their fields.
- [Go `slog.TextHandler`](https://pkg.go.dev/log/slog#TextHandler), [structlog `ConsoleRenderer`](https://www.structlog.org/en/stable/console-output.html) and [pino-pretty](https://github.com/pinojs/pino-pretty): readable log lines that keep the attributes and the error.
- [OpenTelemetry naming conventions](https://github.com/open-telemetry/semantic-conventions/blob/main/docs/general/naming.md): namespaces, snake_case, plural counters instead of `.count`, and no `_total`.
- [OpenTelemetry attribute naming, specification 1.20](https://github.com/open-telemetry/opentelemetry-specification/blob/v1.20.0/specification/common/attribute-naming.md): names must not coincide with namespaces.
- [OpenTelemetry metric conventions, specification 1.20](https://github.com/open-telemetry/opentelemetry-specification/blob/v1.20.0/specification/metrics/semantic_conventions/README.md): metric names and attributes share one hierarchy.
- [OpenTelemetry metric conventions](https://opentelemetry.io/docs/specs/semconv/general/metrics/): units, pluralisation, and when to use `.count`.
- [OpenTelemetry tracing API, span names](https://opentelemetry.io/docs/specs/otel/trace/api/#span): a span name identifies a class of spans, not one span.
- [OpenTelemetry messaging spans](https://opentelemetry.io/docs/specs/semconv/messaging/messaging-spans/#span-name): the `{operation} {target}` span name with a low-cardinality target.
- [OpenTelemetry Collector Prometheus exporter](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/main/exporter/prometheusexporter/README.md): how names, units and `_total` translate to Prometheus.
- [Axon Framework 5.3 distributed tracing](https://docs.axoniq.io/axon-framework-reference/5.3/monitoring/tracing/): `Component.operation target` span names, and the same spans for handlers inside and outside the publishing unit of work.
- [Wolverine instrumentation and metrics](https://wolverinefx.net/guide/logging): one `wolverine.` prefix for spans, events, tags and metrics.
- [WolverineTracing.cs](https://github.com/JasperFx/wolverine/blob/main/src/Wolverine/Runtime/WolverineTracing.cs): span names taken from the message type.
- [Wolverine MetricsConstants.cs](https://github.com/JasperFx/wolverine/blob/main/src/Wolverine/MetricsConstants.cs): plural counters such as `wolverine.messages.sent`, with units passed separately.
- [JasperFx SubscriptionMetrics.cs](https://github.com/JasperFx/jasperfx/blob/main/src/JasperFx.Events/Daemon/SubscriptionMetrics.cs): a counter-example that puts projection and shard names into span and metric names, so they cannot be aggregated across projections.
