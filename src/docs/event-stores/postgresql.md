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

Inline projections update read models in the same transaction that appends events. During a rebuild, a background worker replays earlier events into the read model. Applying new events inline at the same time could mix those updates out of order and produce incorrect data.

To prevent this, Emmett coordinates access with PostgreSQL transactional advisory locks and stores whether the projection is available for inline updates. While the worker processes it, the stored status is `async_processing`, so appends skip that projection by default. If the connection disappears without cleanup, this status continues to prevent inline updates after PostgreSQL releases the locks. Events are still stored for the worker to process while catching up; releasing a lock alone does not catch up the read model.

Keep `'skip'` when writes should continue during rebuilding and temporarily delayed read models are acceptable. Choose `'fail'` when an append must be rejected if a matching inline projection cannot run. See [rebuilding read models](/guides/projections#rebuild) for choosing a rebuild approach, coordinating updates and recovering an interrupted job.

<<< @./../packages/emmett-postgresql/src/eventStore/projections/postgreSQLProjection.lock.int.spec.ts#postgresql-inline-projection-lock

The advanced object form keeps registrations in `register` and applies the setting to every inline projection. The existing registration array and `projections.inline()` helper remain supported. Async processors use their own lock settings.

With `'fail'`, Emmett rolls back the events and projection writes from that append and throws one of two errors. `InlineProjectionLockNotAcquiredError`, with status 503, means that another append or a catch-up holds the projection's lock. It is released soon, so command handlers and processors [retry](/guides/error-handling#retry) the append by default. `InlineProjectionNotActiveError`, with status 500, means that the projection's stored status isn't `active`, for example `async_processing` during a rebuild. That lasts until the rebuild finishes or someone activates the projection, so Emmett doesn't retry it. Omitting the setting, or choosing `'skip'`, preserves the default behaviour.

Skipped attempts emit a warning identifying the projection and affected messages, and increment a refusal counter. See [observability](/guides/observability#skipped-updates) to locate skipped events and set an alert that allows for the expected rebuild duration.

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

Closing the event store closes the consumers it created first, then its connection pool. Declare the store with `await using`, and its consumers close with it at the end of the block.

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
