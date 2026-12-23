import {
  append,
  composeMiddleware,
  resolveMiddleware,
  type MiddlewareOptions,
} from '../commandHandling/middleware';
import { EmmettError } from '../errors';
import {
  eventStoreSessionFactory,
  ExpectedVersionConflictError,
  isExpectedVersionConflictError,
  NO_CONCURRENCY_CHECK,
  STREAM_DOES_NOT_EXIST,
  type AppendStreamResultOfEventStore,
  type AppendToStreamOptions,
  type EventStore,
  type ExpectedStreamVersion,
  type ReadStreamOptions,
} from '../eventStore';
import {
  withOperationScope,
  type OperationObservabilityOptions,
} from '../observability';
import type {
  AnyCommand,
  AnyEvent,
  AnyRecordedMessageMetadata,
  Event,
  RecordedMessage,
} from '../typing';
import { asyncRetry, type AsyncRetryOptions } from '../resiliency';
import type { Clock, Scheduler } from '../utils';
import { DefaultMessageHandlerRetryOptions } from '../typing';
import {
  workflowCollector,
  workflowObservability,
  type WorkflowObservabilityConfig,
} from './observability';
import type {
  WorkflowEvent,
  WorkflowInputMessageMetadata,
  WorkflowMessageAction,
} from './workflow';
import type { WorkflowOptions } from './workflowProcessor';

// #region workflow-handler
export type WorkflowHandlerResult<
  Output extends AnyEvent | AnyCommand,
  Store extends EventStore,
> = AppendStreamResultOfEventStore<Store> & {
  messages: Output[];
  appendedMessages: Output[];
  /** @deprecated Use appendedMessages. */
  newMessages: Output[];
};

export type WorkflowHandleOptions<Store extends EventStore> = Parameters<
  Store['appendToStream']
>[2] & {
  expectedStreamVersion?: ExpectedStreamVersion;
  retry?: AsyncRetryOptions;
};

type WorkflowInternalState<State> = {
  userState: State;
  processedInputIds: Set<string>;
};

const emptyHandlerResult = <
  Output extends AnyEvent | AnyCommand,
  Store extends EventStore,
>(
  nextExpectedStreamVersion: bigint = 0n,
): WorkflowHandlerResult<Output, Store> =>
  ({
    messages: [] as Output[],
    appendedMessages: [] as Output[],
    newMessages: [] as Output[],
    createdNewStream: false,
    nextExpectedStreamVersion,
  }) as unknown as WorkflowHandlerResult<Output, Store>;

const createInputMetadata = (
  originalMessageId: string,
  action: Extract<WorkflowMessageAction, 'InitiatedBy' | 'Received'>,
): WorkflowInputMessageMetadata => ({
  originalMessageId,
  input: true,
  action,
});

const tagOutputMessage = <Output extends AnyEvent | AnyCommand>(
  msg: Output,
  action: Extract<WorkflowMessageAction, 'Sent' | 'Published' | 'Scheduled'>,
): Output => {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
  const existingMetadata =
    'metadata' in msg && msg.metadata ? msg.metadata : {};
  return {
    ...msg,
    metadata: {
      ...existingMetadata,
      action,
    },
  };
};

const originalMessageIdOf = (
  metadata: object | undefined,
): string | undefined =>
  metadata &&
  'originalMessageId' in metadata &&
  typeof metadata.originalMessageId === 'string'
    ? metadata.originalMessageId
    : undefined;

const messageIdOf = (metadata: object | undefined): string | undefined =>
  metadata && 'messageId' in metadata && typeof metadata.messageId === 'string'
    ? metadata.messageId
    : undefined;

const isInputStoredIn = (
  metadata: object | undefined,
  streamName: string,
): boolean =>
  metadata !== undefined &&
  'input' in metadata &&
  metadata.input === true &&
  'streamName' in metadata &&
  metadata.streamName === streamName;

const causationIdOf = (metadata: object | undefined): string | undefined =>
  metadata &&
  'causationId' in metadata &&
  typeof metadata.causationId === 'string'
    ? metadata.causationId
    : undefined;

const streamPositionOf = (metadata: object | undefined): bigint | undefined =>
  metadata &&
  'streamPosition' in metadata &&
  typeof metadata.streamPosition === 'bigint'
    ? metadata.streamPosition
    : undefined;

const isStoredBefore = (
  metadata: object | undefined,
  inputStreamPosition: bigint | undefined,
): boolean => {
  if (inputStreamPosition === undefined) return true;

  const streamPosition = streamPositionOf(metadata);

  return streamPosition !== undefined && streamPosition < inputStreamPosition;
};

const createWrappedInitialState = <State>(initialState: () => State) => {
  return (): WorkflowInternalState<State> => ({
    userState: initialState(),
    processedInputIds: new Set(),
  });
};

const createWrappedEvolve = <
  Input extends AnyEvent | AnyCommand,
  Output extends AnyEvent | AnyCommand,
  State,
>(
  evolve: (state: State, event: WorkflowEvent<Input | Output>) => State,
  workflowName: string,
  inputStreamPosition: bigint | undefined,
  useCausationIdForIdempotencyCheck: boolean,
) => {
  return (
    state: WorkflowInternalState<State>,
    event: WorkflowEvent<Input | Output>,
  ): WorkflowInternalState<State> => {
    const metadata = (event as Record<string, unknown>).metadata as
      Record<string, unknown> | undefined;
    const isInput = metadata?.input === true;
    const originalMessageId = isInput
      ? (originalMessageIdOf(metadata) ?? messageIdOf(metadata))
      : undefined;

    // Inputs stored from the one being processed onwards are still sitting in inbox
    const isWaitingInInbox =
      isInput && !isStoredBefore(metadata, inputStreamPosition);
    const isDuplicate =
      originalMessageId !== undefined &&
      state.processedInputIds.has(originalMessageId);

    if (isWaitingInInbox || isDuplicate) return state;

    const causationId =
      useCausationIdForIdempotencyCheck && !isInput
        ? causationIdOf(metadata)
        : undefined;
    const processedInputId = originalMessageId ?? causationId;

    // Strip workflow prefix from input event types
    const eventType = event.type as string;
    const eventForEvolve = eventType.startsWith(`${workflowName}:`)
      ? ({
          ...event,
          type: eventType.replace(`${workflowName}:`, ''),
        } as WorkflowEvent<Input | Output>)
      : event;

    return {
      userState: evolve(state.userState, eventForEvolve),
      processedInputIds:
        processedInputId !== undefined
          ? new Set(state.processedInputIds).add(processedInputId)
          : state.processedInputIds,
    };
  };
};

export const workflowStreamName = ({
  workflowName,
  workflowId,
}: {
  workflowName: string;
  workflowId: string;
}) => `emt:workflow:${workflowName}:${workflowId}`;

export type WorkflowHandlerOptions<
  Input extends AnyEvent | AnyCommand,
  State,
  Output extends AnyEvent | AnyCommand,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
  StoredMessage extends AnyEvent | AnyCommand = Output,
> = WorkflowOptions<
  Input,
  State,
  Output,
  MessageMetadataType,
  StoredMessage
> & {
  retry?: AsyncRetryOptions;
  /**
   * Clock for the `maxRetryTime` of the retries. Defaults to the system clock.
   */
  clock?: Clock;
  /**
   * Scheduler for the waits between retries. Defaults to `Scheduler.system`. Pass `Scheduler.fixed` in tests to move time explicitly.
   */
  scheduler?: Scheduler;
  observability?: WorkflowObservabilityConfig;
  middleware?: MiddlewareOptions<
    Input,
    State,
    Output,
    (
      input: Input | RecordedMessage<Input, MessageMetadataType>,
      context: {
        streamName: string;
        handleOptions: WorkflowHandleOptions<EventStore> | undefined;
      },
    ) => void | Promise<void>,
    <Store extends EventStore>(
      result: WorkflowHandlerResult<Output, Store>,
      context: {
        streamName: string;
        handleOptions: WorkflowHandleOptions<Store> | undefined;
      },
    ) => void | Promise<void>
  >;
};

export const WorkflowHandler =
  <
    Input extends AnyEvent | AnyCommand,
    State,
    Output extends AnyEvent | AnyCommand,
    MessageMetadataType extends AnyRecordedMessageMetadata =
      AnyRecordedMessageMetadata,
    StoredMessage extends AnyEvent | AnyCommand = Output,
  >(
    options: WorkflowHandlerOptions<
      Input,
      State,
      Output,
      MessageMetadataType,
      StoredMessage
    >,
  ) =>
  async <Store extends EventStore>(
    store: Store,
    message: Input | RecordedMessage<Input, MessageMetadataType>,
    handleOptions?: WorkflowHandleOptions<Store>,
  ): Promise<WorkflowHandlerResult<Output, Store>> => {
    const observability = workflowObservability(options);
    const collector = workflowCollector(observability);
    const workflowType = options.workflow.name;
    const inputType = (message as { type: string }).type;
    const workflowId = options.getWorkflowId(message);

    if (!workflowId) return emptyHandlerResult<Output, Store>();

    const streamName = options.mapWorkflowId
      ? options.mapWorkflowId(workflowId)
      : workflowStreamName({ workflowName: workflowType, workflowId });
    const sourceMetadata =
      'metadata' in message && message.metadata
        ? (message.metadata as Partial<MessageMetadataType>)
        : undefined;
    const inputMessageId =
      sourceMetadata?.messageId ??
      observability.contextGenerator.generateMessageId({
        streamName,
        message,
      });

    const correlationId =
      handleOptions?.observability?.context?.correlationId ??
      sourceMetadata?.correlationId;
    // The workflow's output events continue the triggering message's flow:
    // correlation comes from the input message (the scope generates one when
    // absent), causation is the input message itself, which is the message the
    // output reacts to. A caller can override either through the handle-options
    // context seed.
    const scopeOptions: OperationObservabilityOptions = {
      ...(handleOptions?.observability ?? {}),
      context: {
        correlationId,
        causationId:
          handleOptions?.observability?.context?.causationId ?? inputMessageId,
      },
    };
    const {
      decision: decisionMiddleware,
      beforeAll,
      afterAll,
    } = resolveMiddleware(options.middleware);

    await beforeAll?.(message, {
      streamName,
      handleOptions,
    });

    const result = await collector.startScope(
      { workflowId, workflowType, inputType, streamName, input: message },
      async (scope) =>
        asyncRetry(
          () =>
            eventStoreSessionFactory(store).withSession<
              WorkflowHandlerResult<Output, Store>
            >(async ({ eventStore }) => {
              const {
                workflow: { evolve, initialState, decide, name: workflowName },
                getWorkflowId,
              } = options;

              const messageWithMetadata: RecordedMessage<
                Input,
                MessageMetadataType
              > = {
                ...message,
                // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
                metadata: {
                  messageId: inputMessageId,
                  ...(message as RecordedMessage<Input, MessageMetadataType>)
                    .metadata,
                },
              } as RecordedMessage<Input, MessageMetadataType>;

              const workflowId = getWorkflowId(messageWithMetadata);

              if (!workflowId) {
                return emptyHandlerResult<Output, Store>();
              }

              const streamName = options.mapWorkflowId
                ? options.mapWorkflowId(workflowId)
                : workflowStreamName({ workflowName, workflowId });

              const messageType = messageWithMetadata.type as string;
              const hasWorkflowPrefix = messageType.startsWith(
                `${workflowName}:`,
              );
              const isStoredInput =
                hasWorkflowPrefix ||
                isInputStoredIn(sourceMetadata, streamName);

              // Separated inbox mode: store-only path (no prefix = external input)
              if (options.separateInputInboxFromProcessing && !isStoredInput) {
                const inputMetadata = createInputMetadata(
                  inputMessageId,
                  'InitiatedBy',
                );

                const inputToStore = {
                  type: `${workflowName}:${messageWithMetadata.type}`,
                  data: messageWithMetadata.data,
                  kind: messageWithMetadata.kind,
                  metadata: inputMetadata,
                } as StoredMessage;

                const appendResult = await eventStore.appendToStream(
                  streamName,
                  [inputToStore] as unknown as Event[],
                  {
                    ...(handleOptions as AppendToStreamOptions<
                      Event,
                      StoredMessage & Event
                    >),
                    expectedStreamVersion:
                      handleOptions?.expectedStreamVersion ??
                      NO_CONCURRENCY_CHECK,
                    observability: withOperationScope(
                      scope,
                      handleOptions?.observability,
                    ),
                  },
                );

                return {
                  ...appendResult,
                  messages: [] as Output[],
                  appendedMessages: [] as Output[],
                  newMessages: [] as Output[],
                } as unknown as WorkflowHandlerResult<Output, Store>;
              }

              // Wrap the evolve and initialState for idempotency tracking
              const wrappedInitialState =
                createWrappedInitialState(initialState);
              const inputStreamPosition = isStoredInput
                ? streamPositionOf(sourceMetadata)
                : undefined;
              const wrappedEvolve = createWrappedEvolve(
                evolve,
                workflowName,
                inputStreamPosition,
                options.useCausationIdForIdempotencyCheck ?? false,
              ) as (
                state: WorkflowInternalState<State>,
                event: WorkflowEvent<Input | Output>,
              ) => WorkflowInternalState<State>;

              // 1. Aggregate the stream
              const aggregationResult = await eventStore.aggregateStream<
                WorkflowInternalState<State>,
                WorkflowEvent<Input | Output>,
                StoredMessage & Event
              >(streamName, {
                evolve: wrappedEvolve,
                initialState: wrappedInitialState,
                observability: withOperationScope(scope),
                read: {
                  ...(handleOptions as ReadStreamOptions<
                    WorkflowEvent<Input | Output>,
                    StoredMessage & Event
                  >),
                  // expected stream version is passed to fail fast
                  // if stream is in the wrong state

                  expectedStreamVersion:
                    handleOptions?.expectedStreamVersion ??
                    NO_CONCURRENCY_CHECK,
                },
              });

              // 2. Use the aggregate state

              const { currentStreamVersion } = aggregationResult;

              collector.recordVersionBefore(scope, currentStreamVersion);

              const { userState: state, processedInputIds } =
                aggregationResult.state;

              // Idempotency: skip if this input was already processed

              const originalMessageId = isStoredInput
                ? (originalMessageIdOf(sourceMetadata) ?? inputMessageId)
                : inputMessageId;

              const isProcessed =
                processedInputIds.has(originalMessageId) ||
                processedInputIds.has(inputMessageId);

              if (isProcessed) {
                return emptyHandlerResult<Output, Store>(currentStreamVersion);
              }

              // 3. Run business logic
              // Strip workflow prefix from message type if present (for separated inbox processing)
              const messageForDecide = hasWorkflowPrefix
                ? ({
                    ...messageWithMetadata,
                    type: messageType.replace(`${workflowName}:`, ''),
                  } as Input)
                : (messageWithMetadata as Input);

              const decision = composeMiddleware<Input, State, Output>(
                (input, decisionState) => {
                  const result = decide(input, decisionState);
                  return Promise.resolve(
                    append(
                      (Array.isArray(result) ? result : [result]).filter(
                        (output): output is Output =>
                          output !== undefined && output !== null,
                      ),
                    ),
                  );
                },
                decisionMiddleware,
              );
              const handlingResult = await decision(messageForDecide, state);

              const inputMetadata = createInputMetadata(
                inputMessageId,
                aggregationResult.streamExists ? 'Received' : 'InitiatedBy',
              );

              const inputToStore = {
                type: `${workflowName}:${messageWithMetadata.type}`,
                data: messageWithMetadata.data,
                kind: messageWithMetadata.kind,
                metadata: inputMetadata,
              } as StoredMessage;

              const outputMessages = handlingResult.outputs.filter(
                (msg): msg is Output => msg !== undefined && msg !== null,
              );

              const appendedOutputMessages =
                handlingResult.type === 'APPEND' ||
                handlingResult.type === 'APPEND_AND_STOP'
                  ? outputMessages
                  : [];

              const inputTypes: string[] = [
                ...options.inputs.commands,
                ...options.inputs.events,
              ];
              const outputOfInputType = appendedOutputMessages.find((msg) =>
                inputTypes.some((type) => type === msg.type),
              );
              if (outputOfInputType) {
                throw new EmmettError(
                  `Workflow '${workflowName}' cannot output '${outputOfInputType.type}', because it is also one of its inputs. Give the output a type that says what the workflow decided.`,
                );
              }

              const outputCommandTypes = options.outputs?.commands ?? [];
              const taggedOutputMessages = appendedOutputMessages.map((msg) => {
                const action: WorkflowMessageAction =
                  outputCommandTypes.includes(msg.type as string)
                    ? 'Sent'
                    : 'Published';
                return tagOutputMessage(msg, action);
              });

              const messagesToAppend = isStoredInput
                ? [...taggedOutputMessages] // input already in stream
                : [inputToStore, ...taggedOutputMessages]; // normal: store input + outputs

              // If there are no messages to append, return early with current state
              if (messagesToAppend.length === 0) {
                return emptyHandlerResult<Output, Store>(currentStreamVersion);
              }

              // Either use:
              // - provided expected stream version,
              // - current stream version got from stream aggregation,
              // - or expect stream not to exists otherwise.

              const expectedStreamVersion: ExpectedStreamVersion =
                handleOptions?.expectedStreamVersion ??
                (aggregationResult.streamExists
                  ? currentStreamVersion
                  : STREAM_DOES_NOT_EXIST);

              // 4. Append result to the stream
              // correlation/causation propagate via the seeded workflow
              // scope; trace/span come from the append span itself.
              const appendResult = await eventStore
                .appendToStream(
                  streamName,
                  // TODO: Fix this cast
                  messagesToAppend as unknown as Event[],
                  {
                    ...(handleOptions as AppendToStreamOptions<
                      Event,
                      StoredMessage & Event
                    >),
                    expectedStreamVersion,
                    observability: withOperationScope(
                      scope,
                      handleOptions?.observability,
                    ),
                  },
                )
                .catch((error: unknown) => {
                  throw handleOptions?.expectedStreamVersion === undefined &&
                    isExpectedVersionConflictError(error)
                    ? new ExpectedVersionConflictError(
                        error.current,
                        expectedStreamVersion,
                        {
                          message: error.message,
                          code: error.code,
                          details: error.details,
                          cause: error,
                        },
                        true,
                      )
                    : error;
                });

              // 5. Return result with output messages only
              collector.recordVersionAfter(
                scope,
                appendResult.nextExpectedStreamVersion,
              );
              collector.recordOutputs(scope, outputMessages);
              return {
                ...appendResult,
                messages: outputMessages,
                appendedMessages: appendedOutputMessages,
                newMessages: appendedOutputMessages,
              } as unknown as WorkflowHandlerResult<Output, Store>;
            }),
          (handleOptions && 'retry' in handleOptions
            ? handleOptions.retry
            : options.retry) ?? DefaultMessageHandlerRetryOptions,
          { clock: options.clock, scheduler: options.scheduler },
        ),
      scopeOptions,
    );

    await afterAll?.(result, {
      streamName,
      handleOptions,
    });
    return result;
  };
// #endregion stream-handler
