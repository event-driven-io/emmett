---
documentationType: reference
outline: deep
---

# SQLite Event Store

::: warning
We created this page with the help of the GenAI tool.

We're currently double-checking it to ensure the information is 100% correct and free of hallucinations.
:::

SQLite adapter for Emmett providing lightweight, file-based or in-memory event storage perfect for development, testing, and embedded applications.

## Overview

The SQLite event store is ideal for:

- **Local development** - Zero configuration, instant startup
- **Testing** - Fast, isolated, reproducible
- **Embedded applications** - Desktop apps, edge computing
- **Prototyping** - Quick iteration before choosing production database

It provides:

- **File or in-memory storage** - Flexible persistence options
- **Full ACID transactions** - Same guarantees as production databases
- **Inline projections** - Consistent read model updates
- **Background consumers** - Async processing with checkpointing

## Installation

```bash
npm install @event-driven-io/emmett-sqlite
```

### Peer Dependencies

```bash
npm install @event-driven-io/emmett better-sqlite3
npm install -D @types/better-sqlite3
```

## Quick Start

### File-Based Storage

```typescript
import { getSQLiteEventStore } from '@event-driven-io/emmett-sqlite';

const eventStore = getSQLiteEventStore('./events.db');

// Schema auto-creates on first use
```

### In-Memory Storage

```typescript
const eventStore = getSQLiteEventStore(':memory:');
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
        return { ...state, items: [...state.items, event.data] };
      default:
        return state;
    }
  },
  initialState: () => ({ items: [] }),
});
```

## Inline Projections

```typescript
import { sqliteSingleStreamProjection } from '@event-driven-io/emmett-sqlite';

interface CartSummary {
  id: string;
  totalItems: number;
  totalAmount: number;
}

const cartSummaryProjection = sqliteSingleStreamProjection<
  CartSummary,
  ShoppingCartEvent
>({
  tableName: 'cart_summaries',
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

const eventStore = getSQLiteEventStore('./events.db', {
  projections: [cartSummaryProjection],
});
```

## Background Consumers

Process events asynchronously:

```typescript
const consumer = eventStore.consumer();

consumer.projector({
  processorId: 'analytics',
  projection: {
    name: 'Analytics',
    canHandle: ['ProductItemAdded', 'ShoppingCartConfirmed'],
    handle: async (events, context) => {
      for (const event of events) {
        await updateAnalytics(event);
      }
    },
  },
});

await consumer.start();

// Polling configuration
const consumer = eventStore.consumer({
  pollingIntervalMs: 100, // How often to check for new events
  batchSize: 100, // Max events per batch
});
```

## Shared In-Memory Database

For tests that need to share state:

```typescript
import Database from 'better-sqlite3';
import { getSQLiteEventStore } from '@event-driven-io/emmett-sqlite';

// Create shared database
const db = new Database(':memory:');

// Multiple stores using same database
const eventStore1 = getSQLiteEventStore({ database: db });
const eventStore2 = getSQLiteEventStore({ database: db });

// Both see the same events
```

## Before-Commit Hooks

Run logic before transaction commits:

<<< @/snippets/eventStores/sessions/sqliteSession.int.spec.ts#sqlite-before-commit-hook

`onBeforeCommit` runs in the append's transaction, before it commits. What it writes through the transaction it receives commits or rolls back together with the events. Do not call systems outside the database from it, for example to send an e-mail: if the transaction rolls back, the e-mail is already sent. Write a row through the transaction instead, or handle the committed events in a reactor.

## Manual Schema Management

For advanced control:

```typescript
const eventStore = getSQLiteEventStore('./events.db', {
  schema: {
    autoMigration: 'None', // Don't auto-create tables
  },
});

// Get schema SQL
const sql = eventStore.schema.sql();
console.log(sql);

// Check pending migrations without running any SQL
const { applied } = await eventStore.schema.migrate({ dryRun: 'diff' });

// Run migrations and roll them back (not supported on D1)
await eventStore.schema.migrate({ dryRun: 'transactional' });

// Manually migrate
await eventStore.schema.migrate();
```

Set `autoMigration: 'EnsureMigrated'` to keep the event store from changing the schema. On the first operation, it checks that all migrations are applied, and it throws `PendingMigrationsError` if any are pending.

## Database Schema

SQLite event store creates three tables:

| Table               | Purpose                      |
| ------------------- | ---------------------------- |
| `emt_streams`       | Stream metadata and versions |
| `emt_messages`      | Event storage (JSON)         |
| `emt_subscriptions` | Consumer checkpoints         |

## Configuration Options

```typescript
const eventStore = getSQLiteEventStore({
  driver: sqlite3EventStoreDriver,
  fileName: './events.db',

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

  // Before-commit hook
  hooks: {
    onBeforeCommit: async (events, context) => {
      /* ... */
    },
  },
});
```

### Appending to Many Streams in One Transaction

To append to many streams so that they commit together, let the session open a transaction. It commits when the callback resolves and rolls back when it throws:

<<< @/snippets/eventStores/sessions/sqliteSession.int.spec.ts#sqlite-transactional-session

To append inside a transaction you opened, pass it to the session instead. The appends commit or roll back with your transaction:

<<< @/snippets/eventStores/sessions/sqliteSession.int.spec.ts#sqlite-join-transaction

The pool has to allow nested transactions (`transactionOptions: { allowNestedTransactions: true }`), because each append opens its own transaction inside yours. The pools that Emmett creates already do. A session that joins a transaction doesn't create the event store schema, so it has to exist.

Either way, the session's store keeps the inline projections, the `onBeforeCommit` hook and the observability of `eventStore`. Keep the transaction short and don't call systems outside the database inside it: other writers wait for it.

A reactor started with `eventStore.consumer()` appends through `context.session.messageStore` the same way: the session joins the processor's transaction, so the reactor's events commit together with its checkpoint.

### Database Schemas

By default, SQLite objects are created without a schema prefix. Set `schema.databaseSchemaName` to put the event-store tables and processor checkpoints in a specific database schema.

`schema.projectionsDatabaseSchemaName` controls the default schema for SQLite projection data such as Pongo collections. If it is omitted, it falls back to `schema.databaseSchemaName`. A projection can still override its own collection schema.

`schema.migrationTable.schemaName` and `schema.migrationTable.tableName` control the shared Dumbo migration table used by the event store and SQLite projections. If `schemaName` is omitted, it falls back to `schema.databaseSchemaName`.

If you omit all of these names, objects are created without a prefix. Existing databases are not affected.

SQLite has no native schemas, so a schema name works differently than in PostgreSQL. A configured schema name becomes a prefix on the physical table name. With `databaseSchemaName: 'events'`, the streams table is physically named `events.emt_streams` and is quoted as `"events.emt_streams"` inside the one SQLite database file. Emmett runs no `CREATE SCHEMA` statement on SQLite.

The isolation comes from naming, not from a database object. You do not create anything before you use a schema name. A schema name cannot contain a `.`, because the `.` is what separates the prefix from the table name. A name that contains a `.` is rejected by Dumbo when it renders the SQL, not by Emmett when you configure the store, so the error appears on the first render and not at construction time. Changing or removing `databaseSchemaName` later leaves the old prefixed tables behind, and Emmett does not move existing data between prefixes.

### Custom Migrations

Use `schema.migrations` for application tables, indexes, or SQL data changes that should run with the event store migrations:

<<< @./../packages/emmett-sqlite/src/storage/sqlite3/eventStore/schema/eventStoreDatabaseSchema.unit.spec.ts#sqlite-custom-migrations

Custom migrations run in array order after Emmett's built-in migrations and the migrations of projections registered in the event store. They use the configured migration history table. Give each migration a unique name and keep applied SQL unchanged; add another migration for each later change. Emmett rejects a changed migration hash.

`CreateOrUpdate` applies pending custom migrations on the first operation. `EnsureMigrated` checks them and throws `PendingMigrationsError` if any are pending. `None` skips automatic migration and checks; an explicit `schema.migrate()` still applies them. Consumers created with `eventStore.consumer()` inherit the custom migrations.

Custom migrations appear in `eventStore.schema.migrations`, `eventStore.schema.component`, and `eventStore.schema.sql()`. Use `schema.migrate({ dryRun: 'diff' })` to list pending migrations without applying them.

Write SQL for the selected database. Emmett does not rewrite table references in custom SQL when you configure `databaseSchemaName`.

The same option works with D1 and SQLite Durable Objects. On D1, each migration's SQL and history record commit together in one batch. If a later migration fails, earlier migrations remain applied; retrying skips them. D1 supports `dryRun: 'diff'`, but cannot roll back a transactional dry run.

### Schema Components

Use `schema.components` to supply Dumbo tables, schemas, or nested component trees. This excerpt composes nested components and a final SQL migration:

<<< @./../packages/emmett-sqlite/src/storage/sqlite3/eventStore/schema/eventStoreDatabaseSchema.unit.spec.ts#sqlite-schema-components

Components run in array order after the registered projection migrations and before `schema.migrations`. They use the same migration history, checks, and dry runs. Consumers created with `eventStore.consumer()` inherit them.

Components retain their own database schema names; Emmett does not apply `schema.databaseSchemaName` to them. On SQLite, D1, and Durable Objects, a configured schema name becomes a prefix on the physical table name.

The option accepts `ReadonlyArray<AnySchemaComponent>`, including frozen arrays. A component can contain other components. Identical migrations shared by components are listed and applied once; conflicting SQL under the same migration name is rejected. Add new migrations when a schema changes instead of editing migrations that were already applied.

## Testing Best Practices

### Isolated Test Databases

```typescript
import { v4 as uuid } from 'uuid';

describe('Shopping Cart', () => {
  let eventStore: SQLiteEventStore;

  beforeEach(() => {
    // Each test gets fresh in-memory database
    eventStore = getSQLiteEventStore(':memory:');
  });

  it('adds products', async () => {
    await eventStore.appendToStream('cart-1', [
      {
        type: 'ProductItemAdded',
        data: { productId: 'p1', quantity: 1, price: 10 },
      },
    ]);

    const { events } = await eventStore.readStream('cart-1');
    expect(events).toHaveLength(1);
  });
});
```

### Testing Projections

```typescript
import { SQLiteProjectionSpec } from '@event-driven-io/emmett-sqlite';

describe('Cart Summary Projection', () => {
  let given: SQLiteProjectionSpec<ShoppingCartEvent>;

  beforeEach(() => {
    given = SQLiteProjectionSpec.for({
      projection: cartSummaryProjection,
      database: ':memory:',
    });
  });

  it('creates summary', () =>
    given([])
      .when([
        {
          type: 'ProductItemAdded',
          data: { productId: 'shoes', quantity: 2, price: 100 },
          metadata: { streamName: 'cart-123' },
        },
      ])
      .then(
        expectRow('cart_summaries', 'cart-123').toEqual({
          totalItems: 2,
          totalAmount: 200,
        }),
      ));
});
```

## Cloudflare

The `@event-driven-io/emmett-sqlite/cloudflare` entry point runs the same event store on Cloudflare's SQLite storage. The event store API stays the same; only the driver and its options change.

Install the Cloudflare Workers types next to the package:

```bash
npm install @event-driven-io/emmett @event-driven-io/emmett-sqlite
npm install -D @cloudflare/workers-types
```

### D1

[D1](https://developers.cloudflare.com/d1/) is a SQLite database that your Workers reach through a binding. Declare the binding in your Wrangler configuration:

```jsonc
// wrangler.jsonc
{
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "events",
      "database_id": "<your-database-id>",
    },
  ],
}
```

Pass the binding to the event store as `database`, together with `d1EventStoreDriver`:

```typescript
import type { D1Database } from '@cloudflare/workers-types';
import type { Event } from '@event-driven-io/emmett';
import { getSQLiteEventStore } from '@event-driven-io/emmett-sqlite';
import { d1EventStoreDriver } from '@event-driven-io/emmett-sqlite/cloudflare';

type ProductItemAdded = Event<
  'ProductItemAdded',
  { productId: string; quantity: number; price: number }
>;

type Env = { DB: D1Database };

export default {
  async fetch(_request: Request, env: Env): Promise<Response> {
    const eventStore = getSQLiteEventStore({
      driver: d1EventStoreDriver,
      database: env.DB,
    });

    const { nextExpectedStreamVersion } =
      await eventStore.appendToStream<ProductItemAdded>('shopping_cart-123', [
        {
          type: 'ProductItemAdded',
          data: { productId: 'shoes-1', quantity: 2, price: 99.99 },
        },
      ]);

    return Response.json({ version: nextExpectedStreamVersion.toString() });
  },
};
```

The event store creates its tables on the first append, as it does with the file-based driver.

#### D1 does not roll back

D1 does not accept `BEGIN`, `COMMIT` or `ROLLBACK`. The D1 driver runs each Emmett transaction as a [D1 session](https://developers.cloudflare.com/d1/best-practices/read-replication/#use-sessions-api) instead, so its statements run in order against the same database, but a failure does not undo the statements that already ran.

For example, when an inline projection throws while you append an event, `appendToStream` rejects, yet the event stays in the stream and the documents written by earlier projections stay too. On the file-based driver the same failure leaves neither behind.

#### D1 limits

Cloudflare's [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) apply to the whole event store:

| Limit                            | Value                                 |
| -------------------------------- | ------------------------------------- |
| Database size                    | 10 GB on Workers Paid, 500 MB on Free |
| String, `BLOB` or table row size | 2 MB                                  |
| SQL statement length             | 100 KB                                |
| Bound parameters per query       | 100                                   |
| Queries per Worker invocation    | 1000 on Workers Paid, 50 on Free      |

## Limitations

SQLite is excellent for development but has production limitations:

| Aspect          | Limitation                   |
| --------------- | ---------------------------- |
| **Concurrency** | Single writer at a time      |
| **Scaling**     | No horizontal scaling        |
| **Networking**  | File-based, no remote access |
| **Size**        | Practical limit ~1TB         |

These features are not implemented for SQLite:

- Processor and projection locks
- Projection management in `emt_projections`
- Projection rebuild

**For production, consider:**

- [PostgreSQL](/event-stores/postgresql) - Most applications
- [EventStoreDB](/event-stores/esdb) - Native Event Sourcing
- [MongoDB](/event-stores/mongodb) - Document-centric

## Full Package Documentation

For complete API reference and advanced usage, see the [package README](https://github.com/event-driven-io/emmett/tree/main/src/packages/emmett-sqlite).

## See Also

- [Choosing an Event Store](/guides/choosing-event-store)
- [Testing Patterns](/guides/testing)
- [Read Models Guide](/guides/projections)
