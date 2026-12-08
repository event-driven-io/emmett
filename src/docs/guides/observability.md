---
documentationType: how-to-guide
outline: deep
---

# Observability

::: warning
We created this page with the help of the GenAI tool.

We're currently double-checking it to ensure the information is 100% correct and free of hallucinations.
:::

Use inline projection traces to follow read-model updates during an append, and warnings and metrics to investigate skipped updates during rebuilding.

## Generate Custom Message IDs {#message-ids}

Set `observability.contextGenerator` on the event store to generate message IDs from the destination stream and message. Spread `defaultObservabilityContextGenerator` to keep the default generators for trace, span, correlation and causation IDs.

<<< @/snippets/observability/customMessageIds.ts

Appending to `order-123` with this generator gives each event an ID starting with `order-`, followed by a UUIDv7. Adapt the prefix to your stream naming convention.

Emmett passes `{ streamName, message }` to `generateMessageId`. The message contains its original type, data and any supplied metadata, kind and schema version, before downcasting. Workflow handlers also pass this context when generating an ID for an incoming message without one; `streamName` is the resolved workflow stream, including a custom `mapWorkflowId` mapping. Configure the workflow handler's generator separately from the event store's generator.

The context argument is optional so existing generators and direct calls without arguments remain valid. The default message ID format remains 32 hexadecimal characters. Trace IDs use their own generator and do not depend on the message ID format.

EventStoreDB uses the message ID as its native event ID and requires a UUID. Use an unprefixed UUID generator for that store. Like the other stores, it calls the generator before downcasting. A message ID supplied through metadata still takes precedence over the generated ID. Custom ID generation does not add duplicate detection on append.

## Trace Projections {#inline-projections}

With observability configured, each projection that handles events gets its own span, named after the operation and the projection, for example `emmett.projection.handle cart_summary`. An inline projection's span sits directly under the `emmett.stream.append` span of the append and covers lock acquisition, where applicable, and the handler itself. A projector's span sits under the processor's `emmett.processor.handle` span. The attribute `emmett.projection.handling_type` is `inline` or `async`, so one query finds both. Successful updates, skips and failures all have a span; projections without matching events do not. Projection spans include the name, version and matching event count, so you can identify which handler ran and how much of the batch it handled.

Projection handlers can record additional metrics through `context.observabilityScope.meter`. It uses the event store's configured meter, including when tracing is disabled. Custom `ObservabilityScope` implementations must provide a meter and honor meter selection for child scopes; use `noopMeter()` when metrics are disabled.

## Find Skipped PostgreSQL Updates {#skipped-updates}

During a PostgreSQL rebuild, a background worker replays events into the read model. Appends skip that projection's inline updates so they do not interfere with the replay; the worker processes those stored events while catching up. The stored projection status also prevents inline updates after a worker loses its connection without completing cleanup. See [rebuilding read models](/guides/projections#rebuild) for coordination and recovery, and [handling projection locks](/event-stores/postgresql#handling-projection-locks) to choose between continuing writes with `'skip'` and rejecting those appends with `'fail'`.

A skipped attempt emits a warning on the individual projection span. To locate its events, inspect `emmett.projection.event.ids`, `emmett.projection.stream.names` and `emmett.projection.stream.positions` on the warning or span. These arrays identify only that projection's matching messages, in matching order. Positions are decimal strings to preserve bigint precision. Rejected appends carry these identifiers on their error spans without a skip warning.

The counter `emmett.projection.handle.refusals` increases once per refused projection and append attempt, including rejected appends and retries. Two blocked projections add two; retrying while both remain blocked adds another two. Labels identify the projection name, version, partition, handling type, reason and action. Message IDs and stream names stay in traces and logs, outside metric labels.

## Alert on Prolonged Skipping {#prolonged-skipping}

The counter accumulates; it is not a per-second measurement and does not reset when a rebuild finishes. Use the monitoring backend to calculate an increase over a time window or a rate. In Prometheus, `increase(...[5m])` estimates refusals over five minutes, and `rate(...[5m])` gives the average per-second frequency. Both account for counter resets, such as a process restart. See the [Prometheus query functions](https://prometheus.io/docs/prometheus/latest/querying/functions/#increase).

An increase during a planned rebuild is expected. Alert when skipping continues beyond the time your rebuild should need, then check rebuild progress and lock ownership. This condition combines replicas by service job and projection identity, and must stay true for fifteen minutes before the alert fires:

<<< @/snippets/observability/inlineProjectionSkipping.rules.yml#skipping-alert

Adjust `for` to allow for your expected rebuild time. Load the [complete tested rule](https://github.com/event-driven-io/emmett/blob/main/src/docs/snippets/observability/inlineProjectionSkipping.rules.yml) through Prometheus's `rule_files` configuration and route its warning through Alertmanager, or use the expression and pending duration in Grafana Alerting. The example uses standard Prometheus translation: dots become underscores and the counter gains `_total`. The counter's unit, `{refusal}`, adds no suffix. Adjust names if your exporter uses a different translation. To monitor rejected appends separately, select `emmett_projection_lock_action="fail"` in a separate rule.

The counter records refused attempts while appends are attempted. It cannot measure rebuild progress or prove that catch-up has completed; check the rebuild's checkpoint and status as well. Almanac records and exports measurements; the monitoring backend evaluates alert windows and sends notifications.
