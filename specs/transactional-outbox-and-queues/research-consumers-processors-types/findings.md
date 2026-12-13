# Emmett Consumers, Processors, Metadata & Hooks — Full Code Audit

Audit of full source files in `emmett`, `emmett-postgresql`, and `emmett-sqlite`.

## Files Read in Full

- `src/packages/emmett/src/typing/event.ts`
- `src/packages/emmett/src/typing/command.ts`
- `src/packages/emmett/src/typing/message.ts`
- `src/packages/emmett/src/typing/messageHandling.ts`
- `src/packages/emmett/src/consumers/consumers.ts`
- `src/packages/emmett/src/consumers/messageSources/messageSource.ts`
- `src/packages/emmett/src/consumers/messageSources/pollingMessageSource.ts`
- `src/packages/emmett/src/consumers/messageSources/subscriptionMessageSource.ts`
- `src/packages/emmett/src/processors/checkpoints.ts`
- `src/packages/emmett/src/processors/processors.ts`
- `src/packages/emmett/src/processors/inMemoryProcessors.ts`
- `src/packages/emmett/src/messageBus/index.ts`
- `src/packages/emmett-postgresql/src/eventStore/consumers/postgreSQLEventStoreConsumer.ts`
- `src/packages/emmett-postgresql/src/eventStore/consumers/postgreSQLProcessor.ts`
- `src/packages/emmett-postgresql/src/eventStore/consumers/messageSource/postgreSQLMessageSource.ts`
- `src/packages/emmett-postgresql/src/eventStore/schema/readMessagesBatch.ts`
- `src/packages/emmett-postgresql/src/eventStore/schema/appendToStream.ts`
- `src/packages/emmett-sqlite/src/eventStore/consumers/sqliteEventStoreConsumer.ts`
- `src/packages/emmett-sqlite/src/eventStore/consumers/sqliteProcessor.ts`
- `src/packages/emmett-sqlite/src/eventStore/consumers/messageSource/sqliteMessageSource.ts`
- `src/packages/emmett-sqlite/src/eventStore/consumers/sqliteCheckpointer.ts`
- `src/packages/emmett-sqlite/src/eventStore/schema/readMessagesBatch.ts`
- `src/packages/emmett-sqlite/src/eventStore/schema/appendToStream.ts`

## Key Concrete Facts

1. **`Message` & `RecordedMessage` (`typing/message.ts`, `typing/event.ts`, `typing/command.ts`)**:
   - `Message = Command | Event`.
   - `ReadEvent<E, M>` and `ReadEventMetadata*` in `event.ts` are type aliases for `RecordedMessage<E, M>` and `RecordedMessageMetadata*`.
   - `CommonRecordedMessageMetadata` currently requires `messageId`, `streamPosition: StreamPosition`, `streamName: string`, plus optional `checkpoint?: ProcessorCheckpoint | null`, `correlationId?`, `causationId?`, `traceId?`, `spanId?`, `timestamp?`.
   - `RecordedMessageMetadataWithGlobalPosition` adds `globalPosition: GlobalPosition` (`string`).
   - `AnyRecordedMessageMetadata = RecordedMessageMetadata<any>`, so every consumer/processor/source currently assumes `streamName` and `streamPosition` exist on `message.metadata`.
   - `partition` is NOT on `message.metadata`; it lives on `context.partition` and `context.messageSource` (`{ name?, partition? }`).

2. **Runtime metadata produced by `readMessagesBatch` and `appendToStream` (`onBeforeCommit`)**:
   - **PostgreSQL `readMessagesBatch`**: `{ ...userMetadata, messageId, streamName, streamPosition, globalPosition, checkpoint: globalPosition, timestamp }`, where `globalPosition = '000...txId:000...globalPos'`.
   - **SQLite `readMessagesBatch`**: same shape, where `globalPosition = bigIntProcessorCheckpoint(BigInt(row.global_position))`.
   - **PostgreSQL `appendToStream` -> `beforeCommitHook`**: passes `messagesToAppend: RecordedMessage[]` with `messageId`, `streamName`, `streamPosition`, `globalPosition`, tracing fields, and user metadata, plus `{ connection, transaction }`.
   - **SQLite `appendToStream` -> `onBeforeCommit`**: passes `messagesToAppend: RecordedMessage[]` with `messageId`, `streamName`, `streamPosition`, tracing fields, and user metadata, plus `{ connection, transaction }`. (`result.lastGlobalPosition` is already returned by `appendToStreamRaw` right before `onBeforeCommit` runs, so per-message `globalPosition` can be populated there too if needed.)

3. **Handler & Context Model (`typing/messageHandling.ts`, `processors/processors.ts`)**:
   - Handlers take `(message, context)` or `(messages, context)`.
   - `MessageHandlerContext<HandlerContext, Session>` puts infrastructure/runtime concerns in `context`: `observabilityScope`, `messageSource?: { name?, partition? }`, `session: { pool, connection, transaction, messageStore, connectionOptions }`, plus store-specific fields (`execute`, `partition`, `driverType`, `driver`, `migrationOptions`).
   - `SingleMessageHandlerResult = void | { type: 'ACK' } | { type: 'SKIP'; reason?: string } | { type: 'STOP'; reason?: string; error?: EmmettError }`.
   - `BatchMessageHandlerResult` mirrors this with `lastSuccessfulMessage`.

4. **How `consumer` / `MessageSource` / `reactor` / `projector` / `workflowProcessor` work today**:
   - Strictly offset/checkpoint-based: `MessageSource.read({ from: CurrentMessageProcessorPosition })` yields `RecordedMessage` + `MessageSourceCaughtUp`.
   - One consumer fans out each fetched batch to `N` registered processors in parallel (`Promise.allSettled`), each managing its own `Checkpointer` (`emt_processors`) and optional singleton `ProcessorLock` (PG only).
   - `postgreSQLProcessingScope` and `sqliteProcessingScope` wrap the entire `eachBatch` + `checkpointer.store` inside a single `pool.withTransaction` (rolling back if `MessageProcessor.result.isError(result)`).
   - `withScopedMessageStore` wraps `context.session.messageStore.appendToStream` in a Proxy to propagate `observabilityScope` automatically.
   - `inMemoryMessageBus` (`messageBus/index.ts`) provides `CommandSender.send`, `EventsPublisher.publish`, `MessageScheduler.schedule(msg, { afterInMs } | { at })`, `CommandProcessor.handle`, `EventSubscription.subscribe`, and `ScheduledMessageProcessor.dequeue` (currently pure in-memory, raw messages without context).
