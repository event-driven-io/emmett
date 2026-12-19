import { noopScope, type ObservabilityScope } from '@event-driven-io/almanac';
import type { EventStore } from '../eventStore/eventStore';
import {
  withStoreBehaviours,
  type EventStoreBehaviour,
} from '../eventStore/eventStoreBehaviour';
import {
  withOperationScope,
  type OperationObservabilityOptions,
  type WithObservabilityScope,
} from '../observability';
import type {
  AnyMessageHandlerContext,
  MessageHandlerContext,
  PartialHandlerContext,
  SingleMessageHandlerResult,
} from '../typing';

export const defaultProcessingMessageProcessingScope = <
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
  Result = SingleMessageHandlerResult,
>(
  handler: (
    context: WithObservabilityScope<HandlerContext>,
  ) => Result | Promise<Result>,
  partialContext: WithObservabilityScope<PartialHandlerContext<HandlerContext>>,
) =>
  handler({
    ...partialContext,
    observabilityScope: partialContext.observabilityScope ?? noopScope,
  } as WithObservabilityScope<HandlerContext>);

type AppendingMessageStore = {
  appendToStream: (
    streamName: string,
    messages: unknown[],
    options?: { observability?: OperationObservabilityOptions },
  ) => unknown;
};

const isAppendingMessageStore = (
  store: unknown,
): store is AppendingMessageStore =>
  typeof (store as AppendingMessageStore | undefined)?.appendToStream ===
  'function';

const appendsThroughItsSession = (
  context: unknown,
): context is MessageHandlerContext<
  Record<never, never>,
  { messageStore: AppendingMessageStore }
> =>
  isAppendingMessageStore(
    (context as { session?: { messageStore?: unknown } } | undefined)?.session
      ?.messageStore,
  );

/**
 * Binds the message store handed to the handler to the scope of the message
 * being handled, so what a handler appends continues the triggering message's
 * flow without threading the scope by hand. A handler passing its own scope or
 * parent still wins.
 */
export const withScopedMessageStore = <HandlerContext>(
  context: HandlerContext,
  scope: ObservabilityScope,
): HandlerContext => {
  if (!appendsThroughItsSession(context)) return context;

  const { session } = context;

  const messageStore = new Proxy(session.messageStore, {
    get: (target, property, receiver): unknown => {
      if (property !== 'appendToStream')
        return Reflect.get(target, property, receiver);

      return (
        streamName: string,
        messages: unknown[],
        options?: { observability?: OperationObservabilityOptions },
      ) =>
        target.appendToStream(streamName, messages, {
          ...options,
          observability:
            (options?.observability?.scope ?? options?.observability?.parent)
              ? options.observability
              : withOperationScope(scope, options?.observability),
        });
    },
  });

  return {
    ...context,
    session: { ...session, messageStore },
  };
};

const isEventStore = (
  store: AppendingMessageStore,
): store is AppendingMessageStore & EventStore =>
  'aggregateStream' in store &&
  'readStream' in store &&
  'streamExists' in store &&
  'consumer' in store;

export const withSessionStoreBehaviours = <HandlerContext>(
  context: HandlerContext,
  behaviours: EventStoreBehaviour[] | undefined,
): HandlerContext => {
  if (!behaviours?.length || !appendsThroughItsSession(context)) return context;

  const { session } = context;
  if (!isEventStore(session.messageStore)) return context;

  return {
    ...context,
    session: {
      ...session,
      messageStore: withStoreBehaviours(session.messageStore, behaviours),
    },
  };
};
