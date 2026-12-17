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
} from '../eventStore';
import type { JSONSerializationOptions } from '../serialization';
import type { Command, Event } from '../typing';
import { asyncRetry, type AsyncRetryOptions } from '../resiliency';
import { DefaultMessageHandlerRetryOptions } from '../typing';
import type { Clock, Scheduler } from '../utils';
import {
  withOperationScope,
  type OperationObservabilityOptions,
} from '../observability';
import {
  commandHandlerCollector,
  commandObservability,
  type CommandDecisionContext,
  type CommandObservabilityConfig,
} from './observability';
import {
  append,
  composeMiddleware,
  resolveMiddleware,
  type DecisionHandlingResult,
  type MiddlewareOptions,
} from './middleware';

export type CommandHandlerResult<
  State,
  StreamEvent extends Event,
  Store extends EventStore,
> = AppendStreamResultOfEventStore<Store> & {
  newState: State;
  events: StreamEvent[];
  appendedEvents: StreamEvent[];
  /** @deprecated Use appendedEvents. */
  newEvents: StreamEvent[];
};

export type CommandMiddlewareContext = undefined;

export type BeforeAllContext<Store extends EventStore = EventStore> = {
  streamName: string;
  handleOptions: HandleOptions<Store> | undefined;
};

export type CommandHandlerMiddlewareOptions<
  State,
  StreamEvent extends Event,
> = MiddlewareOptions<
  State,
  CommandMiddlewareContext,
  StreamEvent,
  (
    handle:
      | CommandHandlerFunction<State, StreamEvent>
      | CommandHandlerFunction<State, StreamEvent>[],
    context: BeforeAllContext,
  ) => void | Promise<void>,
  <Store extends EventStore>(
    result: CommandHandlerResult<State, StreamEvent, Store>,
    context: BeforeAllContext<Store>,
  ) => void | Promise<void>
>;

export type CommandHandlerOptions<
  State,
  StreamEvent extends Event,
  EventPayloadType extends Event = StreamEvent,
  CommandType extends Command = Command,
> = {
  evolve: (state: State, event: StreamEvent) => State;
  initialState: () => State;
  mapToStreamId?: (id: string) => string;
  retry?: AsyncRetryOptions;
  schema?: {
    versioning?: {
      upcast?: (event: EventPayloadType) => StreamEvent;
      downcast?: (event: StreamEvent) => EventPayloadType;
    };
  };
  name?: string;
  commandType?: CommandType['type'] | CommandType['type'][];
  middleware?: CommandHandlerMiddlewareOptions<State, StreamEvent>;
  /**
   * Clock for the `maxRetryTime` of the retries. Defaults to the system clock.
   */
  clock?: Clock;
  /**
   * Scheduler for the waits between retries. Defaults to `Scheduler.system`. Pass `Scheduler.fixed` in tests to move time explicitly.
   */
  scheduler?: Scheduler;
} & JSONSerializationOptions & {
    observability?: CommandObservabilityConfig;
  };

export type HandleOptions<Store extends EventStore> = Parameters<
  Store['appendToStream']
>[2] &
  (
    | {
        expectedStreamVersion?: ExpectedStreamVersion;
      }
    | {
        retry?: AsyncRetryOptions;
      }
  ) & {
    commandType?: string | string[];
    observability?: OperationObservabilityOptions;
  };

export type { CommandDecisionContext };

export type CommandHandlerFunction<State, StreamEvent extends Event> = (
  state: State,
  context: CommandDecisionContext,
) => StreamEvent | StreamEvent[] | Promise<StreamEvent | StreamEvent[]>;

export type CommandDecideFunction<
  State,
  CommandType extends Command,
  StreamEvent extends Event,
> = (
  command: CommandType,
  state: State,
  context: CommandDecisionContext,
) => StreamEvent | StreamEvent[] | Promise<StreamEvent | StreamEvent[]>;

export type CommandHandle<
  State,
  StreamEvent extends Event,
  CommandType extends Command = Command,
> = {
  <Store extends EventStore>(
    store: Store,
    id: string,
    handle:
      | CommandHandlerFunction<State, StreamEvent>
      | CommandHandlerFunction<State, StreamEvent>[],
    handleOptions?: HandleOptions<Store> & {
      commandType?: CommandType['type'] | CommandType['type'][];
    },
  ): Promise<CommandHandlerResult<State, StreamEvent, Store>>;
  <Store extends EventStore>(
    store: Store,
    id: string,
    command: CommandType | CommandType[],
    decide: CommandDecideFunction<State, CommandType, StreamEvent>,
    handleOptions?: HandleOptions<Store> & { commandType?: never },
  ): Promise<CommandHandlerResult<State, StreamEvent, Store>>;
};

export const CommandHandler =
  <
    State,
    StreamEvent extends Event,
    EventPayloadType extends Event = StreamEvent,
    CommandType extends Command = Command,
  >(
    options: CommandHandlerOptions<
      State,
      StreamEvent,
      EventPayloadType,
      CommandType
    >,
  ): CommandHandle<State, StreamEvent, CommandType> =>
  async <Store extends EventStore>(
    store: Store,
    id: string,
    handleOrCommands:
      | CommandHandlerFunction<State, StreamEvent>
      | CommandHandlerFunction<State, StreamEvent>[]
      | CommandType
      | CommandType[],
    decideOrOptions?:
      | CommandDecideFunction<State, CommandType, StreamEvent>
      | HandleOptions<Store>,
    commandOptions?: HandleOptions<Store>,
  ): Promise<CommandHandlerResult<State, StreamEvent, Store>> => {
    const { handle, commands, commandTypes, handleOptions } = resolveHandle<
      State,
      StreamEvent,
      CommandType,
      Store
    >(handleOrCommands, decideOrOptions, commandOptions);
    const observability = commandObservability(options);
    const collector = commandHandlerCollector(observability);
    const streamName = (options.mapToStreamId ?? ((id: string) => id))(id);

    const {
      decision: decisionMiddleware,
      beforeAll,
      afterAll,
    } = resolveMiddleware(options.middleware);

    await beforeAll?.(handle, { streamName, handleOptions });

    const commandType: string | string[] | undefined =
      commandTypes ??
      handleOptions?.commandType ??
      options.commandType ??
      options.name ??
      handlerNames(handle);
    const handlers = Array.isArray(handle) ? handle : [handle];
    const stepCommandTypes = commands
      ? commands.map((command) => command.type)
      : decideCommandTypes(
          handleOptions?.commandType ?? options.commandType,
          options.name,
          handlers,
        );
    const commandScopeOptions = handleOptions?.observability;
    const appendOptionsFromHandle = toAppendOptions<
      Store,
      StreamEvent,
      EventPayloadType
    >(handleOptions);
    const appendSchema = appendOptionsFromHandle?.schema ?? options.schema;

    const result = await collector.startScope(
      {
        streamName,
        commandType,
      },
      async (scope) =>
        asyncRetry(
          () =>
            eventStoreSessionFactory(store).withSession<
              CommandHandlerResult<State, StreamEvent, Store>
            >(async ({ eventStore }) => {
              const { evolve, initialState } = options;

              // 1. Aggregate the stream
              const aggregationResult = await eventStore.aggregateStream<
                State,
                StreamEvent,
                EventPayloadType
              >(streamName, {
                evolve,
                initialState,
                observability: withOperationScope(scope),
                read: {
                  schema: options.schema,
                  serialization: options.serialization,
                  // expected stream version is passed to fail fast
                  // if stream is in the wrong state
                  expectedStreamVersion:
                    handleOptions?.expectedStreamVersion ??
                    NO_CONCURRENCY_CHECK,
                },
              });

              // 2. Use the aggregate state

              const {
                currentStreamVersion,
                streamExists: _streamExists,
                ...restOfAggregationResult
              } = aggregationResult;

              const stateBeforeBatch = aggregationResult.state;
              let state = stateBeforeBatch;

              let eventsToAppend: StreamEvent[] = [];
              let events: StreamEvent[] = [];

              // 3. Run business logic
              for (const [step, handler] of handlers.entries()) {
                const result = await collector.decide(
                  scope,
                  stepCommandTypes[step]!,
                  (decisionContext) =>
                    composeMiddleware<
                      State,
                      CommandMiddlewareContext,
                      StreamEvent
                    >(async (decisionState) => {
                      const result = await handler(
                        decisionState,
                        decisionContext,
                      );
                      return isDecisionHandlingResult<StreamEvent>(result)
                        ? result
                        : append(Array.isArray(result) ? result : [result]);
                    }, decisionMiddleware)(state, undefined),
                  commands?.[step],
                );
                events = [...events, ...result.outputs];

                if (
                  result.type === 'APPEND' ||
                  result.type === 'APPEND_AND_STOP'
                ) {
                  state = result.outputs.reduce(evolve, state);
                  eventsToAppend = [...eventsToAppend, ...result.outputs];
                }
                if (result.type === 'REJECT') {
                  eventsToAppend = [];
                  state = stateBeforeBatch;
                  break;
                }
                if (result.type === 'STOP' || result.type === 'APPEND_AND_STOP')
                  break;
              }

              //const newEvents = Array.isArray(result) ? result : [result];

              if (eventsToAppend.length === 0) {
                collector.recordVersions(
                  scope,
                  currentStreamVersion,
                  currentStreamVersion,
                );
                return {
                  ...restOfAggregationResult,
                  events,
                  appendedEvents: [],
                  newEvents: [],
                  newState: state,

                  nextExpectedStreamVersion: currentStreamVersion,
                  createdNewStream: false,
                } as unknown as CommandHandlerResult<State, StreamEvent, Store>;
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
              // correlation/causation propagate to the append via the scope
              // (seeded on the command scope, inherited by the append child);
              // trace/span come from the append span itself.
              const appendResult = await eventStore
                .appendToStream(streamName, eventsToAppend, {
                  ...(appendOptionsFromHandle ?? {}),
                  ...(appendSchema ? { schema: appendSchema } : {}),
                  expectedStreamVersion,
                  observability: withOperationScope(
                    scope,
                    appendOptionsFromHandle?.observability,
                  ),
                })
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

              collector.recordEvents(scope, eventsToAppend);
              collector.recordVersions(
                scope,
                currentStreamVersion,
                appendResult.nextExpectedStreamVersion,
              );

              // 5. Return result with updated state
              return {
                ...appendResult,
                events,
                appendedEvents: eventsToAppend,
                newEvents: eventsToAppend,
                newState: state,
              } as unknown as CommandHandlerResult<State, StreamEvent, Store>;
            }),
          (handleOptions && 'retry' in handleOptions
            ? handleOptions.retry
            : options.retry) ?? DefaultMessageHandlerRetryOptions,
          { clock: options.clock, scheduler: options.scheduler },
        ),
      commandScopeOptions,
    );

    await afterAll?.(result, { streamName, handleOptions });
    return result;
  };

const resolveHandle = <
  State,
  StreamEvent extends Event,
  CommandType extends Command,
  Store extends EventStore,
>(
  handleOrCommands:
    | CommandHandlerFunction<State, StreamEvent>
    | CommandHandlerFunction<State, StreamEvent>[]
    | CommandType
    | CommandType[],
  decideOrOptions:
    | CommandDecideFunction<State, CommandType, StreamEvent>
    | HandleOptions<Store>
    | undefined,
  commandOptions: HandleOptions<Store> | undefined,
): {
  handle:
    | CommandHandlerFunction<State, StreamEvent>
    | CommandHandlerFunction<State, StreamEvent>[];
  commands: CommandType[] | undefined;
  commandTypes: string | string[] | undefined;
  handleOptions: HandleOptions<Store> | undefined;
} => {
  if (typeof decideOrOptions !== 'function')
    return {
      handle: handleOrCommands as
        | CommandHandlerFunction<State, StreamEvent>
        | CommandHandlerFunction<State, StreamEvent>[],
      commands: undefined,
      commandTypes: undefined,
      handleOptions: decideOrOptions,
    };

  const decide = decideOrOptions;
  const commands = (
    Array.isArray(handleOrCommands) ? handleOrCommands : [handleOrCommands]
  ) as CommandType[];
  return {
    handle: commands.map(
      (command): CommandHandlerFunction<State, StreamEvent> =>
        (state, context) =>
          decide(command, state, context),
    ),
    commands,
    commandTypes: Array.isArray(handleOrCommands)
      ? commands.map((command) => command.type)
      : commands[0]!.type,
    handleOptions: commandOptions,
  };
};

const toAppendOptions = <
  Store extends EventStore,
  StreamEvent extends Event,
  EventPayloadType extends Event,
>(
  options: HandleOptions<Store> | undefined,
): AppendToStreamOptions<StreamEvent, EventPayloadType> | undefined => {
  if (!options) return undefined;

  return {
    ...(options.expectedStreamVersion !== undefined
      ? { expectedStreamVersion: options.expectedStreamVersion }
      : {}),
    ...(options.schema
      ? {
          schema: options.schema as AppendToStreamOptions<
            StreamEvent,
            EventPayloadType
          >['schema'],
        }
      : {}),
    ...(options.observability ? { observability: options.observability } : {}),
  };
};

const handlerNames = <State, StreamEvent extends Event>(
  handle:
    | CommandHandlerFunction<State, StreamEvent>
    | CommandHandlerFunction<State, StreamEvent>[],
): string | string[] | undefined => {
  if (Array.isArray(handle)) {
    const names = handle.map((h) => h.name).filter((n): n is string => !!n);
    return names.length > 0 ? names : undefined;
  }
  return handle.name || undefined;
};

const decideCommandTypes = <State, StreamEvent extends Event>(
  commandType: string | string[] | undefined,
  name: string | undefined,
  handlers: CommandHandlerFunction<State, StreamEvent>[],
): string[] =>
  handlers.map((handler, step) => {
    if (Array.isArray(commandType) && commandType.length === handlers.length)
      return commandType[step]!;
    if (typeof commandType === 'string') return commandType;
    return name ?? (handler.name || 'unnamed');
  });

const isDecisionHandlingResult = <Output>(
  value: unknown,
): value is DecisionHandlingResult<Output> =>
  typeof value === 'object' &&
  value !== null &&
  'type' in value &&
  ['APPEND', 'SKIP', 'STOP', 'REJECT', 'APPEND_AND_STOP'].includes(
    (value as { type: string }).type,
  ) &&
  'outputs' in value &&
  Array.isArray((value as { outputs: unknown }).outputs);
