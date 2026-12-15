# Testing patterns

Emmett's tests follow the rules on this page, so every test gives the same result on every run and reads as the scenario it checks. Each rule says what to do, gives an example and says why. [AGENTS.md](../AGENTS.md) lists the general testing conventions; this page shows how to apply them. The sections go from rules for every test to rules for consumer tests.

## Naming

### Name the test after the scenario

Write `keeps appending through a store when another store on the same connection string is closed twice`, not `close works` or `should handle double close`.

Why: the name tells the reader what happens and what is expected, without opening the test.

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

### Use the shared database for PostgreSQL tests

```ts
beforeAll(async () => {
  database = await sharedPostgreSQLDatabase();
});
```

Pass a connection mode, `sharedPostgreSQLDatabase(mode)`, to run the same tests through PgBouncer.

Why: one container serves every PostgreSQL spec, and each test uses its own streams, so tests do not need their own container.

## Cleanup

### Register the cleanup where the resource is created

```ts
const eventStore = getPostgreSQLEventStore({
  driver: pgEventStoreDriver,
  connectionString,
});
onTestFinished(() => eventStore.close());
```

In `beforeEach`, register the cleanup there too, right after the resource is created, instead of in `afterEach`. Vitest runs `onTestFinished` callbacks in reverse order of registration, so resources close in the reverse order of creation.

Why: the cleanup sits next to the line it undoes, runs even when the test fails, and needs no `let`, no `try/finally` and no extra nesting. `afterEach` runs before `onTestFinished`, so mixing the two can close a resource that a later cleanup still needs; a Miniflare instance disposed in `afterEach` broke the D1 cleanups that way.

### Let cleanup errors fail the test

Write `afterAll(() => database?.close())`, not a `try/catch` that logs the error.

Why: a swallowed error hides a leaked connection or a broken teardown, and leaves output in a run that should be clean.

### Close inline only when the next step needs the resource stopped

Register the cleanup at creation, and also call `close()` in the test when the next step depends on it, for example when a second consumer takes over a processor:

```ts
const first = postgreSQLEventStoreConsumer({ connectionString });
onTestFinished(() => first.close());
// ...
await first.close();

const second = postgreSQLEventStoreConsumer({ connectionString });
```

Why: consumers and event stores can be closed twice. The second call returns the first call's result and releases nothing again, so the registered cleanup is safe.

## Time

### Do not use timers or the wall clock in the code that takes a clock or a scheduler

Consumers, processors, task processing, workflows, the driver consumers and the PostgreSQL streaming transformations take a `Clock` and a `Scheduler`. Do not call `setTimeout`, `setInterval`, `Date.now()`, `performance.now()` or `new Date()` without arguments there. Specs and test helpers may not call `setTimeout`, `setInterval`, `performance.now()` or `vi.useFakeTimers()`. ESLint enforces both rules in `src/eslint.config.mjs`. Only `utils/clock.ts` and `utils/scheduler.ts` touch the real timers.

Why: one direct timer call makes the code untestable without real waiting. Fake global timers also stall database drivers and other real I/O.

### Move time with `Clock.fixed` and `Scheduler.fixed`

Pass a fixed scheduler to the code under test, start the work, then move time. This test, from `consumers.unit.spec.ts`, checks that a lone message waits for the batch deadline:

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

Why: the test asserts exact moments, such as "nothing at 49 ms, the batch at 50 ms", and runs in microseconds.

## Waiting on consumers

### Wait on a consumer hook, not on time

Start the consumer, append, then wait for the hook that says the work is done:

```ts
void consumer.start();
onTestFinished(() => consumer.close());

await eventStore.appendToStream(streamName, events);
await consumer.whenCaughtUp();
```

Use `whenStarted()` to wait until the consumer has initialised its processors and begun reading, `whenProcessed(position)` to wait until every processor has handled a given position, and `whenCaughtUp()` to wait until every processor has handled the last message in the store.

Why: a sleep is either too short on a slow machine or wastes time on a fast one. A hook resolves at the moment the work is done.

### Keep the start promise only when the test checks how the run ends

Write `void consumer.start()` when the test waits on a hook. Keep the promise only when the test asserts on the end of the run, for example that `start()` rejects:

```ts
await assertRejects(consumer.start(), failure);
```

Why: a start promise that is only awaited after `close()` adds a variable and a line, and checks nothing.

### Append first when the stop message is produced by the consumer itself

`whenCaughtUp()` reads the last checkpoint at the moment it is called. A workflow appends its output later, so `whenCaughtUp()` can resolve before that output is handled. When the test waits for a message the workflow produces, append the input first, then run the consumer until `stopAfter` ends it:

```ts
const consumer = postgreSQLEventStoreConsumer({ connectionString });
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
