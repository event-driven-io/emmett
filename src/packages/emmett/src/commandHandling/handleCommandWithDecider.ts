import type { EventStore } from '../eventStore';
import type { Command, Event } from '../typing';
import type { Decider } from '../typing/decider';
import {
  CommandHandler,
  type BeforeAllContext,
  type CommandDecisionContext,
  type CommandHandlerOptions,
  type CommandHandlerResult,
  type HandleOptions,
} from './handleCommand';
import {
  append,
  composeMiddleware,
  resolveMiddleware,
  type MiddlewareOptions,
} from './middleware';

// #region command-handler

export type DeciderCommandHandlerOptions<
  State,
  CommandType extends Command,
  StreamEvent extends Event,
  EventPayloadType extends Event = StreamEvent,
> = Omit<
  CommandHandlerOptions<State, StreamEvent, EventPayloadType>,
  'middleware' | 'commandType'
> &
  Omit<Decider<State, CommandType, StreamEvent>, 'decide'> & {
    decide: (
      command: CommandType,
      state: State,
      context: CommandDecisionContext,
    ) => StreamEvent | StreamEvent[];
    middleware?: MiddlewareOptions<
      CommandType,
      State,
      StreamEvent,
      (
        commands: CommandType | CommandType[],
        context: BeforeAllContext,
      ) => void | Promise<void>,
      <Store extends EventStore>(
        result: CommandHandlerResult<State, StreamEvent, Store>,
        context: BeforeAllContext<Store>,
      ) => void | Promise<void>
    >;
  };

export const DeciderCommandHandler =
  <
    State,
    CommandType extends Command,
    StreamEvent extends Event,
    EventPayloadType extends Event = StreamEvent,
  >(
    options: DeciderCommandHandlerOptions<
      State,
      CommandType,
      StreamEvent,
      EventPayloadType
    >,
  ) =>
  async <Store extends EventStore>(
    eventStore: Store,
    id: string,
    commands: CommandType | CommandType[],
    handleOptions?: HandleOptions<Store> & { commandType?: never },
  ) => {
    const { decide, middleware, ...rest } = options;
    const {
      decision: decisionMiddleware,
      beforeAll,
      afterAll,
    } = resolveMiddleware(middleware);

    const result = await CommandHandler<
      State,
      StreamEvent,
      EventPayloadType,
      CommandType
    >({
      ...rest,
      middleware: beforeAll
        ? {
            beforeAll: (_handlers, context) =>
              beforeAll(commands, { ...context, handleOptions }),
          }
        : undefined,
    })(
      eventStore,
      id,
      commands,
      async (command, state, context) =>
        (await composeMiddleware<CommandType, State, StreamEvent>(
          (input, decisionState) => {
            const result = decide(input, decisionState, context);
            return Promise.resolve(
              append(Array.isArray(result) ? result : [result]),
            );
          },
          decisionMiddleware,
        )(command, state)) as unknown as StreamEvent[],
      handleOptions,
    );

    await afterAll?.(result, {
      streamName: (rest.mapToStreamId ?? ((streamId: string) => streamId))(id),
      handleOptions,
    });
    return result;
  };
// #endregion command-handler
