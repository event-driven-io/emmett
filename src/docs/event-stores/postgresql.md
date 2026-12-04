---
documentationType: reference
outline: deep
---

# PostgreSQL Event Store

::: warning
We created this page with the help of the GenAI tool.

We're currently double-checking it to ensure the information is 100% correct and free of hallucinations.
:::

PostgreSQL adapter for Emmett providing persistent event storage with partitioned tables, inline projections, and async message consumers.

## Overview

The PostgreSQL event store is the recommended choice for most production applications. It provides:

- **Persistent storage** with ACID transactions
- **Inline projections** executing in the same transaction as event appends
- **Async consumers** with batch processing and checkpointing
- **Pongo integration** for document-style projections using PostgreSQL JSONB
- **Multi-tenancy** via table partitioning

## Installation

```bash
npm install @event-driven-io/emmett-postgresql
```

### Peer Dependencies

```bash
npm install @event-driven-io/emmett @event-driven-io/pongo
```

## Quick Start

### Basic Setup

```typescript
import { getPostgreSQLEventStore } from '@event-driven-io/emmett-postgresql';

const eventStore = getPostgreSQLEventStore(
  'postgresql://user:password@localhost:5432/mydb',
);

// Schema auto-migrates by default
```

### Appending Events

```typescript
import { type Event } from '@event-driven-io/emmett';

type ProductItemAdded = Event<
  'ProductItemAdded',
  { productId: string; quantity: number; price: number }
>;

const result = await eventStore.appendToStream<ProductItemAdded>(
  'ShoppingCart-123',
  [
    {
      type: 'ProductItemAdded',
      data: { productId: 'shoes-1', quantity: 2, price: 99.99 },
    },
  ],
);

console.log(result.nextExpectedStreamVersion); // 1n
```

### Reading Events

```typescript
const { events, currentStreamVersion } =
  await eventStore.readStream('ShoppingCart-123');

for (const event of events) {
  console.log(event.type, event.data);
}
```

### Aggregating State

```typescript
const { state } = await eventStore.aggregateStream('ShoppingCart-123', {
  evolve: (state, event) => {
    switch (event.type) {
      case 'ProductItemAdded':
        return {
          ...state,
          items: [...state.items, event.data],
        };
      default:
        return state;
    }
  },
  initialState: () => ({ items: [], status: 'Open' }),
});
```

## Inline Projections

Inline projections update read models within the event append transaction.

### Single-Stream Projection

```typescript
import { pongoSingleStreamProjection } from '@event-driven-io/emmett-postgresql';

interface CartSummary {
  _id: string;
  totalItems: number;
  totalAmount: number;
}

const cartSummaryProjection = pongoSingleStreamProjection<
  CartSummary,
  ShoppingCartEvent
>({
  collectionName: 'cart_summaries',
  canHandle: ['ProductItemAdded', 'ProductItemRemoved'],
  evolve: (document, event) => {
    const current = document ?? { totalItems: 0, totalAmount: 0 };

    switch (event.type) {
      case 'ProductItemAdded':
        return {
          ...current,
          totalItems: current.totalItems + event.data.quantity,
          totalAmount:
            current.totalAmount + event.data.price * event.data.quantity,
        };
      case 'ProductItemRemoved':
        return {
          ...current,
          totalItems: current.totalItems - event.data.quantity,
          totalAmount:
            current.totalAmount - event.data.price * event.data.quantity,
        };
    }
  },
});

const eventStore = getPostgreSQLEventStore(connectionString, {
  projections: projections.inline([cartSummaryProjection]),
});
```

### Multi-Stream Projection

```typescript
import { pongoMultiStreamProjection } from '@event-driven-io/emmett-postgresql';

const clientSummaryProjection = pongoMultiStreamProjection<
  ClientSummary,
  ShoppingCartEvent
>({
  collectionName: 'client_summaries',
  canHandle: ['ShoppingCartConfirmed'],
  getDocumentId: (event) => event.metadata.clientId,
  evolve: (document, event) => ({
    clientId: event.metadata.clientId,
    totalOrders: (document?.totalOrders ?? 0) + 1,
    totalSpent: (document?.totalSpent ?? 0) + event.data.totalAmount,
  }),
});
```

### Handling Projection Locks

During a rebuild, skipping inline updates is expected: it lets event appends continue without updating a read model while it is being rebuilt. The events remain in the event store, and the rebuilding worker processes them while catching up. Inline updates resume when the rebuild completes. Keep the default `'skip'` when this temporary eventual consistency is acceptable; choose `onInlineLockNotAcquired: 'fail'` when each append must update its read models before succeeding. See [Rebuilding Event-Driven Read Models](https://event-driven.io/en/rebuilding_event_driven_read_models/) for the coordination and recovery design.

<<< @./../packages/emmett-postgresql/src/eventStore/projections/postgreSQLProjection.lock.int.spec.ts#postgresql-inline-projection-lock

The advanced object form keeps registrations in `register` and applies the setting to every inline projection. The existing registration array and `projections.inline()` helper remain supported. Async processors use their own lock settings.

With `'fail'`, Emmett throws `InlineProjectionLockNotAcquiredError` and rolls back the events and projection writes from that append. Retry after the projection can process events again. Inactive projections, including those being rebuilt, follow the same setting; the error's `details.reason` distinguishes `projection_inactive` from `lock_not_acquired`. Omitting the setting, or choosing `'skip'`, preserves the default behaviour.

Each matching inline projection has its own `projection.handle.<name>` span under `eventStore.inlineProjection`, including successful updates. With observability configured, skipped attempts emit a warning on the individual projection span. The counter `emmett.projection.lock_not_acquired.count` increases once per refused projection and append attempt, including rejected appends and retries. Two blocked projections add two; retrying while both remain blocked adds another two. Its labels identify the projection, version, partition, reason and action; message IDs, stream names and event counts stay out of metric labels.

To locate the affected events, inspect `emmett.projection.message_ids`, `emmett.projection.stream_names`, and `emmett.projection.stream_positions` on the warning or inline projection span. These arrays identify only the messages handled by that projection, in matching order. Positions are decimal strings to preserve bigint precision; these fields are excluded from metric labels.

Projection handlers can record additional metrics through `context.observabilityScope.meter`. It uses the event store's configured meter, including when tracing is disabled. Custom `ObservabilityScope` implementations must provide a meter and honor meter selection for child scopes; use `noopMeter()` when metrics are disabled.

#### Monitoring Skipped Updates

The counter is not a per-second measurement and does not reset when a rebuild finishes. A cumulative view keeps its total until a reset, such as a process restart. Use the monitoring backend to calculate an increase over a time window or a rate. In Prometheus, `increase(...[5m])` estimates refusals over five minutes, and `rate(...[5m])` gives the average per-second frequency; both account for counter resets. See the [Prometheus query functions](https://prometheus.io/docs/prometheus/latest/querying/functions/#increase).

An increase during a planned rebuild is normal. Set the alert duration to exceed your expected rebuild time and investigate rebuild progress and lock ownership before intervening. This tested rule fires when the observed five-minute increase stays positive for fifteen minutes, grouped by service job and projection identity:

<<< @/snippets/observability/inlineProjectionSkipping.rules.yml

Load the file through Prometheus's `rule_files` configuration and route its warning through Alertmanager, or use the expression and pending duration in Grafana Alerting. The example assumes standard Prometheus translation: dots become underscores and the counter gains `_total`. Adjust the metric and label names if your exporter uses a different translation. Use `emmett_projection_lock_action="fail"` in a separate rule to monitor rejected appends.

This counter measures refused attempts while appends are attempted; it does not measure rebuild progress or prove that catch-up has completed. Check the rebuild's checkpoint and status as well. Counter queries need collected samples; the per-projection warnings identify individual skipped messages.

## Querying Read Models

Use Pongo to query projection data:

```typescript
import { pongoClient } from '@event-driven-io/pongo';

const pongo = pongoClient(connectionString);
const cartSummaries = pongo.db().collection<CartSummary>('cart_summaries');

// Find by ID
const cart = await cartSummaries.findOne({ _id: 'cart-123' });

// Query with filters
const largeCarts = await cartSummaries
  .find({ totalAmount: { $gte: 1000 } })
  .sort({ totalAmount: -1 })
  .limit(10)
  .toArray();
```

## Async Consumers

To update read models or trigger side effects in the background, build a consumer from the event store and register a projector or a reactor on it:

<<< @/snippets/eventStores/consumers/postgreSQLConsumer.int.spec.ts#postgresql-consumer

`whenCaughtUp()` resolves once every processor has handled what was appended so far, which is what you wait on in tests instead of sleeping.

Call `consumer()` again whenever you want another consumer running its own processors. Each one is independent, so stopping one does not affect the others.

Closing a consumer leaves the event store open. Keep using the store afterwards, and close it when you are done with it:

<<< @/snippets/eventStores/consumers/postgreSQLConsumer.int.spec.ts#postgresql-consumer-close

You can also run a consumer without an event store, straight from a connection string, with `postgreSQLEventStoreConsumer({ connectionString })`. That consumer opens its own connection, so closing it closes the connection too.

## Database Schema

The event store creates three partitioned tables:

| Table               | Purpose                       |
| ------------------- | ----------------------------- |
| `emt_streams`       | Stream metadata and positions |
| `emt_messages`      | Event/message storage (JSONB) |
| `emt_subscriptions` | Consumer checkpoint tracking  |

## Configuration Options

```typescript
const eventStore = getPostgreSQLEventStore(connectionString, {
  // Inline projections
  projections: projections.inline([projection1, projection2]),

  // Schema migration
  schema: {
    autoMigration: 'CreateOrUpdate', // or 'EnsureMigrated', or 'None'
    databaseSchemaName: 'events',
    projectionsDatabaseSchemaName: 'read_models',
    migrationTable: {
      schemaName: 'infrastructure',
      tableName: 'emmett_migrations',
    },
  },

  // Connection pool
  connectionOptions: {
    max: 20,
    idleTimeoutMillis: 30000,
  },
});
```

### Before-Commit Hook

`onBeforeCommit` runs in the append's transaction, before it commits. What it writes through the transaction it receives commits or rolls back together with the events. Do not call systems outside the database from it, for example to send an e-mail: if the transaction rolls back, the e-mail is already sent. Write a row through the transaction instead, or handle the committed events in a reactor.

### Appending to Many Streams in One Transaction

To append to many streams so that they commit together, let the session open a transaction. It commits when the callback resolves and rolls back when it throws:

<<< @/snippets/eventStores/sessions/postgreSQLSession.int.spec.ts#postgresql-transactional-session

To append inside a transaction you opened, pass it to the session instead. The appends commit or roll back with your transaction:

<<< @/snippets/eventStores/sessions/postgreSQLSession.int.spec.ts#postgresql-join-transaction

The pool has to allow nested transactions (`transactionOptions: { allowNestedTransactions: true }`), because each append opens its own transaction inside yours. The pools that Emmett creates already do. A session that joins a transaction doesn't create the event store schema, so it has to exist.

Either way, the session's store keeps the inline projections, the `onBeforeCommit` hook and the observability of `eventStore`. Keep the transaction short and don't call systems outside the database inside it: other writers wait for it, and consumers do not read events appended after it started until it ends.

A reactor started with `eventStore.consumer()` appends through `context.session.messageStore` the same way: the session joins the processor's transaction, so the reactor's events commit together with its checkpoint.

### Database Schemas

By default, PostgreSQL objects are created in the database's default schema.
Set `schema.databaseSchemaName` to put the event-store tables, indexes,
sequences, functions, processor checkpoints, and projection registrations in a
specific PostgreSQL schema.

`schema.projectionsDatabaseSchemaName` controls the default schema for
PostgreSQL projection data such as Pongo collections. If it is omitted, it falls
back to `schema.databaseSchemaName`. A projection can still override its own
collection schema.

`schema.migrationTable.schemaName` and `schema.migrationTable.tableName` control
the shared Dumbo migration table used by the event store and PostgreSQL
projections. If `schemaName` is omitted, it falls back to
`schema.databaseSchemaName`.

### Custom Migrations

Emmett migrates the schemas declared by registered projections with the event store. Use `schema.migrations` and `schema.components` for additional database structures and data changes; projection schemas need no extra registration here.

Start with `schema.migrations` when you need an ordered list of SQL changes, such as creating an additional table or updating existing rows. Keeping them with the event store configuration lets one migration step prepare both Emmett and the data your application needs:

<<< @./../packages/emmett-postgresql/src/eventStore/schema/eventStoreDatabaseSchema.unit.spec.ts#postgresql-custom-migrations

Append a migration with a new name for each change, and keep applied SQL unchanged. Existing databases then apply only new changes, while new databases follow the full migration list. Emmett rejects edits to an already applied migration.

Run migrations during deployment when you want to control when schema and data changes happen. With `autoMigration: 'None'`, call `eventStore.schema.migrate()` explicitly; use `EnsureMigrated` in the running application to detect missing changes. Keep the default `CreateOrUpdate` when you want the first store operation to apply pending migrations.

For custom SQL targeting a named database schema, specify that schema in the table references.

### Schema Components

Add an existing Dumbo table or schema component to `schema.components` to migrate it with Emmett. The example uses [countryCodes](https://github.com/event-driven-io/emmett/blob/main/src/packages/emmett-postgresql/src/eventStore/projections/postgreSQLProjection.schema.int.spec.ts) and adds a data migration to populate that table:

<<< @./../packages/emmett-postgresql/src/eventStore/projections/postgreSQLProjection.schema.int.spec.ts#postgresql-schema-components

`schema.migrations` runs after the components, so use it to populate or transform data in the tables they define.

Set the database schema name on a component when its tables belong in a separate schema from Emmett's tables.

Choose migration names that are unique across all registered components and SQL migrations, since they share one migration history.

## Full Package Documentation

For complete API reference and advanced usage, see the [package README](https://github.com/event-driven-io/emmett/tree/main/src/packages/emmett-postgresql).

## See Also

- [Choosing an Event Store](/guides/choosing-event-store)
- [Read Models Guide](/guides/projections)
- [Testing Patterns](/guides/testing)
- [Getting Started](/getting-started) - Full tutorial with PostgreSQL
