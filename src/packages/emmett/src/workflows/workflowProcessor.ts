import type { ObservabilityScope } from '@event-driven-io/almanac';
import { EmmettError } from '../errors';
import type { AppendToStreamOptions, EventStore } from '../eventStore';
import type { MessageProcessor } from '../processors';
import {
  MessageProcessorType,
  type BaseMessageProcessorOptions,
} from '../processors';
import {
  createMessageProcessor,
  type MessageProcessorMode,
} from '../processors/processors';
import type {
  AnyCommand,
  AnyEvent,
  AnyRecordedMessageMetadata,
  CanHandle,
  MessageHandlerContext,
  Event,
  MessageTypeOf,
  RecordedMessage,
} from '../typing';
import { withOperationScope } from '../observability';
import { NoRetries } from '../resiliency';
import { WorkflowHandler, workflowStreamName } from './handleWorkflow';
import type { Workflow, WorkflowCommand, WorkflowEvent } from './workflow';

export type WorkflowOptions<
  Input extends AnyEvent | AnyCommand,
  State,
  Output extends AnyEvent | AnyCommand,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
  StoredMessage extends AnyEvent | AnyCommand = Output,
> = {
  workflow: Workflow<Input, State, Output>;
  getWorkflowId: (
    input: Input | RecordedMessage<Input, MessageMetadataType>,
  ) => string | null;
  mapWorkflowId?: (workflowId: string) => string;
  separateInputInboxFromProcessing?: boolean;
  useCausationIdForIdempotencyCheck?: boolean;
  inputs: {
    commands: CanHandle<WorkflowCommand<Input>>;
    events: CanHandle<WorkflowEvent<Input>>;
  };
  outputs: {
    commands: MessageTypeOf<WorkflowCommand<Output>>[];
    events: MessageTypeOf<WorkflowEvent<Output>>[];
  };
  schema?: {
    versioning?: {
      upcast?: (event: StoredMessage) => Input;
      downcast?: (event: Output) => StoredMessage;
    };
  };
};

/** Append what your workflow produces through `context.session.messageStore`. */
export type MessageStoreSession = {
  messageStore: EventStore;
};

export type WorkflowProcessorContext = MessageHandlerContext<
  Record<never, never>,
  MessageStoreSession
>;

export type WorkflowOutputHandlerResult<Input extends AnyEvent | AnyCommand> =
  | Promise<Input | Input[] | EmmettError | [] | void>
  | Input
  | Input[]
  | EmmettError
  | []
  | void;

export type SingleWorkflowOutputHandler<
  Input extends AnyEvent | AnyCommand,
  Output extends AnyEvent | AnyCommand,
  MessageMetaDataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
  HandlerContext extends WorkflowProcessorContext = WorkflowProcessorContext,
> = (
  message: Output | RecordedMessage<Output, MessageMetaDataType>,
  context: HandlerContext,
) => WorkflowOutputHandlerResult<Input>;

export type BatchWorkflowOutputHandler<
  Input extends AnyEvent | AnyCommand,
  Output extends AnyEvent | AnyCommand,
  MessageMetaDataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
  HandlerContext extends WorkflowProcessorContext = WorkflowProcessorContext,
> = (
  messages: RecordedMessage<Output, MessageMetaDataType>[],
  context: HandlerContext,
) => WorkflowOutputHandlerResult<Input>;

export type WorkflowOutputHandlerOptions<
  Input extends AnyEvent | AnyCommand,
  Output extends AnyEvent | AnyCommand,
  MessageMetaDataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
  HandlerContext extends WorkflowProcessorContext = WorkflowProcessorContext,
> =
  | {
      eachMessage: SingleWorkflowOutputHandler<
        Input,
        Output,
        MessageMetaDataType,
        HandlerContext
      >;
      eachBatch?: never;
    }
  | {
      eachMessage?: never;
      eachBatch: BatchWorkflowOutputHandler<
        Input,
        Output,
        MessageMetaDataType,
        HandlerContext
      >;
    };

export type WorkflowOutputHandlerDefinition<
  Input extends AnyEvent | AnyCommand,
  Output extends AnyEvent | AnyCommand,
  HandledOutput extends Output = Output,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
  HandlerContext extends WorkflowProcessorContext = WorkflowProcessorContext,
> = {
  canHandle: CanHandle<HandledOutput>;
} & WorkflowOutputHandlerOptions<
  Input,
  HandledOutput,
  MessageMetadataType,
  HandlerContext
>;

export const workflowOutputHandler = <
  Input extends AnyEvent | AnyCommand,
  Output extends AnyEvent | AnyCommand,
  HandledOutput extends Output = Output,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
  HandlerContext extends WorkflowProcessorContext = WorkflowProcessorContext,
>(
  handler: WorkflowOutputHandlerDefinition<
    Input,
    Output,
    HandledOutput,
    MessageMetadataType,
    HandlerContext
  >,
): WorkflowOutputHandlerDefinition<
  Input,
  Output,
  HandledOutput,
  MessageMetadataType,
  HandlerContext
> => handler;

export type WorkflowProcessorOptions<
  Input extends AnyEvent | AnyCommand,
  State,
  Output extends AnyEvent | AnyCommand,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
  HandlerContext extends WorkflowProcessorContext = WorkflowProcessorContext,
  StoredMessage extends AnyEvent | AnyCommand = Output,
  HandledOutput extends Output = Output,
> = Omit<
  BaseMessageProcessorOptions<
    Input | Output,
    MessageMetadataType,
    HandlerContext
  >,
  'type' | 'canHandle' | 'processorId'
> & { processorId?: string } & WorkflowOptions<
    Input,
    State,
    Output,
    MessageMetadataType,
    StoredMessage
  > & {
    outputHandler?: WorkflowOutputHandlerDefinition<
      Input,
      Output,
      HandledOutput,
      MessageMetadataType,
      HandlerContext
    >;
  };

export const getWorkflowId = (options: { workflowName: string }): string =>
  `emt:processor:workflow:${options.workflowName}`;

export const createWorkflowProcessor = <
  Input extends AnyEvent | AnyCommand,
  State,
  Output extends AnyEvent | AnyCommand,
  MetaDataType extends AnyRecordedMessageMetadata = AnyRecordedMessageMetadata,
  HandlerContext extends WorkflowProcessorContext = WorkflowProcessorContext,
  StoredMessage extends AnyEvent | AnyCommand = Output,
  HandledOutput extends Output = Output,
>(
  options: WorkflowProcessorOptions<
    Input,
    State,
    Output,
    MetaDataType,
    HandlerContext,
    StoredMessage,
    HandledOutput
  >,
  mode: MessageProcessorMode = 'offset',
): MessageProcessor<Input, MetaDataType, HandlerContext> => {
  const { workflow, retry, ...rest } = options;

  const inputs = [...options.inputs.commands, ...options.inputs.events];
  let canHandle = inputs;

  if (options.separateInputInboxFromProcessing)
    canHandle = [
      ...canHandle,
      ...options.inputs.commands.map((t) => `${workflow.name}:${t}`),
      ...options.inputs.events.map((t) => `${workflow.name}:${t}`),
    ];

  if (options.outputHandler)
    canHandle = [...canHandle, ...options.outputHandler.canHandle];

  const handle = WorkflowHandler({ ...rest, workflow, retry: NoRetries });

  return createMessageProcessor<Input | Output, MetaDataType, HandlerContext>(
    {
      ...rest,
      retry,
      processorId:
        options.processorId ?? getWorkflowId({ workflowName: workflow.name }),
      canHandle,
      type: MessageProcessorType.PROJECTOR,
      eachMessage: async (
        message: RecordedMessage<Input | Output, MetaDataType>,
        context: HandlerContext,
      ) => {
        const messageType = message.type as string;
        const metadata = message.metadata as
          Record<string, unknown> | undefined;
        const isInput = metadata?.input === true;

        if (isInput || inputs.includes(messageType)) {
          const result = await handle(
            context.session.messageStore,
            message as RecordedMessage<Input, MetaDataType>,
            {
              observability: withOperationScope(context.observabilityScope),
            },
          );

          if (options.stopAfter && result.newMessages.length > 0) {
            for (const outputMessage of result.newMessages) {
              if (
                options.stopAfter(
                  outputMessage as RecordedMessage<Output, MetaDataType>,
                )
              ) {
                return { type: 'STOP', reason: 'Stop condition reached' };
              }
            }
          }

          return;
        }

        if (options.outputHandler?.canHandle.includes(messageType) === true) {
          const recordedMessage = message as RecordedMessage<
            HandledOutput,
            MetaDataType
          >;
          const handledOutputMessages = options.outputHandler.eachBatch
            ? await options.outputHandler.eachBatch([recordedMessage], context)
            : await options.outputHandler.eachMessage(recordedMessage, context);

          if (handledOutputMessages instanceof EmmettError) {
            return {
              type: 'STOP',
              reason: 'Routing error',
              error: handledOutputMessages,
            };
          }

          const messagesToAppend = Array.isArray(handledOutputMessages)
            ? handledOutputMessages
            : handledOutputMessages
              ? [handledOutputMessages]
              : [];

          if (messagesToAppend.length === 0) {
            return;
          }

          const workflowId = options.getWorkflowId(
            message as RecordedMessage<Input, MetaDataType>,
          );

          if (!workflowId) return;

          const streamName = options.mapWorkflowId
            ? options.mapWorkflowId(workflowId)
            : workflowStreamName({
                workflowName: workflow.name,
                workflowId,
              });

          const inputTaggedMessages = messagesToAppend.map((msg) => ({
            ...(msg as Record<string, unknown>),
            metadata: {
              ...(msg as { metadata?: Record<string, unknown> }).metadata,
              input: true,
            },
          }));

          await context.session.messageStore.appendToStream(
            streamName,
            inputTaggedMessages as unknown as Event[],
            appendOptionsFromHandledOutput(
              recordedMessage,
              context.observabilityScope,
            ),
          );

          return;
        }

        return;
      },
    },
    mode,
  );
};

export const workflowProcessor = <
  Input extends AnyEvent | AnyCommand,
  State,
  Output extends AnyEvent | AnyCommand,
  MetaDataType extends AnyRecordedMessageMetadata = AnyRecordedMessageMetadata,
  HandlerContext extends WorkflowProcessorContext = WorkflowProcessorContext,
  StoredMessage extends AnyEvent | AnyCommand = Output,
  HandledOutput extends Output = Output,
>(
  options: WorkflowProcessorOptions<
    Input,
    State,
    Output,
    MetaDataType,
    HandlerContext,
    StoredMessage,
    HandledOutput
  >,
): MessageProcessor<Input, MetaDataType, HandlerContext> =>
  createWorkflowProcessor(options, 'offset');

const appendOptionsFromHandledOutput = <
  MessageType extends AnyEvent | AnyCommand,
  MessageMetadataType extends AnyRecordedMessageMetadata,
>(
  message: RecordedMessage<MessageType, MessageMetadataType>,
  scope: ObservabilityScope,
): AppendToStreamOptions<Event> => {
  const metadata = message.metadata as {
    readonly messageId: string;
    readonly correlationId?: string;
  };

  return {
    observability: withOperationScope(scope, {
      context: {
        correlationId: metadata.correlationId,
        causationId: metadata.messageId,
      },
    }),
  };
};
