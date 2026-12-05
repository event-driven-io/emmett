# @event-driven-io/emmett-postgresql

PostgreSQL adapter for the Emmett event sourcing library, providing persistent event storage with partitioned tables, inline projections, and async message consumers.

## Purpose

This package implements the Emmett `EventStore` interface for PostgreSQL databases. It provides:

- Persistent event stream storage with optimistic concurrency control
- Partitioned tables for multi-tenant and module isolation
- Inline projections that execute within the append transaction
- Async message consumers with batch processing and checkpointing
- Pongo integration for document-style projections using PostgreSQL JSONB

## Key Concepts

### Event Store

The PostgreSQL event store persists events in partitioned tables (`emt_streams`, `emt_messages`, `emt_subscriptions`). Events are stored with:

- **Stream ID**: Unique identifier for the event stream
- **Stream Position**: Sequential position within the stream (BigInt)
- **Global Position**: Sequential position across all streams for ordering
- **Message Data**: Event payload stored as JSONB
- **Message Metadata**: Additional metadata stored as JSONB

### Projections

Two types of projections are supported:

- **Inline Projections**: Execute within the same transaction as the event append, ensuring consistency
- **Async Projections**: Process events asynchronously via consumers with checkpointing

### Consumers and Processors

Message consumers poll the event store and delegate to processors:

- **Projector**: Updates read models based on events
- **Reactor**: Triggers side effects or workflows in response to events

### Multi-Tenancy

Partitioned tables support tenant and module isolation through PostgreSQL table partitioning.

## Installation

```bash
npm install @event-driven-io/emmett-postgresql
# or
pnpm add @event-driven-io/emmett-postgresql
# or
yarn add @event-driven-io/emmett-postgresql
```

### Peer Dependencies

```bash
npm install @event-driven-io/emmett @event-driven-io/pongo
```

## Quick Start

### Basic Event Store Setup

```typescript
import { getPostgreSQLEventStore } from '@event-driven-io/emmett-postgresql';

// Create the event store
const eventStore = getPostgreSQLEventStore(
  'postgresql://user:password@localhost:5432/mydb',
);

// Schema is auto-migrated by default
// To manually control migration:
await eventStore.schema.migrate();
```

### Appending Events

```typescript
import { type Event } from '@event-driven-io/emmett';

// Define your events
type ProductItemAdded = Event<
  'ProductItemAdded',
  { productId: string; quantity: number }
>;

type ShoppingCartConfirmed = Event<
  'ShoppingCartConfirmed',
  { confirmedAt: Date }
>;

type ShoppingCartEvent = ProductItemAdded | ShoppingCartConfirmed;

// Append events to a stream
const result = await eventStore.appendToStream<ShoppingCartEvent>(
  'ShoppingCart-123',
  [
    {
      type: 'ProductItemAdded',
      data: { productId: 'product-1', quantity: 2 },
    },
  ],
);

console.log(result.nextExpectedStreamVersion); // 1n
console.log(result.); // Global position for ordering
```

### Reading Events

```typescript
// Read all events from a stream
const { events, currentStreamVersion } =
  await eventStore.readStream<ShoppingCartEvent>('ShoppingCart-123');

for (const event of events) {
  console.log(event.type, event.data);
}
```

### Aggregating State

```typescript
import { type Decider } from '@event-driven-io/emmett';

interface ShoppingCart {
  items: Map<string, number>;
  status: 'Open' | 'Confirmed';
}

const evolve = (
  state: ShoppingCart,
  event: ShoppingCartEvent,
): ShoppingCart => {
  switch (event.type) {
    case 'ProductItemAdded':
      state.items.set(
        event.data.productId,
        (state.items.get(event.data.productId) ?? 0) + event.data.quantity,
      );
      return state;
    case 'ShoppingCartConfirmed':
      return { ...state, status: 'Confirmed' };
  }
};

const { state, currentStreamVersion } = await eventStore.aggregateStream(
  'ShoppingCart-123',
  {
    evolve,
    initialState: () => ({ items: new Map(), status: 'Open' }),
  },
);
```

### Optimistic Concurrency

```typescript
// Append with expected version check
await eventStore.appendToStream(
  'ShoppingCart-123',
  [{ type: 'ShoppingCartConfirmed', data: { confirmedAt: new Date() } }],
  { expectedStreamVersion: 1n },
);

// Throws ExpectedVersionConflictError if version doesn't match
```

## How-to Guides

### Setting Up Inline Projections

Inline projections update read models within the event append transaction.

```typescript
import {
  getPostgreSQLEventStore,
  pongoSingleStreamProjection,
} from '@event-driven-io/emmett-postgresql';

// Define projection document
interface ShoppingCartDetails {
  _id: string;
  items: Array<{ productId: string; quantity: number }>;
  status: string;
  totalItems: number;
}

// Create projection
const shoppingCartDetailsProjection = pongoSingleStreamProjection<
  ShoppingCartDetails,
  ShoppingCartEvent
>({
  collectionName: 'shoppingCartDetails',
  evolve: (document, event) => {
    switch (event.type) {
      case 'ProductItemAdded': {
        const items = document?.items ?? [];
        items.push({
          productId: event.data.productId,
          quantity: event.data.quantity,
        });
        return {
          _id: event.metadata.streamName,
          items,
          status: 'Open',
          totalItems: items.reduce((sum, i) => sum + i.quantity, 0),
        };
      }
      case 'ShoppingCartConfirmed':
        return document ? { ...document, status: 'Confirmed' } : null;
    }
  },
  canHandle: ['ProductItemAdded', 'ShoppingCartConfirmed'],
});

// Register with event store
const eventStore = getPostgreSQLEventStore(connectionString, {
  projections: [{ type: 'inline', projection: shoppingCartDetailsProjection }],
});
```

#### Handling Projection Locks

Inline projections update read models in the same transaction that appends events. During a rebuild, a background worker replays earlier events into the read model. Applying new events inline at the same time could mix those updates out of order and produce incorrect data.

To prevent this, Emmett coordinates access with PostgreSQL advisory locks and stores whether the projection is available for inline updates. While the worker processes it, the stored status is `async_processing`, so appends skip that projection by default. If the connection disappears without cleanup, this status continues to prevent inline updates after PostgreSQL releases the locks. Events are still stored for the worker to process while catching up; releasing a lock alone does not catch up the read model.

Keep `'skip'` when writes should continue during rebuilding and temporarily delayed read models are acceptable. Choose `'fail'` when an append must be rejected if a matching inline projection cannot run. See [rebuilding read models](../../docs/guides/projections.md#rebuild) for choosing a rebuild approach, coordinating updates and recovering an interrupted job.

From the [projection lock test](./src/eventStore/projections/postgreSQLProjection.lock.int.spec.ts):

```typescript
const eventStore = getPostgreSQLEventStore({
  driver: pgEventStoreDriver,
  connectionString,
  projections: {
    register: [
      ...projections.inline([shoppingCartSummary]),
      ...projections.async([salesReport]),
    ],
    onInlineProjectionRefused: 'fail',
  },
});
```

The setting applies to every inline projection in `register`. The existing registration array and `projections.inline()` helper remain supported. Async processors use their own lock settings.

With `'fail'`, Emmett rolls back the events and projection writes from that append and throws one of two errors. `InlineProjectionLockNotAcquiredError`, with status 503, means that another append or a catch-up holds the projection's lock. It is released soon, so command handlers and processors [retry](../../docs/guides/error-handling.md#retry) the append by default. `InlineProjectionNotActiveError`, with status 500, means that the projection's stored status isn't `active`, for example `async_processing` during a rebuild. That lasts until the rebuild finishes or someone activates the projection, so Emmett doesn't retry it. Omitting the setting, or choosing `'skip'`, preserves the default behaviour.

Skipped attempts emit a warning identifying the projection and affected messages, and increment a refusal counter. See the [observability guide](../../docs/guides/observability.md#skipped-updates) to locate skipped events and monitor continued skipping beyond the expected rebuild duration.

### Configuring PostgreSQL Schemas

```typescript
const eventStore = getPostgreSQLEventStore(connectionString, {
  schema: {
    autoMigration: 'CreateOrUpdate',
    databaseSchemaName: 'events',
    projectionsDatabaseSchemaName: 'read_models',
    migrationTable: {
      schemaName: 'infrastructure',
      tableName: 'emmett_migrations',
    },
  },
});
```

`databaseSchemaName` stores the event-store tables, indexes, sequences,
functions, processor checkpoints, and projection registrations in that
PostgreSQL schema. `projectionsDatabaseSchemaName` sets the default schema for
PostgreSQL projection data, including Pongo collections. If it is omitted, it
falls back to `databaseSchemaName`.

`migrationTable` is shared by the event store and PostgreSQL projections. Its
`schemaName` falls back to `databaseSchemaName`, and its `tableName` is
forwarded to Dumbo/Pongo when supplied.

### Custom Migrations

Emmett migrates the schemas declared by registered projections with the event store. Use `schema.migrations` and `schema.components` for additional database structures and data changes; projection schemas need no extra registration here.

Start with `schema.migrations` when you need an ordered list of SQL changes, such as creating an additional table or updating existing rows. Keeping them with the event store configuration lets one migration step prepare both Emmett and the data your application needs:

From the [schema test](src/eventStore/schema/eventStoreDatabaseSchema.unit.spec.ts):

```typescript
const migration = sqlMigration('country_codes:create', [
  SQL`CREATE TABLE country_codes (code TEXT PRIMARY KEY, name TEXT)`,
]);
const eventStore = getPostgreSQLEventStore({
  driver: pgEventStoreDriver,
  connectionString: 'postgresql://localhost/test',
  schema: { autoMigration: 'None', migrations: [migration] },
});
```

Append a migration with a new name for each change, and keep applied SQL unchanged. Existing databases then apply only new changes, while new databases follow the full migration list. Emmett rejects edits to an already applied migration.

Run migrations during deployment when you want to control when schema and data changes happen. With `autoMigration: 'None'`, call `eventStore.schema.migrate()` explicitly; use `EnsureMigrated` in the running application to detect missing changes. Keep the default `CreateOrUpdate` when you want the first store operation to apply pending migrations.

#### Schema Components

Add an existing Dumbo table or schema component to `schema.components` to migrate it with Emmett. The example uses `countryCodes` and adds a data migration to populate that table:

From the [schema test](src/eventStore/projections/postgreSQLProjection.schema.int.spec.ts):

```typescript
const eventStore = getPostgreSQLEventStore({
  driver: pgEventStoreDriver,
  connectionString,
  schema: {
    autoMigration: 'None',
    components: [countryCodes],
    migrations: [
      sqlMigration('country_codes:initial_data', [
        SQL`INSERT INTO country_codes (code, name) VALUES ('PL', 'Poland'), ('DE', 'Germany')`,
      ]),
    ],
  },
});
```

`schema.migrations` runs after the components, so use it to populate or transform data in the tables they define.

Set the database schema name on a component when its tables belong in a separate schema from Emmett's tables.

### Setting Up Async Consumers

```typescript
import { getPostgreSQLEventStore } from '@event-driven-io/emmett-postgresql';

const eventStore = getPostgreSQLEventStore(connectionString);

// Create a consumer
const consumer = eventStore.consumer();

// Add a projector
consumer.projector({
  processorId: 'shopping-cart-summary',
  projection: {
    name: 'ShoppingCartSummary',
    canHandle: ['ProductItemAdded', 'ShoppingCartConfirmed'],
    handle: async (events, { execute }) => {
      for (const event of events) {
        // Update your read model
        await execute.command(/* SQL to update read model */);
      }
    },
  },
});

// Add a reactor for side effects
consumer.reactor({
  processorId: 'order-notification',
  eachMessage: async (message, context) => {
    if (message.type === 'ShoppingCartConfirmed') {
      // Send notification, trigger workflow, etc.
      console.log('Cart confirmed:', message.metadata.streamName);
    }
  },
  canHandle: ['ShoppingCartConfirmed'],
});

// Start consuming
await consumer.start();

// Stop when done
await consumer.stop();
```

### Multi-Stream Projections with Pongo

```typescript
import { pongoMultiStreamProjection } from '@event-driven-io/emmett-postgresql';

// Project events from multiple streams into documents keyed by custom ID
const productSalesProjection = pongoMultiStreamProjection<
  { _id: string; productId: string; totalSold: number },
  ProductItemAdded
>({
  collectionName: 'productSales',
  canHandle: ['ProductItemAdded'],
  getDocumentId: (event) => event.data.productId, // Custom document ID
  evolve: (document, event) => ({
    _id: event.data.productId,
    productId: event.data.productId,
    totalSold: (document?.totalSold ?? 0) + event.data.quantity,
  }),
  initialState: () => ({ _id: '', productId: '', totalSold: 0 }),
});
```

### Using Sessions for Transactions

```typescript
// Execute multiple operations in a single transaction
await eventStore.withSession(async ({ eventStore: sessionStore }) => {
  await sessionStore.appendToStream('Cart-1', [event1]);
  await sessionStore.appendToStream('Cart-2', [event2]);
  // Both appends succeed or fail together
});
```

## API Reference

### `getPostgreSQLEventStore(connectionString, options?)`

Creates a PostgreSQL event store instance.

**Parameters:**

- `connectionString: string` - PostgreSQL connection string
- `options?: PostgresEventStoreOptions`
  - `projections?: PostgreSQLProjectionsOptions` - Inline and async registrations, as an array or an advanced object with `register` and `onInlineProjectionRefused`
  - `schema?: { autoMigration?: MigrationStyle; components?: ReadonlyArray<AnySchemaComponent>; migrations?: SQLMigration[]; databaseSchemaName?: string; projectionsDatabaseSchemaName?: string; migrationTable?: { schemaName?: string; tableName?: string } }` - Schema migration and PostgreSQL schema settings
  - `connectionOptions?: PostgresEventStoreConnectionOptions` - Connection pool settings

**Returns:** `PostgresEventStore`

### `PostgresEventStore`

#### Methods

| Method                                         | Description                         |
| ---------------------------------------------- | ----------------------------------- |
| `appendToStream(streamName, events, options?)` | Append events to a stream           |
| `readStream(streamName, options?)`             | Read events from a stream           |
| `aggregateStream(streamName, options)`         | Aggregate events into state         |
| `consumer(options?)`                           | Create an async message consumer    |
| `withSession(callback)`                        | Execute operations in a transaction |
| `schema.migrate()`                             | Run schema migrations               |
| `schema.sql()`                                 | Get schema SQL                      |
| `close()`                                      | Close connections                   |

### Projection Functions

| Function                               | Description                                             |
| -------------------------------------- | ------------------------------------------------------- |
| `pongoSingleStreamProjection(options)` | Project single stream to document (ID from stream name) |
| `pongoMultiStreamProjection(options)`  | Project multiple streams to documents (custom ID)       |
| `pongoProjection(options)`             | Low-level Pongo projection                              |
| `postgreSQLProjection(options)`        | Raw PostgreSQL projection                               |
| `postgreSQLRawSQLProjection(options)`  | Execute raw SQL in projection                           |

### Consumer Functions

| Function                                | Description                |
| --------------------------------------- | -------------------------- |
| `postgreSQLEventStoreConsumer(options)` | Create standalone consumer |
| `postgreSQLProjector(options)`          | Create projector processor |
| `postgreSQLReactor(options)`            | Create reactor processor   |

## Architecture

### Database Schema

The event store uses three partitioned tables:

```
emt_streams          - Stream metadata and positions
emt_messages         - Event/message storage
emt_subscriptions    - Consumer checkpoint tracking
```

Each table is partitioned by a `partition` column for multi-tenant isolation.

### Message Flow

```
                    +-----------------+
                    |   Application   |
                    +--------+--------+
                             |
              +--------------+--------------+
              |                             |
    +---------v---------+       +-----------v-----------+
    |   appendToStream  |       |      Consumer         |
    |   (with inline    |       |   (polling loop)      |
    |    projections)   |       +----------+------------+
    +---------+---------+                  |
              |                  +---------+---------+
              |                  |                   |
    +---------v---------+   +----v----+       +------v------+
    |   emt_messages    |   |Projector|       |   Reactor   |
    |   (PostgreSQL)    |   +---------+       +-------------+
    +-------------------+        |
                           +-----v-----+
                           | Read Model|
                           +-----------+
```

### Connection Management

The event store supports both pooled and non-pooled connections:

- **Pooled (default)**: Uses `pg.Pool` for connection pooling
- **Non-pooled**: Uses a single `pg.Client` for dedicated connections

## Dependencies

### Peer Dependencies

| Package                   | Version  | Purpose                         |
| ------------------------- | -------- | ------------------------------- |
| `@event-driven-io/emmett` | `0.38.3` | Core event sourcing library     |
| `@event-driven-io/pongo`  | `0.16.4` | MongoDB-like API for PostgreSQL |

### Internal Dependencies

| Package                  | Purpose                                   |
| ------------------------ | ----------------------------------------- |
| `@event-driven-io/dumbo` | PostgreSQL database utilities (via pongo) |

### External Dependencies

| Package | Purpose                       |
| ------- | ----------------------------- |
| `pg`    | PostgreSQL client for Node.js |
| `uuid`  | UUID generation (v4 and v7)   |

## Related Packages

- [`@event-driven-io/emmett`](https://www.npmjs.com/package/@event-driven-io/emmett) - Core library
- [`@event-driven-io/pongo`](https://www.npmjs.com/package/@event-driven-io/pongo) - Document projections
- [`@event-driven-io/emmett-testcontainers`](https://www.npmjs.com/package/@event-driven-io/emmett-testcontainers) - Testing utilities
