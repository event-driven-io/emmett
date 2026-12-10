---
documentationType: how-to-guide
outline: deep
---

# Error Handling {#error-handling}

When something goes wrong, your business logic makes one choice: record the outcome as an event, or raise an error. What happens to that choice depends on where the code runs. A command handler behind an HTTP endpoint, the usual setup, can let a raised error unwind into a response; a projection or reactor working through events in the background has no caller to unwind to, so the same throw stops it. This guide starts with the choice in the business logic and follows it into both settings, the synchronous request and the asynchronous processing, ending with how a raised error becomes an HTTP response.

## Return a Failure Event {#failures-as-events}

Start in the business logic, where a decision faces a negative outcome. A checkout that could not complete, a payment the bank declined, a booking that clashed with another: each is a fact about what happened, and the recommended default is to record it as its own event type, next to the success one. The decision then returns whichever event fits:

<<< @./../packages/emmett-tests/src/errorHandling/failureEvents.unit.spec.ts#return-failure-event{9-11}

Returning different event types keeps the failure inside the normal flow of events. A projection can count failed checkouts, a workflow can compensate, and nothing downstream has to catch an exception to notice that something went wrong.

### Give Each Failure Its Own Event {#distinct-failures}

When a decision can fail in more than one way, give each mode its own event rather than folding them into a single generic rejection with a reason field. A coupon does not only fail because it lapsed; it can also have been used already, or the cart can sit below the coupon's minimum. Each is a different fact, so each gets its own event:

<<< @./../packages/emmett-tests/src/errorHandling/failureEvents.unit.spec.ts#distinct-failure-events{5-8}

Every _failure_ event carries the data its own handler needs, which a shared `CouponRejected` could not: `CouponAlreadyUsed` carries when the coupon was first applied, `CartBelowCouponMinimum` carries both the cart total and the minimum it missed. A consumer can tell them apart and react to each on its own terms, emailing a fresh coupon after an expiry and suggesting more items after a near miss.

### Return a Failure Without Recording It {#selective-failure-events}

Whether a failure event belongs in the stream depends on who needs it after the current request finishes. Record it when it changes how the aggregate is rebuilt, when another component must react to it, or when it forms part of the history you need to retain. The earlier checkout examples use that model: the failure remains available to projections and workflows long after the caller receives its response.

Some failed attempts do not change the aggregate and do not need to trigger any later processing. The endpoint still needs enough information to tell the client why the command was not applied. When the requested product quantity is unavailable, the decision can return `ProductItemOutOfStock` with the requested and available quantities while leaving the cart unchanged. If no downstream consumer needs that attempt, the event does not need to be appended to the cart stream.

Configure `rejectOn` when that outcome should leave the stream unchanged while remaining available to the caller:

<<< @./../packages/emmett/src/commandHandling/handleCommand.middleware.unit.spec.ts#command-handler-reject-on

`rejectOn` does not turn the event into an exception. The decision returns `ProductItemOutOfStock`, and the handler returns that event to the caller without saving changes from the command batch. The cart remains as it was before the request, and later commands in the batch do not run. The endpoint can use the event's data to build a specific conflict response.

You can instead configure `throwOn` to translate the produced event into an exception before anything is appended. The exception enters the application's centralized error mapping, and the handler does not return a normal result.

`rejectOn` and `throwOn` can therefore produce the same HTTP error response through different control flow. `rejectOn` returns the failure event, and the endpoint maps that known outcome explicitly. This keeps expected failures in a deterministic result pipeline without using exceptions for control flow. Use `throwOn` when the endpoint already relies on centralized exception mapping or when returning the event would not be useful. See [Turn a Produced Event into an Exception](/guides/command-handling#throw-on-output) for the exception form and [Reject the Complete Batch](/guides/command-handling#reject-output) for the batch behavior.

#### Keep Earlier Changes and Stop {#stop-on-failure}

Use `stopOn` when commands earlier in the batch made independent changes that should remain saved. The matching failure is returned without being appended, and later commands do not run. Use `rejectOn` instead when the complete batch must be all-or-nothing. [Commit Earlier Decisions and Stop](/guides/command-handling#stop-output) shows the configuration alongside the other handling choices.

## Throw for Broken Invariants {#throw-invariants}

Returning an event fits an outcome the business expects. A broken rule is different: a command that should never have been issued, such as an illegal state transition or invalid input. Throw before building any event, so a bad command never records one.

Throw whatever error type you like: your own class, a plain `Error`, one from a library. Emmett does not require its own. Yet, it ships a set of error types for the common cases, each carrying an HTTP status in `status`, so that an error thrown deep in a decision maps to the right response by convention rather than by wiring:

| Error type          | Status | Raise it when                                              |
| ------------------- | ------ | ---------------------------------------------------------- |
| `ValidationError`   | 400    | The command carries invalid input                          |
| `IllegalStateError` | 403    | The command violates a business rule or illegal transition |
| `NotFoundError`     | 404    | The state the command needs does not exist                 |
| `ConcurrencyError`  | 412    | The stream version no longer matches                       |

Guard an invalid transition by throwing before the event is built:

<<< @./../packages/emmett/src/commandHandling/handleCommand.unit.spec.ts#confirm-decision{8-9}

Reject bad input the same way:

<<< @./../packages/emmett/src/commandHandling/handleCommand.unit.spec.ts#validation-error-decision{6-7}

Reach for your own type when none of these fits, and [Map Your Own Errors](#custom-mapping) shows how to give it a status. See [Command Handling](/guides/command-handling#decision) for writing decisions in full.

## Guard Concurrency in the Command Handler {#concurrency}

A decision hands its events, or its error, to the command handler. The handler loads the stream, runs the decision, and appends the result under an optimistic-concurrency check, and that check is the one error the handler raises on its own. When the stream has moved on since you read it, the append throws `ExpectedVersionConflictError`, a `ConcurrencyError` with status 412. It exposes the `current` and `expected` versions so you can see how far apart they drifted.

Over HTTP this surfaces as `412 Precondition Failed` through an ETag round-trip: the client sends the version it last saw in an `If-Match` header, and the append succeeds only if the stream still matches. For wiring the version through ETags, see [Control Concurrency](/guides/command-handling#concurrency) in the Command Handling guide.

## Retry a Transient Failure {#retry}

Not every error the handler raises has to reach the caller. Some are transient: run the same command again and it goes through. The version conflict from the last section is the clearest case. The append lost an optimistic-concurrency race, so the events it collided with are already in the stream, and re-running the handler rebuilds the state from them before appending on top. Emmett does that by default: when the append throws `ExpectedVersionConflictError` on the version that the handler read itself, it runs the whole handler again, up to three more times, each after a longer pause. Once the attempts run out, it throws the last error, so a write that stays stuck surfaces instead of looping.

`retry` changes the policy, on the handler config or on a single call. Spread `DefaultMessageHandlerRetryOptions` and set only the fields that you need. When many writers append to the same stream at once, it can conflict more than three times in a row, so allow more attempts:

<<< @./../packages/emmett/src/commandHandling/handleCommand.unit.spec.ts#retry-on-conflict{4}

A conflict on an `expectedStreamVersion` that you passed, for example from an `If-Match` header, is never retried: the expected version stays the same, so every attempt would fail. Set `retry: NoRetries` to turn retries off. For the exact backoff figures, see [Retry](/api-reference/commandhandler#retry) in the reference.

Each attempt re-runs the decision from the top, so the same command reaches your logic again. That is safe when the decision only reads state and returns events, and unsafe when it performs I/O, which then fires on every attempt. Keep the decision pure, as [Keep the Decision Pure](/guides/command-handling#keep-pure) shows, and the [idempotence](/guides/command-handling#idempotence) that makes a resent command safe covers a retried one too.

A version conflict is not the only transient failure. The database connection can drop during the append, or the append can lose a deadlock: these clear on a retry too, while a broken invariant or invalid input would fail the same way every time and should surface at once. `shouldRetryError` decides which errors earn another attempt: return `true` and the attempt repeats under the given `retries` and backoff, return `false` and the error unwinds straight away. The default, `isTransientError`, matches errors with status 503, such as Emmett's `TransientError` and the transient database errors that the event stores report, and a conflict on the version that the command handler or workflow read itself. A `ValidationError` and an `IllegalStateError` fall through.

To have an error of your own retried, throw a `TransientError`, or an `EmmettError` with status 503. To retry an error that a library throws, add it to the predicate, as [a processor](#processor-retry) does with a timeout. To leave out an error that the default retries, narrow the predicate. For example, an HTTP endpoint with a short time budget should answer 503 at once during a database outage and let the client retry, instead of waiting through the backoff. Conflicts still clear fast, so it retries only them:

<<< @./../packages/emmett/src/commandHandling/handleCommand.unit.spec.ts#custom-retry{6-7}

## Never Throw in Asynchronous Event Handlers {#no-throw-async}

Whether throwing is safe depends on what sits above the code to catch it. A command handler behind an HTTP endpoint, its usual home, has the request: a thrown error unwinds into a response. Asynchronous handlers, the projections, reactors, and workflows that react to events, have nothing above them. A throw propagates up, stops the processor, and leaves later events unhandled. The endpoint is only the usual home, not a rule: a command handler run from a reactor loses the same safety net. Instead of throwing, turn the problem into data. You have two ways to do that.

Return a failure event, as [Return a Failure Event](#failures-as-events) showed. This reactor charges an order through an external payment gateway; when the gateway declines, it appends `PaymentFailed` instead of throwing, so the reactor keeps running and a workflow can compensate:

<<< @./../packages/emmett-tests/src/errorHandling/reactorErrors.features.ts#failure-as-event{15,27}

Or catch the error and return a handler result. `MessageProcessor.result` gives you `skip` and `stop`. `skip` passes over a single message and lets the reactor carry on; `stop` halts the whole reactor, so a later run resumes from the same point. Reach for `skip` in the ordinary case, and reserve `stop` for a critical path where continuing past the failure would do more harm than halting. Here a free order has nothing to charge, so the reactor skips it, while a failed charge sits on the revenue path, so it stops rather than let the pipeline drop a charge:

<<< @./../packages/emmett-tests/src/errorHandling/reactorErrors.features.ts#reactor-skip-stop{3,12,19}

Returning nothing accepts the message and moves on. See [Workflows & Sagas](/guides/workflows) for the wider pattern.

### Retry a Transient Failure in a Processor {#processor-retry}

Some failures in a processor clear on their own: a dropped connection to the database, a broker that restarts. Turning them into failure events would record an outage as a business fact, and stopping the processor leaves it stopped until someone restarts it. By default, a processor handles a batch again when it failed with a transient error: one with status 503, or a version conflict that a command handler or workflow got on the version it read itself, as handling the message again on fresh state can pass. It does that up to three times, 100 ms apart and half as long again each time, so it waits about half a second in total. Any other error stops it at once. Set `retry` to change that, with the same `AsyncRetryOptions` that command handlers take. Here every reactor of the consumer makes up to ten retries, which wait about 11 s in total and so ride out a database restart, while the `audit` reactor doesn't retry at all:

<<< @./../packages/emmett/src/consumers/consumers.unit.spec.ts#processor-defaults-retry{3,14}

`processorDefaults.retry` applies to every reactor, projector and workflow processor that you register through the consumer, and a processor's own `retry` replaces it, as the `audit` reactor shows. Processors built before the consumer and passed in `processors` keep the options they were built with. Without `retry`, a processor uses the same default as [command handlers](#retry), so it handles the batch again after a version conflict that a command handler or workflow got on the version it read itself. A reactor that appends to the store directly gets no such conflicts, as Emmett can't tell how it chose the expected version. To retry its conflicts too, add them to the predicate: `shouldRetryError: (error) => isTransientError(error) || isExpectedVersionConflictError(error)`.

When a handler throws or returns `STOP` with an error, the processor waits, then handles the whole batch again. On PostgreSQL and SQLite, the failed attempt was rolled back, so each attempt starts from the checkpoint before the batch. The wait happens outside the transaction, so on SQLite the database is free for other writers during the back-off. Stores that can't roll back (in-memory, MongoDB, EventStoreDB, D1) keep the writes of the messages that succeeded, and the next attempt continues from the failing message. A failed attempt that will be retried logs a warning, `emmett.processor.message.handle.retry` or `emmett.processor.handle.retry`, with the attempt number in `emmett.processor.retry.attempt`. After the last attempt, the processor logs the usual `emmett.processor.message.handle.exception` or `emmett.processor.handle.exception` error and stops, as it does without a policy. All attempts of a batch stay in one `emmett.processor.handle` span. Closing the processor ends the retries.

Handlers already need to tolerate redelivery, as processing is at-least-once. A retry makes that more frequent, so make the handler idempotent.

A reactor that calls another service knows which of its failures can clear. Throw a `TransientError` for them, such as a 503 from a payment gateway, and the default policy retries it:

<<< @./../packages/emmett/src/processors/processors.unit.spec.ts#reactor-transient-error{6-7}

An error that a library throws isn't transient for Emmett, even when it can clear. For example, `fetch` with `AbortSignal.timeout` throws a `DOMException` named `TimeoutError`. Spread the default and add the error to its predicate:

<<< @./../packages/emmett/src/processors/processors.unit.spec.ts#reactor-third-party-error{6-8}

A reactor that calls a command handler would retry twice, one retry inside the other. The command handler retries its own conflicts, and when it gives up, the processor handles the batch again, so a conflict that keeps coming back runs the decision up to 16 times. Set `retry: NoRetries` on the command handler and let the processor alone retry the batch. The workflow processor does the same for its workflow handler:

<<< @./../packages/emmett/src/processors/processors.unit.spec.ts#reactor-command-handler{4}

### Retry a Failed Read of the Store {#consumer-resilience}

A consumer reads the event store in a loop and hands what it reads to its processors. When a read fails, for instance because the database restarted or the connection dropped, the consumer waits and reads again from the last message it got. The processors skip what they already handled, so they get each message once the store is back. `retry` on a processor covers a failing handler; this covers the read before it.

The consumer retries only errors that can clear: those with status 503, such as Emmett's `TransientError`. Each store marks its own errors that way:

- PostgreSQL and SQLite: the transient database errors that dumbo reports, such as a lost connection, a server shutdown, a deadlock, a serialization failure, or a busy or locked database.
- MongoDB: network errors and a server that can't be reached.
- EventStoreDB: an unavailable database, a timeout, a change of the cluster leader, and a subscription that ends while the consumer reads.

Any other error, such as a missing table, a failed login or a closed client, would fail the same way on every read, so it stops the consumer at once. A message source that you write yourself gets the same treatment: throw `TransientError` for a failure that a later read can get past.

By default, the consumer retries forever. Before the first retry, it waits 100 ms, then half as long again before each next one, never longer than 10 s. Each wait is stretched at random, up to twice as long, so that many consumers don't hit the database at the same moment when it comes back. A read that delivers a message starts the waits again from the beginning. Each retry logs a warning, `emmett.consumer.read.retry`, with the attempt number in `emmett.consumer.retry.attempt`, in an `emmett.consumer.read.retry` span.

Set `resilience.retryOptions` on the consumer to change it, with the same `AsyncRetryOptions` that `retry` takes:

```ts
const consumer = postgreSQLEventStoreConsumer({
  driver: pgEventStoreDriver,
  connectionString,
  resilience: {
    retryOptions: {
      ...DefaultConsumerReadRetryOptions,
      forever: false,
      retries: 20,
    },
  },
});
```

Your `retryOptions` replace the default as a whole, so spread `DefaultConsumerReadRetryOptions` to keep its error check and waits. Once the retries run out, the consumer stops with the error of the last read.

The consumer retries its start the same way. Before the first read, it initialises its processors and reads their checkpoints, and a database that isn't up yet fails those too. The consumer retries them with the same `resilience.retryOptions` and logs each attempt as `emmett.consumer.start.retry`, so an application that starts before its database keeps trying instead of failing.

A batch that a processor is handling when the database goes away fails in the processor, not in the read, and so does storing its checkpoint. The processor's own [retry](#processor-retry) covers that: it retries transient errors by default.

### Never Reject an Event in a Projection {#projection-errors}

A projection is a special case. It builds a [read model](/guides/projections) from events that are already recorded, and a recorded event is a fact: the projection only interprets it, so it has nothing to reject. If an event carries a value the read model did not expect, throwing does not undo it. The check that should have stopped it belongs in the [business logic](#throw-invariants), before the event was ever recorded; by the time the projection runs, it is too late.

So accept the event and build the best read model you can from it. Skip a duplicate, fall back to a default, clamp a value back into range, whatever keeps the read model sensible and moving. Here a discount is already a fact, so rather than throw when the running total would go negative, the projection clamps it to zero and carries on:

<<< @./../packages/emmett/src/eventStore/projections/inMemory/inMemoryProjection.unit.spec.ts#coping-projection{29-32}

The read model stays consistent and the processor keeps running. A total that drifts below zero is a sign that a rule is missing upstream, so fix it in the decision that records the event, not in the projection that reads it.

## Map Errors to Problem Details {#problem-details}

When the error unwinds to an HTTP endpoint, it still needs a shape the caller can read. Behind `emmett-expressjs`, `getApplication` installs middleware that turns it into a [Problem Details](https://www.rfc-editor.org/rfc/rfc9457.html) body. Problem Details is the IETF standard (RFC 9457) for describing an HTTP error in the response body: a small, agreed set of fields (`type`, `title`, `status`, `detail`) so clients get one consistent, machine-readable error shape instead of each API inventing its own. Emmett gives you that shape for free. An `IllegalStateError` becomes a 403:

```json
{
  "type": "about:blank",
  "title": "Forbidden",
  "status": 403,
  "detail": "Cannot confirm an empty shopping cart"
}
```

The status comes from the error's `status`, the title from that HTTP status, and the detail from the error message. Emmett's built-in errors carry their status, so they map without any configuration: `ValidationError` to 400, `IllegalStateError` to 403, `NotFoundError` to 404, `ConcurrencyError` to 412. Anything else becomes a 500.

### Map Returned Events to Error Responses {#map-returned-events}

An event returned through `rejectOn` or `stopOn` does not enter exception middleware. At the web API boundary, the endpoint must map that business outcome to HTTP explicitly. It can use an ordinary switch, or use `ResponseFromEvents` from the Express and Hono integrations.

This Express route calls the command handler, passes its result to `ResponseFromEvents`, and returns the same `Conflict(...)` or success response that an `on` route normally returns:

<<< @./../packages/emmett-expressjs/src/responses.int.spec.ts#express-response-from-events-route

The `failure` callback is checked for each produced event, from newest to oldest, until it returns a response. Returning `undefined` leaves that event unmapped. If no failure response is selected, `success` provides the normal status or response callback. The Hono helper uses the same mapping and additionally receives its `context`.

### Map Your Own Errors {#custom-mapping}

The default mapping reads a numeric `status` off the error it caught, so the shortest route to your own status is to carry one. Derive from `EmmettError` and hand the status to its constructor:

<<< @./../packages/emmett-expressjs/src/mapError.int.spec.ts#derive-emmett-error{5}

The base class is a convenience rather than a requirement. Any error with a numeric `status` maps the same way, which keeps your own hierarchy free of Emmett:

<<< @./../packages/emmett-expressjs/src/mapError.int.spec.ts#error-with-code{3}

If the error has no `status`, the default mapping reads `statusCode`, then the deprecated `errorCode`. A status outside 100 through 599 becomes 500.

::: warning Deprecated `errorCode`
`EmmettError` still accepts `errorCode` in its constructor and still has an `errorCode` property with the same value as `status`. Both are deprecated. Use `status` instead.
:::

For an error you cannot change, one thrown by a library you do not own, pass `mapError` to `getApplication`. Return a `ProblemDocument` to shape the response, or `undefined` to fall back to the default mapping:

<<< @./../packages/emmett-expressjs/src/mapError.int.spec.ts#custom-error-mapping{20,22}

Give the document an explicit `type` URI whenever you set your own `title`. RFC 9457 says that with the default `about:blank` type, the title should be the standard phrase for the status.

### Add Code, Cause and Details {#code-cause-details}

`status` tells the client what kind of failure happened. Three more options describe the failure:

| Option    | Type                      | Use it for                                                                           |
| --------- | ------------------------- | ------------------------------------------------------------------------------------ |
| `code`    | `string`                  | A stable identifier that code can match on, for example `'ROOM_ALREADY_BOOKED'`.     |
| `cause`   | `unknown`                 | The error that caused this one. Emmett passes it to the native ES2022 `Error` cause. |
| `details` | `Record<string, unknown>` | Non-sensitive data about the failure, for example `{ roomId }`.                      |

`EmmettError` and its subclasses `ValidationError`, `IllegalStateError`, `NotFoundError`, `ConcurrencyError`, `ExpectedVersionConflictError` and `ConcurrencyInMemoryDatabaseError` accept all three:

<<< @./../packages/emmett-expressjs/src/mapError.int.spec.ts#error-with-code-and-details{6-8}

Emmett's built-in errors have a default `code`:

| Error                              | Default `code`                           |
| ---------------------------------- | ---------------------------------------- |
| `ValidationError`                  | `EMT_ERR_VALIDATION`                     |
| `IllegalStateError`                | `EMT_ERR_ILLEGAL_STATE`                  |
| `NotFoundError`                    | `EMT_ERR_NOT_FOUND`                      |
| `ConcurrencyError`                 | `EMT_ERR_CONCURRENCY`                    |
| `ExpectedVersionConflictError`     | `EMT_ERR_EXPECTED_VERSION_CONFLICT`      |
| `ConcurrencyInMemoryDatabaseError` | `EMT_ERR_IN_MEMORY_DATABASE_CONCURRENCY` |

A `code` that you pass always wins over the default. A plain `EmmettError` without a `code`, and an error from `EmmettError.mapFrom`, get the code from the status: 400 gives `EMT_ERR_VALIDATION`, 403 gives `EMT_ERR_ILLEGAL_STATE`, 404 gives `EMT_ERR_NOT_FOUND`, 412 gives `EMT_ERR_CONCURRENCY`, and any other status gives `EMT_ERR_INTERNAL`.

The three concurrency errors have different codes, but all of them have status 412. To match any concurrency error, check the status with `EmmettError.isInstanceOf`:

<<< @./../packages/emmett/src/errors/errors.unit.spec.ts#match-concurrency-errors

Put only non-sensitive identifiers in `details`. Emmett's own errors never put connection data in `message`, `details` or `cause`.

The default mapping never puts `code`, `details` or `cause` in the response. The client gets only `type`, `title`, `status` and `detail`. To send `code` or `details`, return a `ProblemDocument` from `mapError` and pass them as extension members:

<<< @./../packages/emmett-expressjs/src/mapError.int.spec.ts#map-error-code-and-details{8}

Do not send the whole `cause`. Its message and stack can come from a third party and can contain implementation details. If the cause is an `EmmettError` with a `code`, you can send only that `code`:

<<< @./../packages/emmett-expressjs/src/mapError.int.spec.ts#map-error-cause{10-12}

::: warning Do not expose implementation details
[RFC 9457 Section 5](https://www.rfc-editor.org/rfc/rfc9457#section-5) warns that problem details can leak information that helps to attack the system or breaks the privacy of its users. Check every member that you add to the response. Do not send stack traces, SQL, connection strings or other implementation details. Send only a safe and stable part of `cause`, such as its `code`, and keep the full cause in your logs.
:::

For returning Problem responses directly from a route with helpers such as `NotFound` and `BadRequest`, see the [Express.js Integration](/frameworks/expressjs#response-helpers) and [Hono Integration](/frameworks/honojs#response-helpers) references.

## Why Not Returning Result {#result}

You have now seen both styles: return a value, or throw. Some languages fold failures into the return value at every step, threading a `Result` type through the whole flow, an approach known as [railway-oriented programming](https://fsharpforfunandprofit.com/rop/). In JavaScript and TypeScript it is less ergonomic, because the language already throws and any call might, so a result type sits alongside exceptions rather than replacing them. Scott Wlaschin, who popularised the pattern, [makes the same case against leaning on it too hard](https://fsharpforfunandprofit.com/posts/against-railway-oriented-programming/).

Emmett does not force either style, and returning a failure event already gives you what a result type reaches for: a failure carried as a value rather than thrown. Distinct event types go further than a result's two tracks. Each failure mode is a named, recorded fact, which is far more observable, and downstream code can react to each outcome on its own terms instead of branching on a binary success or error, as [Give Each Failure Its Own Event](#distinct-failures) showed. Throw for a broken invariant and let the Problem Details middleware map it, or return a value, a failure event or a handler `ACK` / `SKIP` / `STOP` result, where returning reads better. Reach for whichever fits the case at hand.

## Test Error Scenarios {#testing}

Assert a thrown rule with `thenThrows`, checking the error type, the message, or both:

<<< @/snippets/gettingStarted/businessLogic.unit.spec.ts#unit-error{24-26}

At the HTTP layer, assert the Problem Details response with `expectError`. See [Testing](/guides/testing#assert-error) for both levels in full.

## Troubleshooting {#troubleshooting}

### A Projection or Reactor Stopped Processing {#projection-stopped}

If a read model stops updating and later events go unhandled, an asynchronous handler either threw or returned `STOP`. Both halt the processor, a throw by crashing it and `STOP` by design, so neither gets you past a single event a handler cannot process. A [`retry` policy](#processor-retry) delays the stop for failures that clear, but once the attempts run out, the processor stops in the same way. Reserve `STOP` for a message the pipeline must genuinely not move past. Otherwise make the handler cope and carry on, as [Never Throw in Asynchronous Event Handlers](#no-throw-async) shows: a projection absorbs the event, a reactor returns a failure event or `SKIP`s the message to advance the checkpoint.

### A Custom Error Returns 500 {#custom-error-500}

If your own error type comes back as a 500 rather than the status you intended, the default mapping found no status on it. A plain `Error` carries none, so it falls through to 500. Give the error a numeric `status`, either through `EmmettError` or as a field of its own, or return a `ProblemDocument` for it from `mapError`, as [Map Your Own Errors](#custom-mapping) shows.

## Further Readings {#readings}

- [Command Handling](/guides/command-handling) - writing decisions that throw or return events
- [Workflows & Sagas](/guides/workflows) - handling failures across streams
- [Testing](/guides/testing) - asserting errors and Problem Details responses
- [Express.js Integration](/frameworks/expressjs) - response helpers and Problem Details
- [Hono Integration](/frameworks/honojs) - response helpers and Problem Details
- [Fastify Integration](/frameworks/fastify) - Problem Details with `mapError`
- [API Reference: Event Store](/api-reference/eventstore) - concurrency errors
- [Against Railway-Oriented Programming](https://fsharpforfunandprofit.com/posts/against-railway-oriented-programming/)
- [Problem Details for HTTP APIs (RFC 9457)](https://www.rfc-editor.org/rfc/rfc9457.html)
