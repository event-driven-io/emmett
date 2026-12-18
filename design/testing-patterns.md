# Testing patterns

Emmett's tests follow the rules on this page, so every test gives the same result on every run and reads as the scenario it checks. Each rule says what to do, gives an example and says why. The sections go from rules for every test to rules for consumer tests.

## Every test

### Check one behaviour per test

Keep each test on one behaviour or one cohesive scenario. Split unrelated scenarios into separate tests. Do not copy an identical setup only to separate assertions that belong together.

Why: a failing test then points at one behaviour, and a reader sees the whole scenario in one place.

### Name the test after the scenario

Write `keeps appending through a store when another store on the same connection string is closed twice`, not `close works` or `should handle double close`.

Why: the name tells the reader what happens and what is expected, without opening the test.

### Test what a user can observe

Assert on what the code returns, stores or emits. Do not use mocks, spies or wrapper pools to inspect internal calls or raw SQL strings.

Why: a test that checks internal calls breaks when the code is restructured, and passes when the behaviour is wrong.

### Add the test to the existing suite

Put a new test into the spec file that already covers the feature, next to the tests it relates to. Start a new file only when the existing one is too long or the test does not fit there.

Why: the reader finds every scenario of a feature in one place, with the setup it already has.

## Assertions

### Put the expected value first

`assertEqual`, `assertNotEqual`, `assertDeepEqual`, `assertNotDeepEqual` and `assertMatches` take the expected value first and the actual value second:

```ts
assertEqual(1, result.events.length);
assertDeepEqual([], schemaChanges);
assertMatches({ status: 'confirmed' }, summary);
```

`assertDeepEqual` and `assertNotDeepEqual` infer the type from the actual value. When the expected value has a wider type, such as `ProcessorCheckpoint | null`, pass the type: `assertDeepEqual<unknown>(expected, actual)`.

Why: the failure message prints `Expected` and `Actual`, so a swapped call points at the wrong value.

## Setup

### Take a database from the container that the run shares

Each driver's test project starts one container for the whole run in its Vitest global setup, for example `emmett-postgresql/src/testing/sharedPostgreSQLGlobalSetup.ts`. The global setup passes the connection string to the specs with `project.provide`. A spec takes its own database from that container:

```ts
beforeAll(async () => {
  database = await sharedPostgreSQLDatabase();
});
afterAll(() => database?.close());
```

The helpers are `sharedPostgreSQLDatabase(mode)` in `emmett-postgresql/src/testing`, `sharedMongoDBDatabase()` in `emmett-mongodb/src/testing` and `getSharedEventStoreDB()` in `emmett-esdb/src/testing`. Pass a connection mode to the PostgreSQL helper, for example `'pgbouncer:transaction'`, to run the same tests through PgBouncer. SQLite needs no container: use Dumbo's `InMemorySQLiteDatabase` as the file name.

Start a container of your own only when a separate database cannot isolate the test. `isolatedPostgreSQLDatabase(mode)` gives a spec a whole PostgreSQL container, for example for a test that holds a transaction open or checks when a commit becomes visible, because those disturb every database on the same server. When a test needs a second server, add it to the global setup, as `otherMongoDBServerConnectionString` does, instead of starting it in the spec.

Why: creating a database takes milliseconds, while starting a container takes seconds. A container per spec file starts a dozen at once and slows the whole run.

### Run a behaviour that every driver shares from one suite

When the same behaviour must hold for every event store, write the tests once and call them from each driver's spec. `emmett-tests/src/eventStore/features.ts` has `testAppendToStream`, `testReadStream`, `testAggregateStream`, `testCommandHandling`, `testConsumerBehaviours` and others, each taking an `EventStoreFactory`. `emmett-tests/src/errorHandling/reactorErrors.features.ts` does the same for reactor errors, and `emmett-sqlite/src/testing` has the processor lock and checkpoint-reset suites for the SQLite drivers.

Add a test to the shared suite when the behaviour is the event store contract. Keep it in the driver's own spec when only that driver has it, for example a PostgreSQL schema migration.

Why: one copy of the scenario keeps the drivers consistent, and a new driver gets all the tests by adding one factory.

## Faults

### Make the store fail with a behaviour

To test a retry or a failure path, wrap the store with `WrapEventStore` and pass a behaviour from `EventStoreBehaviours`:

```ts
const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
const eventStore = WrapEventStore(getInMemoryEventStore(), {
  behaviours: [conflicts],
});

conflicts.times(2);
await handle(eventStore, 'stream-3', () => [event]);
```

The store behaviours are `conflictsOnTheNextAppends`, `failsOnTheNextCalls` and `failsTransiently`. The consumer behaviours are `deliversTwice`, `deliversLate`, `failsOnTheNextReads`, `failsOnTheNextCheckpoints` and `recordsDeliveries`. They apply to a consumer started from the wrapped store with `eventStore.consumer()`. Give the random ones `seededRandom(seed)`, so a failing seed fails the same way on every run. The [testing guide](../src/docs/guides/testing.md#store-behaviours) describes each behaviour.

Why: the fault happens at the exact call the test names, on a real store, without mocks.

### Write a behaviour inline, then add it to `EventStoreBehaviours` when it is reused

When no behaviour fits, write one in the test: return a store that replaces the methods you change, as the `custom-behaviour` region in `emmett/src/testing/wrapEventStore.unit.spec.ts` shows. When a second test needs the same fault, move it to `EventStoreBehaviours` in `emmett/src/testing/wrapEventStore.ts`, test it in `wrapEventStore.unit.spec.ts` and add it to the testing guide.

Why: a fault used once stays next to its test. A fault used again gets one tested copy that users can also take.

## Cleanup

### Declare the resource with `await using` in the test body

```ts
await using eventStore = getPostgreSQLEventStore({
  driver: pgEventStoreDriver,
  connectionString,
});
```

Event stores, consumers and processors have `[Symbol.asyncDispose]`, so `await using` closes them when the test body ends, also when it fails. Resources declared with `await using` close in the reverse order of declaration.

An event store closes the consumers it created before it closes itself. Declare the store with `await using` and create its consumers with `const`:

```ts
await using eventStore = getInMemoryEventStore();
const consumer = eventStore.consumer();
```

Why: the declaration is also the cleanup, so it cannot be forgotten, and it needs no `let`, no `try/finally` and no extra nesting.

### Register the cleanup with `onTestFinished` when `await using` does not fit

Use `onTestFinished` right after the resource is created when:

- the resource has no `[Symbol.asyncDispose]`, for example a Dumbo pool;
- the resource is created in `beforeEach`, or in a helper or callback that returns it or something that uses it, because `await using` closes at the end of the block it is declared in. A helper that finishes with the resource before it returns declares it with `await using`.

```ts
const pool = dumbo({ driver: pgDumboDriver, connectionString });
onTestFinished(() => pool.close());
```

`await using` closes when the test body ends, before any `onTestFinished` callback. Do not register an `onTestFinished` cleanup for a resource that uses one declared with `await using` in the same test, as it would close after the resource it uses. A pool created before the event store that takes it, or a spy restore, can stay in `onTestFinished`. In `beforeEach`, register the cleanup there, not in `afterEach`. Vitest runs `onTestFinished` callbacks in reverse order of registration, so resources close in the reverse order of creation.

Why: the cleanup sits next to the line it undoes and runs even when the test fails. `afterEach` runs before `onTestFinished`, so mixing the two can close a resource that a later cleanup still needs; a Miniflare instance disposed in `afterEach` broke the D1 cleanups that way.

### Close a pool that you pass in yourself

An event store or a consumer closes only the pool it created. When the test creates the pool and passes it in, the test closes it:

```ts
const pool = dumbo({ driver: pgDumboDriver, connectionString });
onTestFinished(() => pool.close());

await using eventStore = getPostgreSQLEventStore({
  driver: pgEventStoreDriver,
  connectionString,
  pool,
});
```

Why: the code that creates a resource owns it. A pool that another part of the application shares stays open when one store closes.

### Let cleanup errors fail the test

Write `afterAll(() => database?.close())`, not a `try/catch` that logs the error.

Why: a swallowed error hides a leaked connection or a broken teardown, and leaves output in a run that should be clean.

### Close inline only when the next step needs the resource stopped

Declare the resource with `await using` or register the cleanup at creation, and also call `close()` in the test when the next step depends on it, for example when a second consumer takes over a processor:

```ts
await using first = postgreSQLEventStoreConsumer({ connectionString });
// ...
await first.close();

const second = postgreSQLEventStoreConsumer({ connectionString });
```

Why: consumers, processors and event stores can be closed twice. The second call returns the first call's result and releases nothing again, so the cleanup at the end of the test is safe.

## Time

### Do not use timers or the wall clock in the code that takes a clock or a scheduler

Consumers, processors, task processing, workflows, the driver consumers and the PostgreSQL streaming transformations take a `Clock` and a `Scheduler`. Do not call `setTimeout`, `setInterval`, `Date.now()`, `performance.now()` or `new Date()` without arguments there. Specs and test helpers may not call `setTimeout`, `setInterval`, `performance.now()`, `vi.useFakeTimers()`, `Date.now()` or `new Date()` without arguments. ESLint enforces both rules in `src/eslint.config.mjs`. Only `utils/clock.ts` and `utils/scheduler.ts` touch the real timers, and only the clock specs compare them with the real time.

Why: one direct timer call makes the code untestable without real waiting. Fake global timers also stall database drivers and other real I/O.

### Take the time in test data from `Clock`

Write `Clock.nowDate()` for a date that only fills a field, such as `confirmedAt: Clock.nowDate()`. When the test asserts on the time or the code under test reads it, create a `Clock.fixed` and use `clock.nowDate()`. For a unique name, use `uuid()`, not `Date.now()`.

Why: every read of the time goes through `Clock`, so a test can switch to a fixed clock in one place when it starts to depend on the time.

### Move time explicitly with `Clock.fixed` and `Scheduler.fixed`

Use `Clock.fixed` whenever the test asserts on timestamps or depends on elapsed time (event timestamps, projection stamps, lock expiration, `maxRetryTime`).

Use `Scheduler.fixed` for timing and concurrency edge-case tests, both in-memory and against real databases: batch deadlines, polling backoff, retry backoff, lock renewal, lock takeover, and wait timeouts. Pass the fixed scheduler to the component whose timers you control, freeze the state with a hook or an `asyncAwaiter`, and advance time explicitly with `advanceBy(ms)` or `advanceToNext()`. This test, from `consumers.unit.spec.ts`, checks that a lone message waits for the batch deadline:

```ts
const scheduler = Scheduler.fixed();
const messageConsumer = testConsumer({
  source,
  processors: [processor],
  batchSize: 100,
  batchDeadlineInMs: 50,
  scheduler,
});

void messageConsumer.start();
await messageConsumer.whenStarted();

await scheduler.advanceBy(49);
assertDeepEqual([], state.handled);

await scheduler.advanceBy(1);
```

`Scheduler.fixed(clock)` moves the given `Clock.fixed` as it runs due tasks. Pass the same clock to the code under test when it also reads the time. A handler or a source that should take time moves the clock instead of sleeping: `clock.advanceBy(30)`. An OTel tracer takes the same clock, `otelTracer('test', { clock })`, so span start and end times are exact.

`scheduler.advanceUntil(work)` is only for pure in-memory unit tests where all work settles inside the process without external I/O. Do not use `advanceUntil` with real databases, network calls, or self-rescheduling background timers; it rejects once it reaches its step limit instead of hanging.

Why: virtual time never moves while real I/O or a user handler is running, so tests assert exact moments ("nothing at 49 ms, the batch at 50 ms", or lock renewal firing while a handler is paused) deterministically without runaway timers or deadlocks.

### Use `fastPolling` on `Scheduler.system` for non-timing database tests

Integration and end-to-end tests against PostgreSQL, SQLite, MongoDB, or EventStoreDB that test database behaviour rather than timers (handling, projections, workflows, schema migrations, checkpoint resets, concurrent writes) run their consumers on `Scheduler.system` with `pulling: fastPolling` from `@event-driven-io/emmett`, and wait exclusively on hooks (`whenStarted`, `whenProcessed`, `whenCaughtUp`, `stopAfter`):

```ts
await using consumer = postgreSQLEventStoreConsumer({
  connectionString,
  pulling: fastPolling,
});
```

Why: `fastPolling` removes the default 50 ms batch deadline and 50–250 ms poll backoff without mixing fake timers and real database I/O. Background timers such as lock renewal stay on real time, `WaitOptions.timeout` behaves truthfully, and handlers can run any async I/O.

## Waiting

### Look for a hook in the setup before you wait

The code under test already tells you when its work is done. Check what the setup has before you add anything:

- A consumer has `whenStarted()`, `whenProcessed(position)` and `whenCaughtUp()`, and takes `hooks.onInit` and `hooks.onClose`. This holds for every driver consumer and for `eventStore.consumer()`.
- A processor has `whenProcessed(position)`, and takes the hooks `onInit`, `onStart`, `onClose`, `onLockRenewed` and `onLockTakenOver`.
- An event store takes the hooks `onBeforeCommit` and `onAfterCommit`, and the PostgreSQL store also `onBeforeSchemaCreated` and `onAfterSchemaCreated`.

When the moment you need has only a callback hook, resolve an `asyncAwaiter` in it and wait on the awaiter:

```ts
const closed = asyncAwaiter<void>();
await using messageConsumer = testConsumer({
  source,
  processors: [processor],
  hooks: {
    onClose: () => {
      closed.resolve();
      return Promise.resolve();
    },
  },
});

void messageConsumer.start();
await messageConsumer.whenStarted();

process.emit('SIGTERM');
await closed.wait;
```

When no hook marks the moment, add one to the code under test instead of polling. A hook is part of the API, so it gets its own test.

Why: a sleep is either too short on a slow machine or wastes time on a fast one. A hook resolves at the moment the work is done.

### Wait on a consumer hook, not on time

Start the consumer, append, then wait for the hook that says the work is done:

```ts
void consumer.start();
onTestFinished(() => consumer.close());

await eventStore.appendToStream(streamName, events);
await consumer.whenCaughtUp();
```

Use `whenStarted()` to wait until the consumer has initialised its processors and begun reading, `whenProcessed(position)` to wait until every processor has handled a given position, and `whenCaughtUp()` to wait until every processor has handled the last message in the store.

Why: each hook resolves at a known point, so the assertions after it see the finished work.

### End the run with `stopAfter` when the consumer produces the awaited message

`whenCaughtUp()` waits for the last message in the store when it is called. A workflow or a reactor that appends its own output adds messages after that, so `whenCaughtUp()` can resolve before the output is handled. Then let `stopAfter` end the run at the awaited message, and await `start()`:

```ts
consumer.workflowProcessor({
  ...workflowProcessorOptions,
  stopAfter: (message) =>
    message.type === 'GroupCheckoutCompleted' &&
    message.data.groupCheckoutId === groupCheckoutId,
});
onTestFinished(() => consumer.close());

await eventStore.appendToStream(`guestStay-${guestId}`, [guestCheckedOut]);
await consumer.start();
```

Why: `start()` resolves when the run ends, and `stopAfter` ends it right after the awaited message.

### Keep the start promise only when the test checks how the run ends

Write `void consumer.start()` when the test waits on a hook. Keep the promise only when the test asserts on the end of the run, for example with `stopAfter` above, or that `start()` rejects:

```ts
await assertRejects(consumer.start(), failure);
```

Why: a start promise that is only awaited after `close()` adds a variable and a line, and checks nothing.
