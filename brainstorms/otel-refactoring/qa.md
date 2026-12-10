# Q&A: telemetry names for Emmett and Almanac

Questions and Oskar's answers from the sessions on 2026-12-05 and 2026-12-06 on the branch `align-telemetry-names` (PR #472). Answers are quoted verbatim from the session transcript, with their time. "Context" says what the answer responded to. Facts and sources are in `research/findings.md` and `research/sources.md`.

## Q1 (spec r1) What is the goal?

Context: the discussion kept returning to what can change before and after Emmett 1.0.

Answer (2026-12-06 18:07): "I'm close to releasing emmett 1.0 so I want to have it right and call it a day, so I don't need to change this much in the future"

Answer (2026-12-06 19:21): "Dude, could you stop fck around with in 1.0?! what's the difference if it's 1.0 or before. I told you I want to have i correctly setup"

## Q2 (spec r1) How do we choose names?

Context: I proposed starting from Emmett's core types and mapping attributes one by one.

Answer (2026-12-06 17:51): "Dude wtf. where did I said that. I said, that you should understood event sourcing and emmett, tha'ts also why I asked you to check Axon, Marten and Wolverine and HTTP and Otel semantic conentions to come up with consistent proposal, that's following state of the art and Otel guidance, but also that's not bolting some solutions because "others are doing it". We should follow best practices and be close where possible to how others are doing, so our users are familiar, but not hav elowest common denominator."

Answer (2026-12-06 17:26): "also why are we not reusing general conventions where we can, how others are doing it, do a proper research again, I don't want to go round in circles"

Answer (2026-12-05 20:26): "I mean, I dont' want to be dragged by old stuff like other libs, and almanac is meant to enforce best practices and our conventions, so thoughts?"

## Q3 (spec r1) How far does a fix go?

Context: fixes that changed one name and left others with the same problem.

Answer (2026-12-05 19:31): "Dude, I want all to be fixed consistently, I don't want to hear any "ah and btw. there's one more thing that I ommitted""

Answer (2026-12-06 11:59): "what about rules and not a single fix? and other places?"

Answer (2026-12-06 12:10): "ok, then fix all", "and don't leave any leftovers or "btw or whatver", "and ensure the rules are clear and best if methods and types we have should help in making that easier not o make mistakes, think how to do it after you finish"

## Q4 (spec r1) A name is never also a namespace, and properties of one object share its namespace

Context: two rules. Rule 1: a name is never also a namespace (OpenTelemetry renamed `db.system` to `db.system.name` for this). Rule 2: when an object has more than one property, the properties go into its namespace, separated by dots.

Answer (2026-12-06 12:10): "ok, then fix all"

Both rules are implemented on the branch and checked by `telemetryNamespaceViolations`.

## Q5 (spec r1) Messages or events?

Context: proposed names used "event" for things the store holds, and then "message" everywhere.

Answer (2026-12-06 17:35): "append.event.count - why event.  THose are messages not necessarily events"

Answer (2026-12-06 18:03): "emmett.command.event.count`, `emmett.command.event.types - events or messages? we should be careful to be consistent"

Answer (2026-12-06 18:05): "I'm not saying that we should use messag eeverywhere, but remember that our eventstore will eventually be message store. Indeed command handler is producing events, and event store currently takes events, but workflows already can produce events and commands"

## Q6 (spec r1) Do standard names replace Emmett names?

Context: I proposed replacing `emmett.stream.name` with `messaging.destination.name`, and `emmett.processor.id` with `messaging.consumer.group.name`.

Answer (2026-12-06 17:48): "emmett.stream.name becomes messaging.destination.name - I think that goes too far." … "Dude, why are you swinging like pendulum? Plus can't we have both?"

Answer (2026-12-06 18:21): "what does it mean? they replace emmet, or we publish both?"

Context: messaging spans keep every `emmett.` attribute and also get the `messaging.` attributes.

Answer (2026-12-06 18:27): "1. Fine with both."

## Q7 (spec r1) Is append a messaging operation?

Context: the proposal treated append as a messaging send.

Answer (2026-12-06, mid-turn, on the proposal): "The messaging part are processors and consumers, not stream appends. right or not?"

Answer (2026-12-06 18:17): "Appending also publishes the messages. - it doesn't publish anything until there's consumer and processor, there's no publishing, not all messages will be published!"

Context: append as a store write, span kind INTERNAL, without messaging attributes.

Answer (2026-12-06 18:21): "Append is a store write (INTERNAL).  - yes"

## Q8 (spec r1) What does the append span keep?

Context: the append span would lose its four `messaging.` attributes.

Answer (2026-12-06 18:27): "does it have to lose all? How marten and eventuos and axon does it?"

Context: none of Axon, Eventuous, Marten or the KurrentDB Python client puts `messaging.` attributes on the append. Axon adds a separate PRODUCER span per event, the KurrentDB Python client makes the append PRODUCER, Eventuous makes it a Server span with `db.` tags, Marten has no append span.

Answer (2026-12-06 18:55): "2. Axon: the INTERNAL storage span plus a PRODUCER publish span per event, both with only axoniq.* attributes. - for append?" and "db.* - is it otel convention?"

Context: yes, Axon's PRODUCER span wraps the append. `db.` is the Stable database client convention, and the driver instrumentation already creates a `db.` CLIENT span for each database call under the append.

No answer after that reply.

Status: decided in Q7 and Q34: the append stays one INTERNAL store write, and each appended message gets a PRODUCER create span.

## Q9 (spec r1) Which side is internal and which is external?

Answer (2026-12-06 18:27): "Streams are definitely internal, external depends on where we publish it. Technically processor should know if it's external or not, for now we don't have, but will have forwarders."

Answer (2026-12-06 18:55): "in the future we may have also single stream or filtered consumers, also consumers for messaging systems and forwarders processors to messaging systems."

Answer (2026-12-06 18:55): "Axon: dispatch is PRODUCER (command dispatch, event publish, query). Handling is CONSUMER sounds like we may also have them?"

## Q10 (spec r1) What is the messaging destination?

Context: OpenTelemetry's destination is the place consumers read from. Emmett has no name for a store.

Answer (2026-12-06 18:55): "so shouldn't we allow to set it per app or use em_messages? So what's the suggestion to go?"

Context: each consumer reports what it reads: the schema-qualified `emt_messages` with the partition, the MongoDB collection, `$all` or the subscribed stream, and later the topic. No store name option.

Answer (2026-12-06 19:05): "sounds fair, to report it, don't you think?"

Status: decided in Q22 and Q41.

## Q11 (spec r1) What kind is the processor batch span?

Context: CONSUMER makes projectors show as consumers. With today's trace structure, a reactor batch of 10 messages then counts as 11 requests in Tempo's service graph.

Answer (2026-12-06 19:05): "consumer sounds better as you described. but I don't understand why work twice. so Tempo's service graph counts a batch of 10 messages as 11 requests. - that sounds wrong to me. Expland"

Answer (2026-12-06 19:16): "so how others are handling it like Axon? Marten? Eventuous, dude.... WTF why did I ask you to do research?"

Answer (2026-12-06, mid-turn): "Batch span kind CONSUMER, as you said. - we were discussing that, I nvere made decision"

Status: decided in Q51: the processor batch span is CONSUMER.

## Q12 (spec r1) Trace structure of processor spans

Context: the 11 requests come from message spans being roots of their own traces in `links` mode. The proposal: the message span becomes a child of the batch span, linked to its creation context.

Answer (2026-12-06 19:25): "this is what the spec says. "It is NOT RECOMMENDED to use the message creation context as the parent of 'Process' spans (by default) if processing happens in the scope of another span." - link please plus also for other claims you made."

Answer (2026-12-06 19:32): "and how would it work with tracce propagation which is different per message?!"

Context: running it on the real OpenTelemetry SDK showed that in `links` mode every Almanac child scope also starts a trace of its own, because the tracer turns every parent into a link.

Answer (2026-12-06 19:36): "Then this has to be fixed, right" … "This should be about propagation"

Status: decided in Q21.

## Q13 (spec r1) Scope of this work

Answer (2026-12-06 19:36): "ok, dude, but what was the initial idea of this branch?!" and "We're just going down the rabbit hole and you didn't even give me any recommendation, just new bs on top of other bs"

Context: I proposed names only on this branch and trace structure in separate issues.

Answer (2026-12-06 19:42): "Dude this is bs write me a proper /specification"

Status: decided in Q18, Q28 and Q42.

## Q14 (spec r1) Sample dashboards

Answer (2026-12-05 11:24): "Ensure you update also graphana dashboard in our samples where it's needed."

## Q15 (spec r1) Logs for people who don't use OpenTelemetry

Answer (2026-12-06 08:53): "Ok, follow that conventions, but ensure that also people that don't use otel will get meaningful logs."

## Q16 (spec r1) What tests check

Answer (2026-12-06 08:38): "Personally I'd like to test based not only on span names but also attributes."

## Q17 (spec r1) Where the conventions are written down

Answer (2026-12-05, mid-turn): "ALso store the conventions we use in markdown and link it on agents.md"

Answer (2026-12-05 12:01): "It'd be also good more context to why in telemetry naming, especially referencing otel conventions"

Answer (2026-12-06, mid-turn): "And store updated conventions in telemetry.md"

Answer (2026-12-06 19:30): "Just give me the fng links to spec if you quote them"

## Q18 (spec r2) Why is part of the work out of scope?

Context: spec r1 proposed to keep these out: a PRODUCER span per appended message, tracing of the in-memory message bus, forwarders, consumers for brokers, and a store name option.

Answer (2026-12-06, reply to spec r1): "why do you say it's out of scope?"

Status: decided in Q28 and Q42.

## Q19 (spec r2) What do users build on?

Context: users build on `emmett.` names and the stable OpenTelemetry parts. `messaging.` attributes are an extra copy that follows semantic conventions v1.45.0. Emmett emits no messaging metrics.

Answer (2026-12-06, reply to spec r1): "ok, as long we could add later messaging metrics."

Status: decided. The OpenTelemetry messaging metrics can be added later as an extra copy, in the same way as the `messaging.` attributes.

## Q20 (spec r2) Span kinds, and the producer side

Context: poll CLIENT, processor batch and message spans CONSUMER, every other span INTERNAL without `messaging.` attributes.

Answer (2026-12-06, reply to spec r1): "What about missing producer for consumer you outlined?"

Status: the producer is decided in Q34. The span kinds of the poll and the processor spans are decided in Q51.

## Q21 (spec r2) Trace fix

Context: `links` applies only to the creation context of a message. Child scopes always nest. Message spans are children of the batch span and link to their creation context. `propagate` also gets the creation-context link.

Answer (2026-12-06, reply to spec r1): "ok"

Status: decided.

## Q22 (spec r2) Destination

Context: each consumer reports what it reads: `emt_messages` with the schema and the partition for PostgreSQL and SQLite, the collection for MongoDB, `$all` or the subscribed stream for EventStoreDB.

Answer (2026-12-06, reply to spec r1): "Sounds good to me, but tell me if that's aligned to what other do?"

Status: decided in Q41.

## Q23 (spec r2) Correlation and conversation ids

Context: `emmett.message.correlation_id` and `emmett.message.causation_id` through Almanac's prefix, plus `messaging.message.conversation_id` on the processor message span, holding the correlation id.

Answer (2026-12-06, reply to spec r1): "conversation_id will need to be added to emmett, we don't have it yet"

Status: decided in Q31.

## Q24 (spec r2) Processor outcome

Context: `emmett.processor.status` is `success` or `failure` everywhere. The handler's `ack`, `skip` or `stop` moves to `emmett.processor.result`.

Answer (2026-12-06, reply to spec r1): "ok"

Status: decided.

## Q25 (spec r2) Removals

Context: remove `emmett.stream.operation`, `emmett.workflow.stream_position` and `emmett.workflow.state_rebuild.event_count`, and record the workflow's stream version as `emmett.stream.version.before` and `after`.

Answer (2026-12-06, reply to spec r1): "why?"

Status: decided in Q38 and Q43.

## Q26 (spec r2) Renames

Context: the attribute and metric renames in spec r1: one word per concept, counts named `{object}.{thing}.count`, units in `{message}`, `error.type` on failed durations, and duration metrics that share their span's prefix.

Answer (2026-12-06, reply to spec r1): "sounds good. Ensure that there's no more renames for consistency."

Status: decided. Spec r2 checks every Emmett name against the rules and lists the corrections it found.

## Q27 (spec r2) How the telemetry guide is written

Answer (2026-12-06, reply to spec r1): "The telemetry guide should be crisp, straightforward but with brief whys and links, it should be possible to be make a Skill so it's clear and precise and grounded with evidence, but not slop and strawmana and overhyped and overtalked."

## Q28 (spec r3) Scope: message bus, forwarders and the store name option

Context: spec r2 recommended to keep these out: tracing of the in-memory message bus, forwarders and consumers for brokers. It also dropped the store name option, "because reporting what each consumer reads replaces it".

Answer (2026-12-06 20:22, reply to spec r2): "1. Ignore message bus for now." and "for forwarders, ensure that we have all prepared to add them"

Answer (2026-12-06 20:22), on "Store name option: dropped. Reporting what each consumer reads replaces it.": "why?!"

Status: the message bus is out of scope. Forwarders are not built here, and spec r3 states what they will use. The store name option is decided in Q42.

## Q29 (spec r3) The producer span: link or parent, cost, and Tempo

Context: spec r2 recommended one PRODUCER create span per appended message. Its cost: "an append of 100 messages records 101 spans", and "In the default `links` mode Tempo can't pair the spans".

Answer (2026-12-06 20:22, reply to spec r2): "3. ok, so this will be linked or set as parent?", "records 101 spans." and "In the default links mode Tempo can't pair the spans. - why?"

Status: decided in Q34.

## Q30 (spec r3) Destination

Context: Wolverine is the only one of the five frameworks that sets the messaging destination. The event store libraries report what they read in their own names. Emmett would be the first event store library to put its table into `messaging.destination.name`.

Answer (2026-12-06 20:22, reply to spec r2): "5. So add it or not?"

Status: decided in Q41.

## Q31 (spec r3) Conversation id

Context: OpenTelemetry describes `messaging.message.conversation_id` as "Sometimes called 'Correlation ID'", and Wolverine puts its correlation id there. Recommendation: put Emmett's correlation id into it.

Answer (2026-12-06 20:22, reply to spec r2): "6. I don't think that's the same, but fine, set correlation id as conversation id until we have it. but set todo"

Status: decided. The processor message span gets `messaging.message.conversation_id` with the correlation id. The code that sets it has a TODO to use Emmett's own conversation id once it exists.

## Q32 (spec r3) Names that are never set

Context: spec r2 proposed to remove `emmett.workflow.stream_position` because nothing sets it.

Answer (2026-12-06 20:22, reply to spec r2): "8. emmett.workflow.stream_position: never set. - maybe we should set it? check also other that are not set."

Status: decided in Q38.

## Q33 (spec r3) Log events

Context: earlier on this branch, logs were named after their operations, outcomes of a whole operation became span attributes, logs that only said an operation was about to start were dropped, and consumer started and stopped were added as lifecycle logs.

Answer (2026-12-06 20:22, reply to spec r2): "Also we were discussing added log events following user needs and otel recommendations in proper places is it covered?"

Status: decided in Q39.

## Q34 (spec r4) Create spans

Context: spec r3 asked whether every append may record one extra PRODUCER span per message, on by default with a switch to turn it off. Axon records one PRODUCER span per appended event.

Answer (2026-12-06, reply to spec r3): "1. Didn't youu tell that's what axon does?"

Status: decided. Oskar points to Axon, which does the same, so the create spans are adopted, on by default, with a switch to turn them off. This answer allows the added span per appended message.

## Q35 (spec r4) Is the poll's destination a source?

Context: spec r3 gives the poll span `messaging.destination.name = emt_messages`.

Answer (2026-12-06, reply to spec r3): "2. how poll destination is table? isn't that a source?"

Status: answered in spec r4. OpenTelemetry removed `messaging.source.*` in v1.21.0, and consumers report the destination they read from. Decided in Q41.

## Q36 (spec r4) Store name option

Context: spec r3 said that adding the option later "renames nothing".

Answer (2026-12-06, reply to spec r3): "3. Wha tdo youe mean by renaming everything/"

Status: decided in Q42.

## Q37 (spec r4) `emmett.stream.operation`

Context: spec r3 recommended removing `emmett.stream.operation`.

Answer (2026-12-06, reply to spec r3): "4. Give me more contet."

Status: decided in Q43. Eventuous and the KurrentDB Python client put the operation into an attribute on their store spans, next to a span name that already holds it. `emmett.stream.operation` stays as it is.

## Q38 (spec r4) Names that are never set

Context: spec r3 asked whether to record the workflow's stream facts instead of `emmett.workflow.stream_position`, whether to remove the lag gauge and record lag later, and whether to remove `messaging.message.body.size`.

Answer (2026-12-06, reply to spec r3): "5,7.8,  WHY?! Dude, what did I say I want to achieve?"

Status: decided by the goal in Q1 and Q3: everything set up correctly now, without leftovers. Names that are never set get set, not removed. The workflow span records `emmett.stream.name`, `emmett.stream.version.before` and `emmett.stream.version.after`. `emmett.processor.checkpoint.after` is set. Lag is recorded in this work. `messaging.message.body.size` is set as OpenTelemetry's Opt-In attribute. How lag is measured is decided in Q44. What `includeMessagePayloads` does is open, see Q44.

## Q39 (spec r4) Exception logs and test seams

Context: spec r3 asked whether workflow handling and the stream operations should log exceptions as command handling does, and whether the test seams match Oskar's expectations.

Answer (2026-12-06, reply to spec r3): "9,10 What do you mean?!" and "Cut this OH bs out of context questions"

Status: decided in Q45 and Q46.

## Q40 (spec r5) Create spans, confirmed

Context: spec r4 recorded the create spans as decided, on by default with a switch, because Axon does the same.

Answer (2026-12-06, reply to spec r4): "1. then do it."

Status: decided.

## Q41 (spec r5) Destination

Context: the poll reports the table it reads as `messaging.destination.name`, because OpenTelemetry removed `messaging.source.*` in v1.21.0 and uses the destination on both sides. Recommendation: add the destination and the partition to the poll, processor and create spans.

Answer (2026-12-06, reply to spec r4): "2. ok"

Status: decided.

## Q42 (spec r5) Store name option

Context: without the option, every app reports `emt_messages`, and `service.name` tells apps apart. Adding the option later keeps the attribute's name and changes nothing for apps that don't set it. Recommendation: no option.

Answer (2026-12-06, reply to spec r4): "3. ok"

Status: decided. There is no store name option.

## Q43 (spec r5) `emmett.stream.operation`

Context: it stays, as Eventuous's `db.operation` and the KurrentDB Python client's `db.operation` do on their store spans.

Answer (2026-12-06, reply to spec r4): "4. ok"

Status: decided.

## Q44 (spec r5) Names that are never set, lag, and `includeMessagePayloads`

Context: the workflow span records its stream facts under the command span's names, `emmett.processor.checkpoint.after` is set, lag is measured when metrics are collected, and `messaging.message.body.size` is set behind an opt-in. `includeMessagePayloads` is read by nothing; spec r4 recommended making it the body size switch only.

Answer (2026-12-06, reply to spec r4): "5-8 includeMessagePayloads  - the goal was to allow add message payload to attributes. How others are doing it? Rest fine."

Status: the workflow facts, `emmett.processor.checkpoint.after`, how lag is measured and the body size are decided. `includeMessagePayloads` is meant to put message payloads into attributes. How others do it, and a recommendation, are in spec r5, "Open decisions", "Message payloads". The option's shape is decided in Q47; nested values and a hook are in Q48 and Q49.

## Q45 (spec r5) Exception logs

Context: workflow handling and the stream operations log a failed operation's exception once, as command handling does and as OpenTelemetry's recording errors rules say.

Answer (2026-12-06, reply to spec r4): "9. Do as is in the conventions"

Status: decided. The logs follow OpenTelemetry's rules: one exception log per failed operation, from the outermost Emmett operation.

## Q46 (spec r5) Test seams

Context: most tests use Almanac's `ObservabilitySpec`. Span kinds and links as the real OpenTelemetry SDK exports them were to be tested once, in Almanac's tracer specs.

Answer (2026-12-06, reply to spec r4): "10.if needed you can add more assertions. but yes, we should use them"

Answer (2026-12-06), on "Span kinds and links are checked once in Almanac's tracer tests, with the real OpenTelemetry SDK and an in-memory exporter. Tell me if you want them tested somewhere else.": "what do you mean?"

Status: `ObservabilitySpec` is the main seam, and new assertions may be added to it where needed. Where the real SDK is used is explained in spec r5, "Testing Decisions", with a recommendation. Oskar's direction is in Q50.

## Q47 (spec r6) Message payloads in attributes

Context: spec r5 recommended keeping `includeMessagePayloads`, off by default, and making each top-level field of the message data its own attribute, `emmett.message.data.<field>`, on the command, workflow, create and processor message spans.

Answer (2026-12-06, reply to spec r5): "includeMessagePayloads, off by default. When it's on, each top-level field of the data becomes its own attribute, emmett.message.data.<field>. - fine"

Status: decided.

## Q48 (spec r6) Nested values in the message data

Context: spec r5 said "Strings, numbers and booleans keep their type. Anything else, such as a nested object, is written as JSON."

Answer (2026-12-06, reply to spec r5): "Values: strings, numbers and booleans keep their type. Anything else, such as a nested object, is written as JSON. - what do you mean, the message is an object by irtself"

Status: decided in Q60.

## Q49 (spec r6) A hook for message attributes

Context: spec r5 named a hook, as Axon and the OpenTelemetry JavaScript instrumentations have, as the alternative to `includeMessagePayloads`.

Answer (2026-12-06, reply to spec r5): "The hook could be fine, but how would it look like?"

Status: decided in Q56: the callback is allowed, next to the list of fields per message type and the per-call attributes.

## Q50 (spec r6) Tests on exported spans

Context: spec r5 recommended real-SDK tests in Almanac's tracer specs, plus one Emmett processor spec that checks the trace structure and span kinds on exported spans.

Answer (2026-12-06, reply to spec r5): "WEe can have tests for both, but I think that we should have more code for infra in Almanac based on the potential emmett usage not to repeat those tests everywhere and testing alamanc mappings in Emmett"

Status: decided. The detailed reading was confirmed in Q57, with the change that Emmett's existing OpenTelemetry specs stay.

## Q51 (spec r6) Span kinds

Context: the poll is CLIENT, the processor batch and message spans are CONSUMER, and every other span stays INTERNAL, including command and workflow handling. The create span is PRODUCER (Q34).

Answer (2026-12-06, reply to spec r5): "Span kinds:  - ok"

Status: decided.

## Q52 (spec r7) One callback for all messages

Context: spec r6 showed the hook as one function in `EmmettInstrumentation`, `messageAttributes: (message) => message.type === 'ProductItemAddedToShoppingCart' ? { 'shop.product.id': message.data.productItem.productId } : {}`, called for every message in the app.

Answer (2026-12-06, reply to spec r6): "seriously, one callback for all messages in app?"

Status: superseded by Q56, where Oskar allowed the callback in the instrumentation and on the event store, command handler and workflow handler.

## Q53 (spec r7) Cost of payload attributes

Answer (2026-12-06, reply to spec r6): "Won't putting all of that into attribute caused huge bills because of the attributes high cardinality?"

Status: answered in spec r7, "Further Notes": distinct values raise the cost of metrics, not of spans. Spans are billed by volume, so payload attributes cost in proportion to their size and the number of spans that carry them. Payload attributes go on spans only.

## Q54 (spec r8) A list of fields per message type

Context: spec r7 recommended that `includeMessagePayloads` also accept a list of fields per message type in the app's configuration, for example `{ ProductItemAddedToShoppingCart: ['shoppingCartId', 'productItem'], ShoppingCartConfirmed: ['shoppingCartId'] }`.

Answer (2026-12-06, reply to spec r7): "seriously? This sis the same issue"

Status: superseded by Q56, where Oskar allowed the list of fields per message type.

## Q55 (spec r9) The two `observability` options

Context: `CommandHandler({ observability })` is the setup shared by every call (tracer, meter, logger, `includeMessagePayloads`). `handle(store, id, decide, { observability })` holds per-call span options (`attributes`, `links`, `parent`, `context`, `scope`). Spec r8's reply asked whether to rename the per-call key.

Answer (2026-12-07): "On CommandHandler({ observability }): this is the setup, the same for every call. It holds the tracer, the meter, the logger and includeMessagePayloads. - ok, let's keep it for now"

Status: decided. Both keep the name `observability` in this work.

## Q56 (spec r9) Ways to choose message fields

Context: spec r6 showed a callback in `EmmettInstrumentation`, spec r7 a list of fields per message type, spec r8 per-call `observability.attributes`.

Answer (2026-12-07): "let's allow callback in instrumentation and also this type based and attributes list style of registration, Could we also that that to event store append and command/wokflow handler similar way?"

Status: decided. The callback, the list of fields per message type and the per-call attributes are all allowed, in the instrumentation and on the event store, command handler and workflow handler. Details are in spec r9, "Message payloads". The command span has no command data to read, which is in spec r9, "Open decisions", "Command data on the command span".

## Q57 (spec r9) Tests with real OpenTelemetry in Emmett

Context: spec r8's reply asked whether to remove the attribute checks of Emmett's workflow collector OpenTelemetry spec, because they check Almanac's mapping.

Answer (2026-12-07): "I mena, for most important scenarios we can also check open telemetry, so you don't need to remove it"

Status: decided. The existing Emmett OpenTelemetry specs stay. Emmett checks its most important scenarios with real OpenTelemetry too, using Almanac's test helper. Almanac holds the mapping tests and the helper (Q50).

## Q58 (spec r10) Command data on the command span

Context: `handleCommand` never gets the command, so spec r9 recommended that command fields reach the command span only through the per-call `observability.attributes`.

Answer (2026-12-07): "fine, for this people will need to be explicit. But for DeciderCommandHandler, we can do it, right?"

Status: decided for `CommandHandler`: callers pass command fields explicitly. `DeciderCommandHandler` gets the commands, so it can apply `includeMessagePayloads` and `messageAttributes` to them. How it does that with several commands in one call is in spec r10, "Open decisions", "Command data in `DeciderCommandHandler`".

## Q59 (spec r10) Nested values, how others do it

Answer (2026-12-07), on "an object field stays an object, and a date becomes an ISO string": "how others are doing it?"

Status: decided in Q60.

## Q60 (spec r11) Nested values

Context: an object field stays an object (an OpenTelemetry map), a date becomes its ISO 8601 string, as OpenTelemetry's rules for mapping outside data say. Axon and OpenTelemetry's database parameters write strings.

Answer (2026-12-07): "I still recommend it. - ok"

Status: decided.

## Q61 (spec r11) Several commands in one call

Context: spec r10 recommended that `DeciderCommandHandler` records no command fields when one call gets several commands, because they run under one command span.

Answer (2026-12-07): "could we already think on how to handle those multiple commands?"

Status: decided in Q63.

## Q62 (spec r12) A child span for a single command

Context: spec r11 recommended a child span `emmett.command.decide {command type}` per command only when a call has several, so a single command stays one `emmett.command.handle` span with its fields on it.

Answer (2026-12-07): "With a single command there's no child span, so the common case stays one span. - what is the spand then in this case? Isn't that a similar case like inline projections?"

Status: decided in Q63.

## Q63 (spec r13) A child span per command

Context: spec r12 recommended that each handler or command runs in its own child span, `emmett.command.decide {command type}`, under the command span, also when there is only one, as inline projections do. Cost: one more span for every handled command.

Answer (2026-12-07): "Makes sense, thoughts? Double check what we agreed"

Status: decided, including the added span on every handled command.

## Q64 (spec r14) Follow-up to Q63

Context: after Q63, I listed what I checked and the details I added that Oskar had not confirmed: `emmett.command.event.count` and `event.types` reused on the decide span, the decide span covering the decision middleware, decide spans per retry, the warning when `messageAttributes` throws, and the closest setup winning. I asked to run the spec review.

Answer (2026-12-07 08:26): "Did you update spec based on our discussion?"

Answer (2026-12-07): "ok, then run review"

Status: the decide span per step stands. The warning when `messageAttributes` throws is decided in Q74. Not confirmed by Oskar: `emmett.command.event.count` and `event.types` on the decide span, the decide span covering the decision middleware, decide spans per retry, and the closest setup winning. Spec r14 lists them under "Open decisions".

## Q65 (spec r14) The decision attribute on the decide span

Context: the spec review found `emmett.command.decision` (`append`, `stop`, `append_and_stop`, `reject`), which I added in spec r13 without asking. The decision middleware also returns `skip`. I recommended renaming it `emmett.command.result`, with all five values, to match `emmett.processor.result`.

Answer (2026-12-07): "emmett.command.decision - what is it? Did you name it "decide"? What is it? it's first time i see it"

Answer (2026-12-07): "It should be aligned with processor result?"

Status: open.

## Q66 (spec r14) Per-command metrics

Context: the spec left per-command metrics as a follow-up. Recommendation: `emmett.command.decide.duration`, labelled `emmett.command.type` and the result, and remove the TODO in `CommandHandler`.

Answer (2026-12-07): "Per-command metrics: the spec leaves them as a follow-up you never approved. - like what? Why not do it now?"

Answer (2026-12-07): "2. Fine."

Status: decided.

## Q67 (spec r14) The forwarder send span

Context: the spec deferred the send span's name. Recommendation: design it now, `emmett.processor.message.send {destination}` (CLIENT, child of the message span, linked to the creation context) and `emmett.processor.send {destination}` for a batch send, with no constant until forwarders exist.

Answer (2026-12-07): "I'm fine not defining span names, but it'd be good to design them now if we know how, if not fine, but enure our model fits and we won't need to do breaking changes"

Answer (2026-12-07): "3. ok"

Status: decided.

## Q68 (spec r14) `db.*` on the append span

Context: Q8 was never closed. Recommendation: no `db.*` on the append. OpenTelemetry defines them for database client spans of kind CLIENT, the driver instrumentations already record them for each database call under the append, and the in-memory store has no database.

Answer (2026-12-07): "db.* on the append span (Q8): you asked "is it otel convention?", I said yes, and you never replied. - what would it be?"

Answer (2026-12-07): "4. ok.The in-memory store has no database - it has in memory, right?"

Answer (2026-12-07): "4. Why we shouldn't name in memoery database?"

Status: decided. No `db.*` on the append span.

## Q69 (spec r14) The switch for create spans

Context: recommendation `messageCreateTracing: 'on' | 'off'`, default `'on'`, in `EmmettObservabilityConfig` next to `pollTracing`, accepted by `EmmettInstrumentation` and the event store's setup.

Answer (2026-12-07): "The create span switch: you approved that a switch exists (Q34), but not its name or where it's set. - so where is is it set? and what's create span swtich?"

Answer (2026-12-07): "5. Ok, fine by me, but messageCreateTracing this name is terrible, and I don't see how messageCreate name relates to that."

Answer (2026-12-07): "5. appendTracing: 'perMessage' | 'appendOnly' - thihs is also totally unclear on what do you mean."

Answer (2026-12-07): "5.Could you just name it based on what it is? And stop making made up vague names?"

Answer (2026-12-07): "5. Fine"

Answer (2026-12-07): "I'm not even sure if we need this switch, do you know anyone that has it?" and "17. I meant switch for not having spans per appended message, not attribute target."

Answer (2026-12-07): "17. keep it"

Status: decided. `spanPerAppendedMessage: boolean`, default `true`, as OpenTelemetry recommends and Axon has.

## Q70 (spec r14) PostgreSQL partitions

Context: a processor's `partition` says where its checkpoint is stored. The message source's `partition` is ignored when reading batches, which always read the default partition. Recommendation: `messaging.destination.partition.id` is the partition the messages were read from.

Answer (2026-12-07): "the processor's checkpoint partition and the partition it reads from are different values. - what do you mean?"

Answer (2026-12-07): "6.but reading batches ignores it and always reads the default partition - it shouldn't ignore it and it should read it already. It's just alway default for now. messaging.destination.partition.id is the partition the messages were read from, because OpenTelemetry defines it as the partition messages are "sent to or received from". T - ok"

Status: decided. The destination partition is the partition the messages were read from. Reading batches must use the message source's partition.

## Q71 (spec r14) Decide span names in `CommandHandler`

Context: recommendation: an array `commandType` of the same length pairs by position; a single string names every step; otherwise the function's name; otherwise `unnamed`.

Answer (2026-12-07): "Decide span names when the handler count and the command types don't line up. - what do you mean?"

Answer (2026-12-07): "7. ok"

Status: decided.

## Q72 (spec r14) Status on consumer duration metrics

Context: `emmett.consumer.poll.duration` and `emmett.consumer.deliver.duration` have no status. Recommendation: `emmett.consumer.poll.status` and `emmett.consumer.deliver.status`, plus `error.type` on failure. "Cost: one label with two values."

Answer (2026-12-07): "Consumer metrics without a status attribute. - what do you mean?"

Answer (2026-12-07): "8.ok, but what do you mean by "one label with two values"?"

Answer (2026-12-07): "8. So the cost is at most double the series for those two metrics, and usually much less. - wot?"

Answer (2026-12-07): "8. Is it how other do this?"

Answer (2026-12-07): "8. Then why did you suggesting it?"

Answer (2026-12-07): "8. Then wtf you added status convention?! And what removing them would be?!"

Answer (2026-12-07): "1. Then fix it and dashboard. I don't care if it's breaking or not, this is the time to settle such stuff. Check for similar issues."

Answer (2026-12-07): "1. ok, fix them also."

Status: decided, reversing the "success or failure" part of Q24 with Oskar's approval. Every `*.status` attribute and metric label is removed (command, stream read, append and aggregate, processor, workflow); a failure is span status Error with `error.type`, and `error.type` on the metric. The consumer metrics get only `error.type`. The sample dashboards are updated. Also fixed: the `emmett.consumer.read` span covers the read and `emmett.consumer.read.duration` is removed; `emmett.scope.type` is removed.

## Q73 (spec r14) New public names

Context: the create span `emmett.stream.message.append {type}`, and `messaging.operation.name` as the last segment of the Emmett span name (`poll`, `handle`, `append`).

Answer (2026-12-07): "9. fine with both."

Status: decided.

## Q74 (spec r14) When `messageAttributes` throws

Context: recommendation: log a warning and carry on.

Answer (2026-12-07): "10. fine, span record shouldn't stop regular processing."

Status: decided.

## Q75 (spec r14) Options on `appendToStream`

Context: the field list and the callback in the store's setup, per-call `observability.attributes` on each `appendToStream`, as for command handlers.

Answer (2026-12-07): "11. ok"

Status: decided.

## Q76 (spec r14) Correlation id on the message span

Context: Almanac generates a correlation id when none is inherited, so criterion 8.2 can't pass. Recommendation: record the ids only on spans that handle or append messages, including generated ones, and change 8.2.

Answer (2026-12-07): "12. . So the span of a message that arrived without one would still carry a generated id, and criterion 8.2 can't pass. - I don't understand"

Answer (2026-12-07): "12. I recommend the span shows the made-up id, and 8.2 changes to: the message span's correlation id equals the one on the messages the reactor appends. - what do you mean by made up? It's not made up, it's defined where it can be defined. Why do you call it made up?"

Answer (2026-12-07): "12. Then if the condition is made up then drop it and make real."

Status: decided. Criterion 8.2 is replaced by one that checks real behaviour: the message span's correlation id is the one on the messages the reactor appends.

## Q77 (spec r14) Span status OK or Unset

Context: Almanac sets OK on every successful span. OpenTelemetry says instrumentation libraries should not set OK. Recommendation: leave successful spans Unset.

Answer (2026-12-07): "13. ok, but why do we have unset spans?"

Answer (2026-12-07): "13/ O asked you to check why do we even need unset, and if that means we're not setting where we should set it."

Answer (2026-12-07): "13. Dude, I understand isn't a gap, I asked you to double check where to set and not apply blindly."

Answer (2026-12-07): "13. if storeCheckpointResult.success is false, we should handle error, but we don't do it now, so add todo there."

Answer (2026-12-07): "13. ok"

Status: decided. Unset on success. Error with `error.type` where a failure doesn't throw: a handler `stop({ error })`, a batch that stops on an error (and its deliver span and status metric), a failed consumer read. A failed checkpoint store gets a TODO.

## Q78 (spec r14) Body size with a field list

Context: recommendation: `true` gives every message the body size; a field list gives it only to the listed types, measured on their whole data.

Answer (2026-12-07): "14. And how would you measure it for json?"

Answer (2026-12-07): "14. Anyone seriously doing it? This measuring by the number of letters is not precise on the serialised size, and definitely I don't want to serialize somehing to bytes or any redundant IO just to calculate vague size."

Answer (2026-12-07): "14. ok"

Status: decided, reversing the body size part of Q38 with Oskar's approval: `messaging.message.body.size` is not set on store-based spans, because Emmett never holds the serialised bytes. It stays for the forwarder send span, where the broker client has them.

## Q79 (spec r14) `standardNamespaces` under the stricter name check

Context: recommendation: a name inside any standard namespace passes only if Almanac defines it or the author lists it in `externalNames`.

Answer (2026-12-07): "15. What do you mean?"

Answer (2026-12-07): "15. You're making it up from memory and bs me, don't you?"

Answer (2026-12-07): "15. What do you MEAN?! DUDE!"

Answer (2026-12-07): "15. If you lock to expected then how did you check something that's not accepted?"

Answer (2026-12-07): "15. SO why do we need it? what's the use?"

Answer (2026-12-07): "15. I meant not in tests, but alamanc api, but if it helps, fine."

Status: decided. The stricter check stays.

## Q80 (spec r14) Lag before the first stored checkpoint

Context: recommendation: measure lag from the processor's current position, not its last stored checkpoint.

Answer (2026-12-07): "16.I don't understand why from current, how would it show lag?"

Answer (2026-12-07): "16. And  how you calculate it if the last position is changing on append?"

Answer (2026-12-07): "16. Do like eventuous"

Status: decided. As Eventuous: an observable gauge of the gap between the last processed message and the store's last position, measured when metrics are collected.

## Q81 (spec r14) Handler attributes and the batch span

Context: after the trace fix, `setAttributes` in `eachMessage` with the default target would also write to the batch span. Recommendation: keep today's behaviour.

Answer (2026-12-07): "17. Btw. did you evaluate all of that (and the whole changes to tattributes) to our switch to record on the span or in the wide events? I don'tu nderstand what's you recommendation here."

Answer (2026-12-07): "17. A rule: values about one of many children (one step, one appended message, one handled message) always go on that child's own span, whatever the switch says. - why? I don't think that's aligned with wide events idea."

Answer (2026-12-07): "17. Dude, wtf, previously you claimed that all will get now that top will get. Dude, we have switch for that. I don't understand what are you trying to say here"

Answer (2026-12-07): "17. emmett.command.type = ['AddItem', 'Confirm', 'Pay']. - we agreed that we will have span per decide so command, didn't we? Yes, as said, we should do what we did for inline projections. I'm not even sure if we need this switch, do you know anyone that has it?"

Answer (2026-12-07): "17. I meant switch for not having spans per appended message, not attribute target."

Answer (2026-12-07): "Attributetarget stays"

Answer (2026-12-07): "the command span's type when one call handles several commands. I recommended a type only when there's one command, and you haven't answered that yet. - what does it mean?!"

Answer (2026-12-07): "The command span's type, plainly: - does it need command.type?"

Answer (2026-12-07): "How others are doing it?"

Answer (2026-12-07): "ok", then "but how would measurements will go on that", "or filtering?"

Answer (2026-12-07): "So the rule for users is to filter and measure by command type on the decide span, which always works, and to use the command span for the whole call. - but this is bs as decide span is only about the business logic"

Answer (2026-12-07): "ok"

Status: decided. A child's identity is passed when its span starts, as inline projections do. `attributeTarget` stays. The command span keeps `emmett.command.type` as today: a string for one command, an array for several, because only the command span covers the whole call. The duration metric has the type label only for one command.

## Q82 (spec r14) A `parent` passed in `links` mode

Context: recommendation: an explicit `parent` is always a real parent; Emmett passes creation contexts as `links`.

Answer (2026-12-07): "18. ok"

Status: decided.

## Q83 (spec r14) When failures are logged

Context: recommendation: keep today's rules. An operation logs its failure unless it runs inside a scope its caller passed in; the processor message span logs handler failures.

Answer (2026-12-07): "19ok"

Status: decided.

## Q84 (spec r15) The six open decisions of spec r14

Context: spec r14 listed six points that rested only on my recommendation, and I recommended yes to all: `emmett.command.result` as the name, with the five values the code returns; removing the attribute `emmett.processor.lag`; reusing `emmett.command.event.count` and `event.types` on the decide span; the decide span covering the decision middleware; a decide span per retry attempt; the closest setup winning, with the store's setup for create spans recorded while a handler appends. I also asked whether to run the re-review afterwards.

Answer (2026-12-07): "ok"

Status: decided, all six as recommended. The re-review runs on spec r15.

## Q85 (spec r16) Lag of a processor without a checkpoint store

Context: the spec now measures lag as Eventuous does: store tail minus the last stored checkpoint, 0 before the first store. A processor created without a checkpoint store never stores a checkpoint, so its lag would be the whole store forever. Recommendation: record no lag for it, as for EventStoreDB `$all` and MongoDB (Q44).

Answer (2026-12-07): "I don't understand"

Answer (2026-12-07): "1. Dude, isn't the lag metric calculated on demand in eventuous? So reading those positions?"

Status: decided. Eventuous reads the tail on demand and subtracts the highest acknowledged position, kept in memory and written before the checkpoint store is called (`CheckpointCommitHandler.cs:71-78`). So lag uses the last handled position, which every processor has, with or without a checkpoint store. The question goes away.

## Q86 (spec r16) Which spans carry the correlation and causation ids

Context: Almanac generates the ids when none is inherited, so "every scope span carries them" puts them on lifecycle spans too. Recommendation: only spans that handle or append messages, as Wolverine and Eventuous do.

Answer (2026-12-07): "We discussed that already so what's still unclear"

Status: decided in Q76 ("It's not made up, it's defined where it can be defined"). Every scope span carries the ids from its context, generated ones included. The rule stays as in r15.

## Q87 (spec r16) The Almanac call that marks a span failed without throwing

Context: Q77 decided Almanac lets code mark its span failed without throwing. I asked for its name and place.

Answer (2026-12-07): "I don't understand"

Answer (2026-12-07): "2. what others do?!"

Context: OpenTelemetry names the span call `SetStatus` (spec_trace_api.md:599) and records the exception separately. Eventuous uses one call, `SetActivityStatus(ActivityStatus.Error(exception))`, also for a failed result (CommandServiceActivity.cs:32). Wolverine calls `RecordException`. Recommendation: `scope.setStatus({ code: 'error', error })`, the name from OpenTelemetry, the shape from Eventuous.

Answer (2026-12-07): "ok"

Status: decided. `ObservabilityScope.setStatus({ code: 'error', error })`.

## Q88 (spec r17) Lag of a restarted processor before its first message

Context: a processor restarts at stored checkpoint 10 in a store at 14. Eventuous shows 14 until the first handled message, because it keeps the position only in memory. Emmett reads the stored checkpoint at start, so it could show 4. Recommendation: the resumed position.

Answer (2026-12-07): "I don't understand what's your conclusion, I thouhgt you wanted to drop it"

Answer (2026-12-07): "ok" (to: the restarted processor shows 4, counting from the saved position Emmett reads at start; a new processor with nothing saved still shows the whole store)

Status: decided. A restarted processor counts from the checkpoint it resumed from.

## Q89 (spec r17) Which span `setStatus` marks

Context: under the default `both` target, `setAttributes` on a child scope also writes to the main span. Options: `setStatus` marks the current span only, or it follows `attributeTarget`. `ActiveSpan` gets a required `setStatus`, implemented by every built-in tracer; only `'error'` is accepted.

Answer (2026-12-07): "Follow attributeTarget"

Status: decided. `setStatus` follows `attributeTarget`, as `setAttributes` does, and takes the same `target` option.

## Q90 (plan r1) Plan steps and the criteria groups

Context: the plan skill forbids splitting a criteria group across steps and limits a step to one area, but several spec groups spanned many areas. Recommendation: regroup the criteria by area in spec r18, keeping each criterion's text and its old number in brackets.

Answer (2026-12-07): "I'd like to also merge as much steps as you can."

Status: decided. Spec r18 groups the criteria into ten areas, one per plan step: Almanac; Emmett names, status and logs; processors and consumers; command decisions; create spans and message payloads; PostgreSQL; SQLite; MongoDB; EventStoreDB; the telemetry naming document. The four criteria that named several stores are split per store with the same values.

## Q91 (plan r1) A failing source and the poll duration

Context: criterion 2.27 expects `emmett.consumer.poll.duration` with `error.type` when the message source throws, but today the poll timer starts only after the source returns a batch, so a throwing source records no poll at all; the failure is on the read span (3.30). Options: drop the poll half of 2.27, or move the poll timer to include fetching.

Answer (2026-12-07): "wot?"

Answer (2026-12-07): "1/ what is poll timer?"

Answer (2026-12-07): "Drop the "source throws" half of 2.27. I recommend this: - why the 2nd option looks more correct to me?"

Context: OpenTelemetry defines receive as "One or more messages are requested by a consumer" (messaging-spans.md:237), and `messaging.client.operation.duration` "SHOULD NOT be used to report processing duration" (messaging-metrics.md:68). Today Emmett's poll times handing the batch to the processors, which is processing. Recommendation: the poll span and duration cover one fetch from the store, recorded in the polling message source around `readBatch`; deliver spans no longer nest under it; `emmett.consumer.poll.wait.duration` moves to the deliver span; subscription sources have no poll span.

Answer (2026-12-07): "ok"

Status: decided. 2.27 stays as written.

## Q92 (plan r1) How a message source says whether lag can be measured

Context: lag needs the number of messages between two checkpoints, which `$all` and MongoDB checkpoints can't give. Options: the source provides an optional count function, or a flag with numeric parsing in the core consumer.

Answer (2026-12-07): "wot?"

Answer (2026-12-07): "2. ok, recommended for now"

Status: decided. Each message source can provide an optional function that returns how many messages lie between two of its checkpoints. PostgreSQL, SQLite, in-memory and EventStoreDB single-stream sources provide it; EventStoreDB `$all` and MongoDB sources don't, so they record no lag. ("for now": it can change later.)

## Q93 (plan r2) Deliver spans when poll tracing is off

Context: today each deliver span is a child of the poll span, so with `pollTracing: 'off'`, the default, there are no deliver spans (`consumerCollector.ts:134-158`). Under Q91 the poll covers only the fetch, so the deliver span needs its own rule. Options: follow `pollTracing` (a root deliver span with `active` or `verbose`, none with `off`), or record it in every mode. The batch span already covers the handling and is always on; the deliver duration metric is recorded in every mode.

Answer (2026-12-07): "Follow pollTracing (Recommended)"

Status: decided. With `pollTracing` `active` or `verbose`, each delivery gets a root deliver span; with `off`, none, as today. `emmett.consumer.deliver.duration` is recorded in every mode.

## Q94 (plan r3) Merging the driver steps

Context: plan r3 had 10 steps. Recommendation: merge SQLite, MongoDB, EventStoreDB and the telemetry naming document (steps 7 to 10, 17 criteria) into one step, because the stores follow one pattern and the document needs all of them; keep PostgreSQL (21 criteria) and steps 1 to 5 apart.

Answer (2026-12-07): "but cannot we zip some of steps? Thoughts?"

Answer (2026-12-07): "ok"

Status: decided. Plan r4 has 7 steps; step 7 covers criteria groups 7 to 10.

## Q95 (step 1) The id prefix on Emmett spans under a caller's scope

Context: a child scope inherits its parent's prefix (`scope.ts:170`, `:232`), so an Emmett span started under a user's scope (2.44) writes `almanac.message.correlation_id` or the user's prefix. Options: scope options get a per-call prefix and Emmett passes `emmett`, or the caller's prefix wins.

Answer (2026-12-08): "Emmett spans use emmett (Recommended)"

Status: decided. Almanac's scope options take a per-call prefix; Emmett passes `emmett` when it starts a span under a caller's scope, so every Emmett span carries `emmett.` names.

## Q96 (step 1) The error code name on failed spans

Context: Almanac's OpenTelemetry tracer writes the hard-coded `almanac.error.code` for a thrown error with a string `code` (`otelTracer.ts:112-121`); 1.13 extends it to `setStatus` and the Pino and console tracers, so failed Emmett spans carry an `almanac.` name. OpenTelemetry recommends a domain-specific attribute next to `error.type` (`research/raw/otel/messaging_messaging-metrics.md:108-111`). Options: `{prefix}.error.code`, keep `almanac.error.code`, or drop it.

Answer (2026-12-08): "{prefix}.error.code (Recommended)"

Status: decided. The error code is written as `{prefix}.error.code`: `emmett.error.code` on Emmett spans, `almanac.error.code` with the default prefix.

## Q97 (step 1) Where the in-memory OpenTelemetry test helper lives

Context: step 1 put `inMemoryOtelTracing` in `otelTesting.ts`, which the `otel` and `otel-node` entries re-export, so importing them loads `@opentelemetry/sdk-trace` and `@opentelemetry/context-async-hooks`. Node apps with `@opentelemetry/sdk-node` already have both; pnpm or Yarn PnP installs and non-Node runtimes may not. Options: a separate `otel-testing` entry, or keep it with an optional peer dependency.

Answer (2026-12-08): "What is in-memory otel test helper? Why can't it go to otel entry?"

Answer (2026-12-08): "Why does it need AsyncLocalStorageContextManager from @opentelemetry/context-async-hooks, which uses Node's async_hooks. And will that force user to add this package?"

Answer (2026-12-08): "won't typical imports cover that?"

Answer (2026-12-08): "ok"

Answer (2026-12-08): "I mean, no, I don't think we should have otel-testing, if what people install cover that then just use regular otel"

Status: decided. The helper stays in the regular `otel` entry with `otelAssertions`, and Almanac declares `@opentelemetry/context-async-hooks` as an optional peer dependency, because apps that set up OpenTelemetry install `@opentelemetry/sdk-node`, which brings `sdk-trace` and `context-async-hooks`.

## Q98 (step 2) The poll span in `active` mode

Context: the spec says the poll span covers one fetch, and a failed fetch ends it with status Error. `active` records no span for an empty fetch. Almanac can't drop a span after it starts, so the step 2 build recorded the `active` span after the fetch, not covering it, and a failed fetch got no span. OpenTelemetry's Java Kafka and SQS consumers time the call, skip empty results and record the receive span afterwards with the call's real start (`research/raw/otel/java_kafka_KafkaConsumerInstrumentation.java`, `java_awssdk2_SqsImpl.java`). Axon and Eventuous have no fetch span; Marten loads a page only when its high water mark shows new events (`research/raw/marten/`). Proposal: keep the same wrapping `startScope` usage as elsewhere and give Almanac's scope options a `recordIf` check on the result. With it, the scope takes a reading from Almanac's `Clock` at start, collects attributes and status without a span, and at the end records the span with that start time only if the check passes or the function threw. The start time stays inside Almanac. A scope with the check can't have child spans while it runs, so its child scopes become roots.

Answer (2026-12-08): "Wha'ts solving the root cause? the recommended way sounds to me bolted hack, am I wrong?"

Answer (2026-12-08): "how others are doing it?"

Answer (2026-12-08): "What about axon, eventuos marten?"

Answer (2026-12-08): "Ok, so your proposal, what would it look like in practice? The change?"

Answer (2026-12-08): "are we still using new Date() and clock? didn't we agree to unify that? Also what will happen when we pass start time?"

Answer (2026-12-08): "also startScope(EmmettSpans.consumer.poll, fn, { propagation: 'links', startTime }); Why we don't have the real scope wrapping usage like in other places?"

Answer (2026-12-08): "1. ok 2. ok 3. ok"

Status: decided. The start time is read from Almanac's `Clock` (`performance.now()`), which OpenTelemetry JS accepts as a start time; no `new Date()`. `tracePoll` wraps the fetch in `startScope` in `verbose` and `active` alike; in `active` it passes `recordIf: (result) => result.messages.length > 0`. Almanac records the span after the function ends, with the start reading, when the check passes or the function threw; otherwise no span. The OpenTelemetry tracer passes the reading as the span's start time, the Pino and console tracers compute the duration from it, and the collecting tracer records it. Child scopes of such a scope are roots. There is no public `startTime` option.

## Q99 (step 2) Logs and links in a `recordIf` scope

Context: in a scope with `recordIf` there is no span while the function runs. The step 2 build held the scope's logs until the function ended, then wrote them on the span or without it, so a crash during the fetch lost them and every log was delayed. OpenTelemetry's Java agent takes a log's `trace_id` and `span_id` from the span current when the log is written, and writes it at once (`research/raw/otel/java_logger-mdc-instrumentation.md`); during Kafka's `poll()` no span is current (`java_kafka_KafkaConsumerInstrumentation.java:52-56`), so those logs carry the caller's ids or none. No library found holds logs until the span decision, though the search was not exhaustive.

Answer (2026-12-08): "I don't want to lose logs, but THAT'S WHY I ASKED YOU TO DO THE FNG research and stop bs me and swing like pendulum. Stop agreeing and start discussing with me, instead of making shit up"

Answer (2026-12-08): "Then write logs straight away, and support links"

Answer (2026-12-08): "didn't we settle and told you what to do?!"

Answer (2026-12-08): "and why do we have exception here?"

Answer (2026-12-08): "i don't understand, we discussed that hundreds of time"

Answer (2026-12-08): "and it's stil unsettled"

Status: decided. No log is lost. Every scope without a span, whether a `recordIf` scope, a scope the sampler skips or another no-trace scope, writes each log when it is written, without span ids: through the scope's `logger` if set, otherwise through its tracer's `log`. Almanac's `Tracer` gets `log`, which writes outside a span: the OpenTelemetry tracer through its `logger` option, the Pino tracer through Pino without `almanac.span.name`, the console tracer through its sink, the composite tracer through every inner tracer. Links added inside a `recordIf` function go on the span when it is recorded.

## Q100 (step 2) One clock for the `recordIf` start reading

Context: the step 2 build gave the scope its own `clock` option for the start reading, while the Pino, console and collecting tracers measure durations with their own clocks. With different clocks the span's duration comes out wrong.

Answer (2026-12-08): "I don't understand, we should use the same clock"

Answer (2026-12-08): "i gave you the answer already"

Status: decided. Almanac's `Tracer` tells the time with `now()`, and a `recordIf` scope takes its start reading from its tracer, so the tracer's clock is the only one. The scope has no `clock` option. The OpenTelemetry tracer and the no-op tracer use the system clock; the Pino, console and collecting tracers use their `clock` option; the composite tracer tells the time from its first tracer's clock and gives each inner tracer the start reading on that tracer's own clock, so inner tracers with different clocks all get the right duration.

## Q101 (step 3) Where the propagation mode is applied

Context: step 3 fixed two bugs: spans started inside another scope, and a `parent` passed explicitly, were turned into links by Almanac's OpenTelemetry tracer in every mode except `propagate`. The fix moved the choice between parent and link into Emmett's processor, so callers had to know the mode. On main, child scopes passed their own span as `parent` (since `dacd0460`) and inherited the mode (since `7559cc1b`), and the tracer turned the parent into a link also when no mode was set. Only the OpenTelemetry tracer applied the mode; the Pino, console and collecting tracers ignored it.

Answer (2026-12-08): "Which callers? Dude, the whole reason was that callers didn't need to remember to do it"

Answer (2026-12-08): "No dude, I want almanac to give propagation capability."

Answer (2026-12-08): "where it happens is emmett work"

Answer (2026-12-08): "I don't care what we reverse or not, I'm asking you to analyse how to do it differently without bringing back bug and asking all consumers to know what to pass."

Answer (2026-12-08): "Man, you can pass link, or it was possible to pass link, then it was clear if intention is to pass link not parent"

Answer (2026-12-08): "Because imho it means that parrent was wrongly passed not that this was the issue with logic. The intention was that parent is only passed in scenarios where we didn't have scope at all, so when we're starting or connecting trace."

Answer (2026-12-08): "all tracers should behave the same way"

Answer (2026-12-08): "message span (handling ShoppingCartConfirmed) shouldn't have parent to batch"

Answer (2026-12-08): "it should either link it or if there's propagation then to original trace that appended it"

Answer (2026-12-08): "this is how propagation work, doesn't it?" (on a batch of 10 messages giving 11 traces in `links` mode)

Answer (2026-12-08): "Commit what you have, change spec, plan and do the fix as agreed then"

Status: decided. `parent` is only for starting a trace or connecting it to another one. Almanac applies the mode once, in the scope, to the `parent` of a root scope, before any tracer is called: with `links` the parent becomes a link and the span starts a new trace; with `propagate` or no mode it stays the parent. A scope started inside another scope is always the child of that scope's span and never goes through the mode. Every tracer gets the same parent and links and records them the same way. The processor passes the message's trace context as `parent` and the batch span as a link, and doesn't read the mode: in `links` mode each message span starts its own trace and links to the batch span and to the trace that appended the message; with `propagate` it is a child of the span that appended the message and links to the batch span. One trace per message in `links` mode is how that mode works, not a problem. An explicit `observability.parent` follows the same rule.

## Q102 (step 4) The open points of step 4 and the workflow default

Context: step 4 left three choices without an answer: the message span's link to the batch span, a second link to the creation context with `propagate`, and the Pino field names. Applying the mode in the scope made the workflow handler's `links` default, there since `7559cc1b` with no stated reason, turn an explicit parent of a workflow's `handle` into a link. `ObservabilitySpec` also set `links` for all code under test (since `f537b69a`).

Answer (2026-12-08): "1. That's a good choice." (keep the batch link)

Answer (2026-12-08): "2. Such link wouldn't make sense, aye?" (no second creation link with `propagate`)

Answer (2026-12-08): "3. Check what's the pino convention here."

Answer (2026-12-08): "workflows default to 'links' - why?"

Answer (2026-12-08): "then wtf you did it? It should follow the same behaviour as all others."

Answer (2026-12-08): "I think that having different default would be weird. I see that workflows are self-contained, but this seems weird. We could allow overriding default on demand, but for all workflows? Thoughts?"

Answer (2026-12-08): "ok" (to removing the workflow default, with no separate setting for all workflows)

Answer (2026-12-08): "1. OK" (to removing the `ObservabilitySpec` default)

Status: decided. The message span keeps its link to the batch span in both modes. With `propagate` it has no link to its creation context. The Pino tracer keeps `trace_id` and `span_id` from OpenTelemetry's trace context in logs, and `parent_span_id` and `links` from OTLP's span fields; it doesn't write `trace_flags`. Workflow handlers have no default mode, like command handlers; only processors default to `links`. A workflow can still set the mode in its own options, and workflow processors set it for the workflows they run. `ObservabilitySpec` sets no mode.

## Q103 (step 4) A message without a trace context, and composite tracers

Context: the step 4 review found two problems. With `propagate`, a message without a trace context got the batch span as its parent on the real OpenTelemetry SDK, because the OpenTelemetry tracer puts a root span with no parent under the active span. And a composite of the OpenTelemetry and Pino tracers gave each tracer its own span, so Pino's ids didn't match the OpenTelemetry trace; OpenTelemetry can't take ids from outside (`Tracer.cjs:50`, `SpanOptions` has no id field).

Answer (2026-12-08): "Ok, then if there's nothing to propagate then it's fresh trace with no parent and link as any other propagate. What's the issue?"

Answer (2026-12-08): "Can't we pas root as parent when there's no trace contex in specific places? so somethin glike parent: taceContextOf(message) ?? ROOT_CONTET"

Answer (2026-12-08): "rootContext" (the name)

Answer (2026-12-08): "2. Why is it inconsistent? Composite should be isolated."

Answer (2026-12-08): "An explicit primary tracer.  -hack, I don't like it"

Answer (2026-12-08): "I don't want to magically try to find open telemetry tracer"

Answer (2026-12-08): "Ok, so my goal was to have option to have something like collector but in memory, so be able to send spans to otel, to duckdb tracer, etc. maybe we should have sinks, not composite?"

Answer (2026-12-08): "Then maybe we drop composites in general? Do we use them?"

Answer (2026-12-08): "then drop it, and we discuss sinks later."

Status: decided. A message with nothing to propagate starts a fresh trace with no parent and a link to the batch span, in every mode. Almanac exports `rootContext`, a parent that means "start a new trace"; the processor passes `traceContextOf(message) ?? rootContext`. `compositeTracer` and `compositeMeter` are removed; nothing used them. Sending spans to several places with one set of ids (sinks) is discussed in a brainstorm after this plan.


## Q104 (step 5) A per-call `commandType` on a `DeciderCommandHandler` call

Context: the second step 5 review found that `DeciderCommandHandler` spreads the call's options after its own command types (`handleCommandWithDecider.ts:99-100`), so `{ commandType: 'Cart' }` named both decide spans and both decide duration labels `Cart` instead of each command's type, and replaced the types on the command span too. The setup `commandType` was already ignored, because the decider always passes its own per call.

Answer (2026-12-08): "I think that decidercommandhandler shouldn't allow passing command type"

Answer (2026-12-08): "What's the value if we're passing commands"

Status: decided. `DeciderCommandHandler` takes no `commandType`, neither in its setup nor per call; the types always come from the commands. A call that passes one does not compile, and the decider's own types win at runtime.

## Q105 (step 6) Message data that cannot be serialised for payload attributes

Context: with `includeMessagePayloads` on, Emmett turns the data into span attributes through `JSONSerializer.serialize`, which throws on data it cannot serialise, such as circular data. The spec decided catch-and-warn only for a throwing `messageAttributes`. The in-memory store stores such data with payloads off; PostgreSQL sends the data as `jsonb[]`, so there the append fails on write anyway.

Answer (2026-12-09): "We shouldn't fail when we can't records span"

Status: decided. The operation goes on, the span gets no `emmett.message.data.*` attributes, and a warning is logged under `{span}.attributes.exception`.

## Q106 (step 6) How `DeciderCommandHandler` puts command fields on its decide spans

Context: step 6 added a public `HandleOptions.commands` so the decider could hand its commands to `CommandHandler`, which starts the decide span but sees only `(state) => events` functions. That let any `CommandHandler` caller pass commands unrelated to what its functions decide, against Q58. Options: give each step function the decide span through the unused decision context (`CommandMiddlewareContext` is `undefined`, called as `decision(state, undefined)`), so the decider sets the command's fields itself; a non-exported path that takes the commands; or no command fields on the decider's decide spans.

Answer (2026-12-09): "I don't see a reason why we should have commands and why would decider be passing such"

Answer (2026-12-09): "For DeciderCommandHandler 1st is the way we should go."

Status: decided for `DeciderCommandHandler`: each step function gets a context that sets attributes on its decide span, and the decider sets its command's fields there. `HandleOptions.commands` is removed. How `CommandHandler` itself gets command types is open.

## Q107 (step 6) Context and a command overload for both command handlers

Context: `CommandHandler` names each decide span from `commandType` strings paired by position, the handler's `name`, the function's name or `unnamed`, which works but breaks silently when the array length differs. Setting the type from inside the step would need a span rename, because the name is fixed at span start. Options discussed: a step object with its type, a context that sets the type, typed `commandType`, a tuple-typed array, failing on a wrong length, dropping the array, the type as an attribute only, recording the span afterwards, and an overload that takes the command.

Answer (2026-12-09): "c) could we have this as an overload?"

Answer (2026-12-09): "Ok, so what about adding context to both command handlers (decider and regular) Then adding overload from C and typing of command type (optional) Then DecideCommandHandler calls the new overload? Context could be still useful to set attributes by user, thoughts?"

Answer (2026-12-09): "so, commit and push what you have, then try to implement it and give me for a review, changes need to be backward compatible to main"

Answer (2026-12-09), after the review: "sounds good, move on"

Status: decided and approved after review. Step functions of both handlers get a context that sets attributes on their decide span: `(state, context)` for `CommandHandler`, `(command, state, context)` for `DeciderCommandHandler`'s `decide`. `CommandHandler`'s handle function gets an overload that takes one command or a list and a function `(command, state, context)` run once per command; each decide span takes its type from `command.type`, `includeMessagePayloads` and `messageAttributes` apply to the command, and the overload takes no `commandType`. `CommandHandler` takes an optional command type parameter that types `commandType`. `DeciderCommandHandler` calls the overload. Everything that compiles and runs on main keeps compiling and running the same, except `commandType` on `DeciderCommandHandler`, which Q104 removed.

## Q108 (step 7) Where processor spans get the table and partition, and which partition create spans report

Context: step 7 stopped before any code. The processor's batch and message spans start inside the processor, which never sees the message source: the consumer's `p.handle(messages, context)` (`consumers.ts:550`) is the only call into it. So the spans can't get the table and partition the spec says the source supplies. Separately, the schema function `appendToStream` accepts `partition` but doesn't pass it to `appentToStreamRaw` (`appendToStream.ts:275-284`). Options discussed: an optional field on the source plus a third argument to `handle`, a key in the handler context, a partition in each read message's metadata, setting the values in the consumer's setup, and keeping them on the consumer spans only. Other libraries take the partition from the receive, never from the stored message: the OpenTelemetry KafkaJS instrumentation from `payload.partition` (`research/raw/otel/js_kafkajs_instrumentation.ts:415-425`), Eventuous from its consume context's `PartitionId` (`research/raw/eventuous/TracingFilter.cs:41`), Wolverine by setting `Envelope.Destination` to the listener's address on receive (`research/raw/wolverine/Envelope.Internals.cs:326-333`).

Answer (2026-12-09): "destination is vague, also partitionid is not something we have in Emmett, we just use partition. Is destination partition so important? I think that what you suggest would be the hacking instead of fixing the root cause."

Answer (2026-12-09): "PostgresEventStore.appendToStream has no partition option. - stop telling that. I told you that it's using partition always, if it's not provided then default"

Answer (2026-12-09): "What would partition for processor mean? Partition it got messages or storing to?"

Answer (2026-12-09): "ok, then message metadata could get optional partition right? But then this would be useful for event store partitions, if we republish them in kafka, and we have kafka consumer with processors, then we shouldn't use it but kafka partition, right? Then shouldn't this be part only of consumers spans? THoughs? How other do it?"

Answer (2026-12-09): ": a processor span alone wouldn't show where its messages came from. - I think that currently they don't know it and it's by design, right? … wouldn't it be better pass it through processor context?"

Answer (2026-12-09): "I mean, we can ensure the partition in setup uses proper values depending on the source, right or not?"

Answer (2026-12-09): "Imho the source exposes them;, but I don't know consequences … so what do you suggest?"

Answer (2026-12-09): "in memory should also have default names as agreed, right? I think that what you wrote is sounds, thoughts?"

Answer (2026-12-09): "source leaves both fields empty. - why? We wrote the in memory source should have explicit name and partition emt:default"

Answer (2026-12-09): "Then it should be written, and yes, makes sense emt:in_memory sounds better to me"

Answer (2026-12-09), on giving the in-memory create spans the same `emt:in_memory` and `emt:default`: "yes, fine"

Answer (2026-12-09): "as long is how industry standard does it"

Answer (2026-12-09), asked "Wouldn't it be better to have source: {name, partition} or messageSource: {name, partiton} or similar?", then, on the proposal of one `messageSource` key typed inline as `Pick<MessageSource, 'name' | 'partition'>` with no separate type name: "ok"

Checked: OpenTelemetry defines `messaging.destination.partition.id` as the partition messages are "sent to or received from", and the KafkaJS instrumentation sets the topic and the known partition on both send and process (`research/raw/otel/js_kafkajs_instrumentation.ts:422`, `:703-707`, `:835`). Wolverine names in-process queues `local://{handler type}` (`research/raw/wolverine/migration.md:729`) and sets the destination from the listener address on every receive (`research/raw/wolverine/Envelope.Internals.cs:326-333`).

Status: decided.
- A create span reports the partition the append uses: the one passed in, or the default. The schema function `appendToStream` passes its `partition` on to `appentToStreamRaw`.
- `MessageSource` gets two optional fields, `name` (what it reads) and `partition`. PostgreSQL and SQLite: the `emt_messages` table with the schema when one is set, and the partition the source reads or the default. MongoDB with one collection: the collection. EventStoreDB: `$all` or the subscribed stream. In-memory: `emt:in_memory` and `emt:default`. A MongoDB source reading one collection per stream type leaves `name` empty.
- The consumer reads both fields from its source and puts them into the processor context it already passes to `handle`; the processor spans read them from there, and the poll span takes them from the source. Processors stay unaware of the source; handlers see both values in their context.
- The in-memory store's create spans get `emt:in_memory` and `emt:default` too.
- A processor's own `partition` option only places its checkpoint and goes into no span attribute (Q70).
- Both fields are optional, so custom sources written for main still compile and record no table or partition.
- Handlers find both values under one context key, `messageSource: { name, partition }`, typed inline as `Pick<MessageSource, 'name' | 'partition'>`.

## Q109 (step 7) Processor lag when a PostgreSQL store has several partitions

Context: `global_position` comes from one sequence shared by all partitions (`emmett-postgresql/src/eventStore/schema/tables.ts:45-49`), so subtracting a processor's checkpoint from the newest position counts other partitions' messages too. Marten (`research/raw/marten/marten_daemon.md:1257`) and Eventuous (`research/raw/eventuous/SubscriptionMetrics.cs:24-81`) report the same kind of position difference; Eventuous also reports lag in seconds and reads the store's end position at each metric collection; Kafka is exact because offsets are numbered within each partition. No store puts a message's creation time into recorded metadata (`emmett/src/typing/message.ts:96-105`); PostgreSQL and SQLite keep it in the `created` column but don't read it.

Answer (2026-12-09): "not acceptable, as eventually we'll have more partitions and we need to be prepared. What options do we have?"

Answer (2026-12-09): "how others are doing it?"

Answer (2026-12-09), asked whether lag should be a count of messages, a time in seconds, or both: "probably both"

Answer (2026-12-09): "so we don't  have timestamp in metadata already?"

Answer (2026-12-09), on the count query with an index and an optional creation time in recorded metadata: "ok, ensure that's assigned using clock so it's deterministic in tests"

Answer (2026-12-09): "Why do we need the migration? are you sure it's needed?"

Answer (2026-12-09): "the count gets slower - how much? Shouldn't partition be filtering exact table, why would we need it?"

Answer (2026-12-09): "i don't understand which index do you mean?"

Answer (2026-12-09), on a wall clock for the creation time: "We should have in emmett copy of almanac clock"

Answer (2026-12-09): "ok, so there's no issu, right?"

Answer (2026-12-09): "Then we should make task processor be like almana's, right?"

Answer (2026-12-09): "Dude, I just want to unify that, and not then have refactoring follow up. Can we get clock that's the same in alamanac and emmett?"

Answer (2026-12-09), on the proposal that Emmett drop its own clock and use Almanac's: "Dude, are you fng kidding me with Emmett droping down own clock? What did I tell you about having a copy and unified way?"

Answer (2026-12-09), on `emmett.processor.lag.time` (unit `s`) and `createdAt` in recorded metadata: "1. ok as long as it follows otel standards 2. why not timestamp? Check how other event stores name it"

Checked: OpenTelemetry reserves `.time` for passage of time summed across states, such as `system.cpu.time` (`research/raw/otel/naming.md:386-396`), and uses `.duration` on the gauge `vcs.change.duration`, unit `s`, for how long a change has been in a state ([CI/CD metrics](https://opentelemetry.io/docs/specs/semconv/cicd/cicd-metrics/)). Marten names the creation time `Timestamp` (`timestamp` column), Axon the event's timestamp (`research/raw/axon/axon5_metrics.html:464`), Eventuous `Timestamp` (`research/raw/eventuous/CheckpointCommitHandler.cs:165`), KurrentDB `created`, Message DB `time`.

Answer (2026-12-09), on `emmett.processor.lag.duration` and `timestamp`: "1. ok 2. yes, timestamp"

Status: decided.
- `emmett.processor.lag` stays a gauge in `{message}`. PostgreSQL and SQLite count it with a query when metrics are collected: the rows of the source's partition after the processor's last handled position, with the poll's conditions, `(transaction_id, global_position)` above that position and `transaction_id < pg_snapshot_xmin(pg_current_snapshot())` (for PostgreSQL), so it uses the existing `(transaction_id, global_position)` index and needs no migration. This reverses Q92's "without reading the store" for those two stores. The in-memory store and EventStoreDB single-stream sources keep subtracting positions, because their positions have no gaps.
- A second gauge, `emmett.processor.lag.duration`, unit `s`, attribute `emmett.processor.id`: the clock's now minus the `timestamp` of the last message the processor handled, or 0 when the count is 0.
- Recorded metadata gets an optional `timestamp: Date`, the message's creation time. PostgreSQL and SQLite read it from their `created` column; the stores set that column from their clock instead of the database default.
- Emmett keeps its own clock as a copy of Almanac's: a `Clock` type `{ now(): number }` and a `systemClock` default. Both packages' `systemClock.now()` return milliseconds since 1970, from Emmett's existing calculation (`emmett/src/taskProcessing/clock.ts`). The task processor, the PostgreSQL and SQLite stores and the processors take a `clock?` option, defaulting to `systemClock`. `unrefTimer` stays in Emmett as a helper next to the clock.

## Q110 (step 7) Lag gauge names under Q4, and where PostgreSQL gets the message timestamp

Context: `emmett.processor.lag` with `emmett.processor.lag.duration` breaks Q4 (a name is never also a namespace), enforced by `telemetryNamespaceViolations` (`almanac/src/naming/telemetryNaming.ts:110-115`). OpenTelemetry says names of values that go up and down use `.count`, not plurals (`research/raw/otel/naming.md:333-336`). Setting PostgreSQL's `created` from the store's clock needs a new append function version and a migration (`emmett-postgresql/src/eventStore/schema/appendToStream.ts:138-141`, `createFunctionIfDoesNotExist.ts`). Options: the time in message metadata; a new function version with a migration; keep the database `now()`; fake `now()` in tests.

Answer (2026-12-09), on `emmett.processor.lag.count` (`{message}`) and `emmett.processor.lag.duration` (`s`): "ok"

Answer (2026-12-09), on putting the time in the message metadata: "I think that we can pass timestamp in metadata, right defaulting to now? Is it safe? How others are doing it?"

Checked: Emmett's docs show users putting their own `timestamp: Date` in metadata (`src/docs/api-reference/event.md:120-136`, `src/docs/event-stores/mongodb.md:243`). Marten sets its `timestamp` column in the database by default, or from the application's `TimeProvider` in `QuickWithServerTimestamps`, and keeps an explicit `IEvent.Timestamp`; Message DB and KurrentDB set the time in the store.

Answer (2026-12-09), on "the store's clock by default, a passed-in `timestamp` kept, and `created` as the fallback on read": "yes"

Status: decided.

- Names: `emmett.processor.lag.count` (`{message}`) and `emmett.processor.lag.duration` (`s`). This replaces Q38's "keeps its name" for the lag gauge.
- On append, the store sets `timestamp` in each message's metadata from its clock, unless the message already has one; a passed-in value is kept, as 6.3 keeps a passed-in trace id. No append function change and no migration.
- On read, `timestamp` is the metadata value parsed into a `Date`; when it's missing or not a valid date, the `created` column is used.

## Q111 (step 7) Store the message time in `created`, as Marten and Axon do

Context: Q110 put the time in metadata with no migration. Marten (`QuickWithServerTimestamps`, its default since Marten 9) and Axon both write the application's time into a dedicated `timestamp` column, not into metadata. The package is `0.43.0-rc.3`, so 0.43.0 isn't released, and `emt_append_to_stream_v_0_43_0` belongs to it (`appendToStream.ts:35`, `migrations/0_43_0/index.ts`).

Answer (2026-12-09): "Then do it and do still fallback as created. And wtf did you bring 0.44.0 again?!"

Status: decided.

- The append procedure takes one timestamp per message and writes it to `created`; when a message's value is null, `created` keeps the database default `now()`.
- The store passes the metadata `timestamp` when the caller set one, or its clock's time otherwise.
- The read takes `timestamp` from `created`.
- The change goes into the 0.43.0 procedure and the 0.43.0 migrations, never 0.44.0. This replaces Q110's "no append function change and no migration".

## Q112 (step 7) The duration gauge reusing the count gauge's lag read

Context: in `consumerCollector.ts` `observeLag`, the count gauge's callback reads lag and saves it; the duration gauge's callback reuses that read, so it relies on meters calling callbacks in registration order, which a comment says. Eventuous does the same: its gap-count gauge saves each end of stream into a shared `streams` dictionary and its time gauge only reads that dictionary (`research/raw/eventuous/SubscriptionMetrics.cs:39-121`), with no comment or guard. Recommendation: keep the code, as Eventuous does, and keep the comment, because the order isn't visible in the code.

Answer (2026-12-09): "ok"

Status: decided. The code and its comment stay as they are.

## Q113 (step 7) A caller's `timestamp` that isn't a valid date, and rows that already have one in metadata

Context: the step 7 review (`reviews/20261209T165423_step7_review.md`, Step-1 and Step-2). Metadata is the caller's own record type, so a `timestamp` can be an ISO string (a message parsed from JSON) or garbage; the PostgreSQL append then throws `TypeError` from `toISOString()`, and the in-memory store keeps the string and breaks both lag gauges. Rows appended before the upgrade with a user `timestamp` in their jsonb metadata read back with `created`, because the read took `timestamp` from `created` only. Marten's `IEvent.Timestamp` is a `DateTimeOffset`, so its compiler rejects a bad value. Letting PostgreSQL cast the value doesn't fit: a bad cast aborts the append with Dumbo's `DataError`, PostgreSQL accepts words such as `'tomorrow'` and `'infinity'`, and the other stores have no such cast.

Answer (2026-12-09), on the read: "I read it as: the read takes the timestamp stored in metadata when there is one, and otherwise uses created. - correct."

Answer (2026-12-09), on the append, after first agreeing to throw `ValidationError` for a value that doesn't convert ("fine, but how would store throw that?") and asking why a caller would set it: "I mean, ok, validate it and fallback to clock"

Status: decided.

- On append, a caller's metadata `timestamp` is converted with one helper in Emmett core: a `Date`, an ISO 8601 string or epoch milliseconds that gives a valid date is kept; anything else, or no value, is replaced by the store's clock time. No error is thrown. Every store uses the same helper, in TypeScript, before any SQL runs, so PostgreSQL only gets a valid time.
- On read, `timestamp` is the metadata value when it converts to a valid date, otherwise `created`. This replaces Q111's "the read takes `timestamp` from `created`".

## Q114 (step 7) Which strings count as a timestamp

Context: the second step 7 review (`reviews/20261209T173239_step7_review.md`, Step-1). `toTimestamp` accepted any ISO-like string: one with no zone (`'2026-12-01T08:00:00'`) is read as the server's local time, so `created` depends on the machine's time zone; a date-only string is read as UTC midnight; a day that doesn't exist (`'2026-02-30T08:00:00Z'`) rolls over to 2 March instead of falling back. A number doesn't say whether it is seconds or milliseconds. `JSON.stringify` of a `Date` gives the exact `toISOString()` form, `2026-12-01T08:00:00.000Z`.

Answers (2026-12-09 and 2026-12-10), in order: "I don't think that we should accept strings without timezone, thoughts?"; "I think that either date or iso string"; "I'm not sure what does it mean? I'm saying that we should allow only standard tz format or date. Is it too restrictive?"; "2026-12-01T09:00:00+01:00 - i didn't say i want this"; "I'd say exact form, thoughts?"; "ok"

Status: decided.

- `toTimestamp` keeps a valid `Date`, or a string equal to its own `new Date(value).toISOString()`, the exact `YYYY-MM-DDTHH:mm:ss.sssZ` form. Everything else, including numbers, date-only strings, strings with no zone or with an offset, other fraction lengths and days that don't exist, gives the store's clock time on append and `created` on read. No error is thrown. This replaces Q113's "an ISO 8601 string or epoch milliseconds".

## Q115 (step 8) Stored (downcast) vs domain form on create spans

Context: the step 8 reviews (`reviews/20261210T115434_step8_review.md` Step-3, `reviews/20261210T122823_step8_review.md` Step-2). With `schema.versioning.downcast` and `includeMessagePayloads` or `messageAttributes`, PostgreSQL, SQLite, MongoDB and EventStoreDB built the create span from the stored (downcast) message, while `inMemoryEventStore` still built it from the domain (pre-downcast) message. Neither `spec.md` nor `qa.md` stated which form create spans describe.

Answers (2026-12-10): "i think that it should be the downcasted one, thoughts?"; "ok"

Status: decided.

- Create spans (`emmett.stream.message.append`) describe the stored (downcast) message across every store, including `inMemoryEventStore`, so the span name target, `emmett.message.id`, `messaging.message.id`, `emmett.message.data.*` and `messageAttributes` match what is persisted and what consumers read. Each store runs `downcast` once per appended message before recording the create span.
