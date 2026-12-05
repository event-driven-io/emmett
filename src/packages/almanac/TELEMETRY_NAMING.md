# Telemetry naming

Almanac and Emmett name spans, metrics and attributes the same way, so that a dashboard or a trace query written for one part of the system works for the rest. This page states the rules, shows how Almanac checks them, and explains how Emmett applies them.

The rules follow the [OpenTelemetry semantic conventions](https://opentelemetry.io/docs/specs/semconv/general/naming/). Backends such as Grafana, Tempo, Jaeger and Prometheus, and the OpenTelemetry Collector, expect names in that shape. When our names match, users can put Emmett telemetry next to their HTTP, database and messaging telemetry without renaming or translating it.

## Rules

Every name that a library or an application defines starts with its own prefix, for example `emmett.`. Standard OpenTelemetry names, such as `messaging.operation.type` or `error.type`, keep their own spelling.

Why: OpenTelemetry owns the names without a prefix, such as `messaging.*`, `db.*` or `http.*`, and adds new ones in each release. A custom name without a prefix can clash with a future standard name, and then one attribute has two meanings. The conventions recommend a project or company namespace for custom names. The prefix also lets users find all Emmett telemetry with one query, such as `emmett.*`. We use the standard names where they fit, because backends and dashboards already understand them.

Names are lowercase. Dots separate namespaces, and underscores separate words inside one namespace: `emmett.projection.handling_type`, not `emmett.projection.handlingType` or `emmett.projection_handling_type`.

Why: this is the OpenTelemetry rule for all names. Some backends do not treat names as case-sensitive, and Prometheus turns dots into underscores. With mixed casing, `handlingType` and `handling_type` can end up as two series or two attributes for the same thing. The dot also has a meaning: it starts a namespace. `emmett.projection_handling_type` puts the attribute outside the `emmett.projection` namespace, so a query for `emmett.projection.*` misses it.

A name puts the object before the property or operation: `emmett.processor.lock.acquire`, not `emmett.processor.acquire_lock`. Related names then share a prefix, so `emmett.processor.lock.*` finds every lock span and attribute.

Why: OpenTelemetry names go from the general to the specific, such as `http.request.method` or `messaging.destination.name`. A new name then fits into an existing namespace, and does not start a new one. For example, a future `emmett.processor.lock.wait.duration` sits next to the lock spans without renaming them.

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

`meter.counter(name, { unit })`, `meter.histogram(name, { unit })` and `meter.gauge(name, { unit })` require a unit and pass it to OpenTelemetry. A call without a unit does not compile. `assertThatMetrics(meter).haveGaugeNamed(name).hasUnit(unit)` checks it in tests.

For durations, use `meter.duration(name)`. It records seconds with the unit `s`, and its timer measures the elapsed time:

```ts
const handlingDuration = meter.duration('emmett.command.handling.duration');

const timer = handlingDuration.startTimer();
let status = 'failure';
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

`meter.duration` uses `DurationInSeconds`, which sets the unit `s` and suggests bucket boundaries to OpenTelemetry through `advice.explicitBucketBoundaries`. A view registered in the application's `MeterProvider` still overrides them. Pass `DurationInSeconds` to `meter.histogram` only when you need a plain histogram.

`telemetryNameViolations(kind, name, naming)` returns the rules that a span, counter, histogram, gauge or attribute name breaks. `naming` is a `TelemetryNaming`:

```ts
const naming: TelemetryNaming = {
  prefix: 'emmett',
  standardNamespaces: OpenTelemetryNamespaces,
  externalNames: ['request'],
};
```

`standardNamespaces` lists the OpenTelemetry namespaces that attributes may use without the prefix. `OpenTelemetryNamespaces` holds the ones Almanac itself sets: `messaging`, `error` and `exception`. `externalNames` lists names that application code defines and that the convention does not cover, such as the `request` span of a web framework.

`ObservabilitySpec.for({ naming })` runs the check on every span, metric and attribute that a test records, and fails the test with the list of broken names. `assertTelemetryNames(spans, meter, naming)` runs the same check on spans and metrics collected in other ways.

## How Emmett applies them

Emmett keeps every name in one place, [attributes.ts](../emmett/src/observability/attributes.ts): `EmmettAttributes`, `EmmettMetrics` and `EmmettSpans`. `EmmettSpans` holds span definitions, so each span states whether it requires a target. Code uses these constants and never writes a span, metric or attribute name as a literal string.

`EmmettTelemetryNaming` is the convention for Emmett: the `emmett` prefix and the OpenTelemetry namespaces. A unit test in [attributes.unit.spec.ts](../emmett/src/observability/attributes.unit.spec.ts) checks every constant against it.

Observability tests across Emmett and its event stores use `ObservabilitySpec.for({ naming })` with `EmmettTelemetryNaming`. When a test opens its own spans to stand in for application code, it defines them with `spanDefinition` and lists them in `externalNames`:

```ts
const naming = {
  ...EmmettTelemetryNaming,
  externalNames: ['request', 'app.update'],
};

const given = ObservabilitySpec.for({ naming });
```

To add a span, metric or attribute:

1. Add the name to `EmmettSpans`, `EmmettMetrics` or `EmmettAttributes`, and to the expectations in `attributes.unit.spec.ts`.
2. For a span with a target, define it with `requiresTarget: true` and pass the target through the `target` option.
3. For a metric, pass its unit when creating the instrument. For a duration, use `meter.duration(name)` and its timer.
4. Assert the name, the attributes and, for a metric, the unit in a test that uses `ObservabilitySpec.for({ naming })`.
5. Update the Grafana dashboards in the samples and the docs if they show the name.

## References

- [OpenTelemetry naming conventions](https://github.com/open-telemetry/semantic-conventions/blob/main/docs/general/naming.md): namespaces, snake_case, plural counters instead of `.count`, and no `_total`.
- [OpenTelemetry metric conventions](https://opentelemetry.io/docs/specs/semconv/general/metrics/): units, pluralisation, and when to use `.count`.
- [OpenTelemetry tracing API, span names](https://opentelemetry.io/docs/specs/otel/trace/api/#span): a span name identifies a class of spans, not one span.
- [OpenTelemetry messaging spans](https://opentelemetry.io/docs/specs/semconv/messaging/messaging-spans/#span-name): the `{operation} {target}` span name with a low-cardinality target.
- [OpenTelemetry Collector Prometheus exporter](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/main/exporter/prometheusexporter/README.md): how names, units and `_total` translate to Prometheus.
- [Axon Framework 5.3 distributed tracing](https://docs.axoniq.io/axon-framework-reference/5.3/monitoring/tracing/): `Component.operation target` span names, and the same spans for handlers inside and outside the publishing unit of work.
- [Wolverine instrumentation and metrics](https://wolverinefx.net/guide/logging): one `wolverine.` prefix for spans, events, tags and metrics.
- [WolverineTracing.cs](https://github.com/JasperFx/wolverine/blob/main/src/Wolverine/Runtime/WolverineTracing.cs): span names taken from the message type.
- [Wolverine MetricsConstants.cs](https://github.com/JasperFx/wolverine/blob/main/src/Wolverine/MetricsConstants.cs): plural counters such as `wolverine.messages.sent`, with units passed separately.
- [JasperFx SubscriptionMetrics.cs](https://github.com/JasperFx/jasperfx/blob/main/src/JasperFx.Events/Daemon/SubscriptionMetrics.cs): a counter-example that puts projection and shard names into span and metric names, so they cannot be aggregated across projections.
