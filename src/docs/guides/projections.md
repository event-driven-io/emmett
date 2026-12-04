---
documentationType: how-to-guide
outline: deep
---

# Read Models {#read-models}

In Event Sourcing, rebuilding state from events works well for a single entity (a shopping cart might have 10-50 events). But showing a list of all shopping carts? You'd need to read events from thousands of streams and rebuild each cart in memory on every page load.

Read models solve this. They are queryable representations of your data, stored in the database of your choice and shaped for specific questions your application needs to answer. A projection is the event handler that builds a read model. It takes events and transforms them into the stored result. Each projection is a different interpretation of the same facts: a shopping cart summary for the menu bar, a client analytics dashboard, a product sales report. Same events, different read models shaped for different questions.

This guide shows you how to build projections and query the read models they produce.

## Project Events into Read Models {#project-events}

### From a Single Stream {#single-stream}

One event stream maps to one document. The document ID equals the stream ID.

**Use when:** your read model represents a single entity, like a shopping cart summary, an order status, or a user profile.

<<< ./projections/singleStreamProjection.snippet.ts#single-stream-projection

### From Multiple Streams {#multiple-streams}

Events from multiple streams combine into documents with custom IDs.

**Use when:** your read model aggregates across entities, like a client's total spending across all their carts, product statistics from all orders, or system-wide dashboards.

<<< ./projections/multiStreamProjection.snippet.ts#multi-stream-projection{11,15}

### With Raw SQL {#raw-sql}

A raw SQL projection maintains a relational table instead of a JSONB document. Use `postgreSQLRawSQLProjection` for PostgreSQL, `sqliteRawSQLProjection` for SQLite.

**Use when:** your read model is relational, you need SQL joins or aggregates, or a report reads from an existing table.

You structure it with four parts:

- `name` identifies the projection.
- `canHandle` lists the event types it processes; the rest are ignored.
- `migrations`, `schema` or `init` describe the tables the projection needs. Pass `migrations` as a list of Dumbo `sqlMigration`s, `schema.definition` as a Dumbo schema component when the projection uses more than one table, or `init` as a function that returns the `CREATE TABLE` SQL. Emmett records each applied migration, so it runs only once.
- `evolve` returns the SQL to run for each event. That can be an `INSERT` for the first event and an `UPDATE` or `DELETE` for later ones, or a single upsert (`INSERT ... ON CONFLICT ... DO UPDATE`) keyed on the row id when you'd rather not branch on whether the row exists yet.

Build the statements with the `SQL` tagged template: wrap table and column names in `SQL.identifier(...)`, and interpolate values as `${value}` so they bind as parameters rather than concatenate into the string. Derive the row id from the event, the same way a Pongo projection derives its document id:

<<< ./projections/testingProjections.snippet.ts#raw-sql-projection

## Inline vs. Async Registration {#inline-vs-async}

### Inline Projections {#inline}

Use inline when a read model should be updated as part of the event append. For single-stream projections this is often the right default.

Rollback depends on the event store and driver. PostgreSQL and the file-based SQLite driver roll back the append and projection writes when a handler fails. [Cloudflare D1 does not roll back](/event-stores/sqlite#d1-does-not-roll-back). During a PostgreSQL rebuild, the background worker takes over read-model updates, and appends skip that projection by default so writes can continue. See [rebuilding read models](#rebuild) for how the worker catches up, and [handling projection locks](/event-stores/postgresql#handling-projection-locks) to reject those appends with `'fail'` instead.

Be careful with inline multi-stream projections under high write load. When multiple streams update the same document concurrently, they can overwrite each other's changes. If that's a concern, switch to async.

<<< ./projections/projectionSetup.snippet.ts#inline-projection-setup

### Async Projections {#async}

Use async when you need faster appends, when you're projecting to external systems, or when you have multi-stream projections that would suffer from concurrent write conflicts. Async projections process events in a background process, decoupled from the append. The tradeoff is eventual consistency: your read model may lag behind by a short window.

<<< ./projections/projectionSetup.snippet.ts#async-projection-setup

### Create Projection Tables {#migrations}

Pongo and raw SQL projections declare the tables they need. The event store creates them together with its own tables when you call `eventStore.schema.migrate()`. That includes all projections registered in the event store, inline and async.

`autoMigration` decides what happens without an explicit call. It never changes what `eventStore.schema.migrate()` does:

- `CreateOrUpdate` (default) creates or updates the tables on the first operation, or when a consumer starts. The event store and each consumer run this migration only once. If it fails, the next operation or start tries again.
- `EnsureMigrated` only checks that all migrations are applied, and throws `PendingMigrationsError` if any are pending.
- `None` runs no migration and no check.

When a consumer starts, it migrates the event store schema together with the tables of all its processors, in one transaction. A consumer that you create without the event store does the same.

A consumer created with `eventStore.consumer()` uses the event store's migration. If the event store already migrated, the consumer doesn't migrate again. If you create it with `eventStore.consumer({ includeAsyncProjections: true })`, it also runs all projections registered in the event store as async, so it migrates them too. Don't register these projections again with `consumer.projector()`, as the consumer rejects a second processor with the same id.

Each setting is inherited unless you set it explicitly:

- A processor uses its own `migrationOptions.autoMigration`, otherwise the consumer's.
- A consumer uses its own `schema.autoMigration`, otherwise the event store's.

A processor with its own `autoMigration` that differs from the consumer's migrates its tables on its own, in a separate transaction.

Reactors and workflow processors declare their tables the same way as raw SQL projections, with `migrations` or `schema.definition`:

<<< ./projections/projectionSetup.snippet.ts#processor-migrations-setup

A schema component that names its database schema keeps it. Otherwise, projection tables go to `projectionsDatabaseSchemaName`, and the tables of reactors and workflow processors go to `databaseSchemaName`, next to their checkpoints.

Use `None` or `EnsureMigrated` when your runtime database role cannot create tables. Then migrate the schema in a separate step with a role that can:

<<< ./projections/projectionSetup.snippet.ts#projection-migrations-setup

## Common Patterns {#patterns}

### Provide a Default State {#default-state}

If you'd rather not deal with `null` in your `evolve` function, provide an `initialState`. Emmett will use it when the document doesn't exist yet:

<<< ./projections/multiStreamProjection.snippet.ts#projection-with-default{5-7,14-16}

This works for both single-stream and multi-stream projections.

### Delete a Document {#delete-document}

Return `null` from `evolve` to delete the document. This is useful when a process completes and the read model should be cleared. For example, removing a pending cart summary after confirmation, so the next shopping session starts fresh:

<<< ./projections/projectionPatterns.snippet.ts#deletion-pattern{22-25}

### Filter Events {#filter-events}

Your projection doesn't need to handle every event type in the stream. List the event types you care about in `canHandle`. Everything else is silently ignored. A shopping cart summary only needs product additions and removals; it doesn't need to know about confirmation or cancellation:

<<< ./projections/projectionOptions.snippet.ts#can-handle{3-10}

### Use Event Metadata {#event-metadata}

When building a multi-stream projection, you need a way to correlate events from different streams into the right document. If your read model groups data by client, but the client ID isn't in every event's data payload, you can pull it from event metadata. Be careful not to turn metadata into a bag for random data. Context like client ID, tenant, or correlation ID is a reasonable fit, especially if it's already available in your request pipeline for authorisation or routing:

<<< ./projections/projectionOptions.snippet.ts#metadata-usage{3-5}

## Query Read Models {#query}

### With Pongo (PostgreSQL) {#pongo}

Projected read models are stored in Pongo collections, PostgreSQL tables with a JSONB column for your document data. Query them using the Pongo client with MongoDB-like syntax:

<<< ./projections/queryingReadModels.snippet.ts#querying-read-models

### In API Routes {#api-routes}

Wire Pongo queries into your Express route handlers to serve the read models:

<<< ./projections/queryingReadModels.snippet.ts#api-routes

## Test a Projection {#test}

Projection tests should run against a real database. Both querying behaviour and JSON serialisation can surprise you, so in-memory fakes won't give you enough confidence. Use `PostgreSQLProjectionSpec` with a test container for BDD-style given/when/then tests:

<<< ./projections/testingProjections.snippet.ts#testing-projection

Raw SQL projections test the same way. Keep the given/when/then and assert the queried rows with `expectSQL`:

<<< ./projections/testingProjections.snippet.ts#raw-sql-projection-test

Emmett processes each event once, but a projection is safer when handling the same event twice leaves the same result. Replay the events with `{ numberOfTimes }` to check that a repeat changes nothing. See [Assert it handles duplicates](/guides/testing#projection-idempotent) in the testing guide.

## Best Practices {#best-practices}

### Shape Read Models for Queries {#shape-for-queries}

Start from the query your UI or API needs to serve, then shape your read model to match. If you're showing a "best-selling products" list, your read model should have fields you can sort and filter directly: total quantity sold, revenue, last sold date.

We recommend starting with one read model, so one projection per query.

A shopping cart summary for the menu bar only needs item count and total amount. If you need cart details for a different view, create a separate projection. Multiple focused projections are easier to maintain and rebuild than one that tries to answer every question:

<<< ./projections/bestPractices.snippet.ts#one-per-query

The whole point of a projection is to pre-shape data for the questions you'll ask. The `CartSummary` vs `CartDetails` example above shows this: the summary pre-computes count and total for the menu bar, while the details projection keeps the full product list for the cart page.

### Version Your Projections {#version}

When your projection logic changes (new fields, different calculations, a bug fix), existing documents were built with the old logic. You can't just update the code. Set the `version` property and rebuild from events. Emmett appends it to the collection name automatically:

<<< ./projections/projectionOptions.snippet.ts#versioning{3-5}

## Rebuild Read Models {#rebuild}

Changing a projection's code affects how it handles future events. To update existing documents, or populate a new read model from events already stored, replay the event history through the projection.

### Choose Where to Rebuild

For production changes, prefer building a new version alongside the old one:

1. Give the new projection a separate collection or table. For Pongo, use the projection's `version` to get a separate collection.
2. Keep serving queries from the old read model while a background worker builds the new one from the event history.
3. Let the worker catch up with events appended during the rebuild, then switch queries to the new read model.
4. Retire the old projection once nothing queries it.

This avoids serving partly rebuilt data. If a window of incomplete query results is acceptable, rebuild in place instead: clear the existing read model and replay into the same storage. In either approach, the worker and inline handlers must coordinate before changing that storage.

### Run a PostgreSQL Rebuild

Use `rebuildPostgreSQLProjections` with the projection that should process the stored events. This example comes from the integration test that rebuilds shopping cart summaries with changed calculation logic:

<<< @./../packages/emmett-postgresql/src/eventStore/consumers/rebuildPostgreSQLProjections.int.spec.ts#rebuild-projection

Run the consumer with `await consumer.start()` and close it in a `finally` block with `await consumer.close()`. It stops when there are no messages left to process. By default, it calls the projection's `truncate` operation, when provided, before processing. Use `truncateOnStart: false` when preserving existing data, such as when resuming a partial rebuild.

When adding a new inline projection, coordinate its rollout with the rebuild. Registration alone does not backfill history, and a missing projection-status row allows inline processing. Do not rely on a missing row to hold back new events before the worker takes ownership.

### Coordinate Rebuilding with New Appends {#rebuild-coordination}

Consider a shopping cart summary while its earlier item additions and removals are being replayed. Letting inline handlers apply new changes to the same summary during that replay could produce a wrong total. PostgreSQL coordinates these operations for each projection name, version and partition:

- Inline handlers take a shared advisory lock for the append transaction. Several appends can hold shared locks at once, so this check does not serialize all inline updates.
- The background worker needs an exclusive advisory lock to take ownership. It cannot acquire it while an inline transaction holds a shared lock. Emmett also records processor ownership and sets the projection's stored status to `async_processing`.
- Before each inline update, Emmett checks both the lock and the stored status. For a registered projection, the handler runs only if the lock is acquired and the status is `active`. The default `'skip'` lets the append store its events while leaving that projection to the worker.

The worker reads from the event store, including events appended while it is rebuilding, and saves checkpoints as it processes them. After it catches up and releases processor ownership, the projection becomes `active` again and inline updates can resume. Catch-up requires the worker to run; skipped updates are not replayed by a later append.

Choose [the `'fail'` policy](/event-stores/postgresql#handling-projection-locks) if writes must be rejected during this interval. That trades write availability for requiring a matching inline projection to run before the append succeeds.

### Recover an Interrupted Rebuild

If the worker process or connection disappears without cleanup, PostgreSQL releases its advisory locks, but the stored `async_processing` status remains. Inline handlers keep skipping that projection, preventing new events from being applied to a partially rebuilt read model.

Restart the job with the same processor identity and keep its existing checkpoint and read-model data. Set `truncateOnStart: false` when the projection provides truncation, so resuming does not erase the data represented by that checkpoint. Do not mark the projection `active` merely to stop skip warnings: first ensure the missing history has been processed. A deliberate stop also releases processor ownership, so stopping a job is not evidence that it caught up.

Use [traces, logs and metrics](/guides/observability#skipped-updates) to identify skipped updates and investigate rebuilding that takes longer than expected.

## Troubleshooting {#troubleshooting}

### Projection Not Updating {#not-updating}

If your read model isn't reflecting new events, the most common cause is a missing event type in `canHandle`. The projection silently ignores any event type not listed there. For multi-stream projections, also verify that `getDocumentId` returns the correct ID. If it pulls from metadata, make sure the metadata is actually being set when events are appended.

### Stale Multi-Stream Data {#stale-data}

If your multi-stream projection shows outdated data under concurrent writes, you're likely hitting write conflicts. When two streams both update the same document inline, the second write can overwrite the first. Switch the projection to async registration, which processes events sequentially and avoids this.

### Inconsistent After Redeployment {#inconsistent-data}

If you changed your projection logic but existing documents still reflect the old calculations, you need to rebuild. Existing documents were created with the previous logic and won't update themselves. Version your collection name and replay from the event history. See [Version Your Projections](#version) above.

## Further Readings {#readings}

- [Getting Started - Read Models](/getting-started#read-models)
- [Testing Patterns](/guides/testing) - Testing projections in detail
- [PostgreSQL Event Store](/event-stores/postgresql) - Pongo projections
- [API Reference: Projections](/api-reference/projections)
- [Rebuilding Event-Driven Read Models](https://event-driven.io/en/rebuilding_event_driven_read_models/) - Background on rebuilding and coordination
- [Guide to Projections and Read Models in Event-Driven Architecture](https://event-driven.io/en/projections_and_read_models_in_event_driven_architecture/)
- [Writing and testing event-driven projections](https://event-driven.io/en/emmett_projections_testing/)
- [Using event metadata in projections](https://event-driven.io/en/projections_and_event_metadata/)
