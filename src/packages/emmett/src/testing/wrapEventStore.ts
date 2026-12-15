import type {
  MessageConsumerOptions,
  MessageSourceMessage,
} from '../consumers';
import { TransientError } from '../errors';
import {
  eventStoreSessionFactory,
  mapSessionEventStore,
  ExpectedVersionConflictError,
  NO_CONCURRENCY_CHECK,
  type AggregateStreamOptions,
  type AggregateStreamResult,
  type AppendToStreamOptions,
  type AppendToStreamResult,
  type EventStore,
  type EventStoreReadEventMetadata,
  type ReadStreamOptions,
  type ReadStreamResult,
} from '../eventStore';
import { MessageSourceControlMessage } from '../eventStore/events';
import type { Event, EventMetaDataOf, RecordedMessage } from '../typing';
import { asyncAwaiter, delayOrAbort, type Scheduler } from '../utils';
import {
  withStoreBehaviours,
  type EventStoreBehaviour,
} from '../eventStore/eventStoreBehaviour';

export type TestEventStream<EventType extends Event = Event> = [
  string,
  EventType[],
];

export type { EventStoreBehaviour } from '../eventStore/eventStoreBehaviour';

const failsCalls = (
  nextFailure: () => Error | undefined,
): EventStoreBehaviour => {
  const failOr = <Result>(call: () => Promise<Result>): Promise<Result> => {
    const failure = nextFailure();
    return failure ? Promise.reject(failure) : call();
  };

  return {
    decorate: (eventStore) => ({
      ...eventStore,
      aggregateStream: (streamName, options) =>
        failOr(() => eventStore.aggregateStream(streamName, options)),
      readStream: (streamName, options) =>
        failOr(() => eventStore.readStream(streamName, options)),
      appendToStream: (streamName, events, options) =>
        failOr(() => eventStore.appendToStream(streamName, events, options)),
      streamExists: (streamName) =>
        failOr(() => eventStore.streamExists(streamName)),
    }),
  };
};

const failuresOnTheNextCalls = (defaultFailure: () => Error) => {
  let failures = 0;
  let failure: Error | undefined;

  return {
    nextFailure: (): Error | undefined => {
      if (failures === 0) return undefined;

      failures--;
      return failure ?? defaultFailure();
    },
    times: (count: number, error?: Error) => {
      failures = count;
      failure = error;
    },
  };
};

const everyTwoToFour = (random: () => number) => {
  const nextGap = () => 2 + Math.floor(random() * 3);
  let untilHit = nextGap();

  return (): boolean => {
    if (--untilHit > 0) return false;

    untilHit = nextGap();
    return true;
  };
};

const onTheNextMessages = (random?: () => number) => {
  let messages = 0;
  const isRandomHit = random ? everyTwoToFour(random) : () => false;

  return {
    isNext: (message: MessageSourceMessage): boolean => {
      if (MessageSourceControlMessage.is(message)) return false;
      if (messages === 0) return isRandomHit();

      messages--;
      return true;
    },
    times: (count: number) => {
      messages = count;
    },
  };
};

const storeUnavailable = () =>
  new TransientError('The event store is unavailable');

const sourceUnavailable = () =>
  new TransientError('The message source is unavailable');

const checkpointsUnavailable = () =>
  new TransientError('The checkpoint store is unavailable');

export const EventStoreBehaviours = {
  conflictsOnTheNextAppends: (): EventStoreBehaviour & {
    times: (count: number) => void;
  } => {
    let conflicts = 0;

    return {
      decorate: (eventStore) => ({
        ...eventStore,
        appendToStream: (streamName, events, options) => {
          if (conflicts === 0)
            return eventStore.appendToStream(streamName, events, options);

          conflicts--;
          return Promise.reject(
            new ExpectedVersionConflictError(
              0n,
              options?.expectedStreamVersion ?? NO_CONCURRENCY_CHECK,
              `The append to '${streamName}' conflicted, as conflictsOnTheNextAppends set up`,
            ),
          );
        },
      }),
      times: (count) => {
        conflicts = count;
      },
    };
  },

  failsOnTheNextCalls: (): EventStoreBehaviour & {
    times: (count: number, error?: Error) => void;
  } => {
    const { nextFailure, times } = failuresOnTheNextCalls(storeUnavailable);

    return { ...failsCalls(nextFailure), times };
  },

  failsTransiently: (
    options: { random?: () => number; error?: Error } = {},
  ): EventStoreBehaviour => {
    const isHit = everyTwoToFour(options.random ?? Math.random);

    return failsCalls(() =>
      isHit() ? (options.error ?? storeUnavailable()) : undefined,
    );
  },

  deliversTwice: (
    options: { random?: () => number } = {},
  ): EventStoreBehaviour & {
    times: (count: number) => void;
  } => {
    const { isNext, times } = onTheNextMessages(options.random);

    return {
      decorateSource: (source) => ({
        ...source,
        read: async function* (options) {
          for await (const message of source.read(options)) {
            yield message;
            if (isNext(message)) yield message;
          }
        },
      }),
      times,
    };
  },

  deliversLate: (options: {
    delayInMs: number;
    random?: () => number;
    scheduler?: Scheduler;
  }): EventStoreBehaviour & {
    times: (count: number) => void;
    held: Promise<void>;
  } => {
    const { isNext, times } = onTheNextMessages(options.random);
    const held = asyncAwaiter();

    return {
      decorateSource: (source) => ({
        ...source,
        read: async function* (readOptions) {
          for await (const message of source.read(readOptions)) {
            if (isNext(message)) {
              const delivered = delayOrAbort(
                options.delayInMs,
                readOptions.signal,
                { scheduler: options.scheduler },
              );
              held.resolve();
              await delivered;
            }
            yield message;
          }
        },
      }),
      times,
      held: held.wait,
    };
  },

  failsOnTheNextReads: (): EventStoreBehaviour & {
    times: (count: number, error?: Error) => void;
  } => {
    const { nextFailure, times } = failuresOnTheNextCalls(sourceUnavailable);

    return {
      decorateSource: (source) => ({
        ...source,
        read: (options) => {
          const failure = nextFailure();
          if (!failure) return source.read(options);

          return {
            [Symbol.asyncIterator]: () => ({
              next: () => Promise.reject(failure),
            }),
          };
        },
      }),
      times,
    };
  },

  failsOnTheNextCheckpoints: (): EventStoreBehaviour & {
    times: (count: number, error?: Error) => void;
  } => {
    const { nextFailure, times } = failuresOnTheNextCalls(
      checkpointsUnavailable,
    );

    return {
      decorateCheckpoints: (checkpoints) => ({
        ...checkpoints,
        store: (options, context) => {
          const failure = nextFailure();
          return failure
            ? Promise.reject(failure)
            : checkpoints.store(options, context);
        },
      }),
      times,
    };
  },

  pausesBeforeTheNextCheckpoint: (): EventStoreBehaviour & {
    reached: Promise<void>;
    resume: () => void;
  } => {
    const reached = asyncAwaiter<void>();
    const resumed = asyncAwaiter<void>();
    let paused = false;

    return {
      decorateCheckpoints: (checkpoints) => ({
        ...checkpoints,
        store: async (options, context) => {
          if (!paused) {
            paused = true;
            reached.resolve();
            await resumed.wait;
          }
          return checkpoints.store(options, context);
        },
      }),
      reached: reached.wait,
      resume: () => resumed.resolve(),
    };
  },

  recordsDeliveries: (): EventStoreBehaviour & {
    messages: RecordedMessage[];
  } => {
    const messages: RecordedMessage[] = [];

    return {
      decorateSource: (source) => ({
        ...source,
        read: async function* (options) {
          for await (const message of source.read(options)) {
            if (!MessageSourceControlMessage.is(message))
              messages.push(message);
            yield message;
          }
        },
      }),
      messages,
    };
  },
};

export type WrapEventStoreOptions = {
  behaviours?: EventStoreBehaviour[];
};

export type EventStoreWrapper<Store extends EventStore> = Store & {
  appendedEvents: Map<string, TestEventStream>;
  setup<EventType extends Event>(
    streamName: string,
    events: EventType[],
  ): Promise<AppendToStreamResult>;
};

export const WrapEventStore = <Store extends EventStore>(
  eventStore: Store,
  options?: WrapEventStoreOptions,
): EventStoreWrapper<Store> =>
  wrapEventStore(
    eventStore,
    new Map<string, TestEventStream>(),
    options?.behaviours ?? [],
  );

const wrapEventStore = <Store extends EventStore>(
  eventStore: Store,
  appendedEvents: Map<string, TestEventStream>,
  behaviours: EventStoreBehaviour[],
): EventStoreWrapper<Store> => {
  const decorated = withStoreBehaviours(eventStore, behaviours);

  const wrapped = {
    ...decorated,
    aggregateStream<State, EventType extends Event>(
      streamName: string,
      options: AggregateStreamOptions<State, EventType>,
    ): Promise<AggregateStreamResult<State>> {
      return decorated.aggregateStream(streamName, options);
    },

    async readStream<EventType extends Event>(
      streamName: string,
      options?: ReadStreamOptions<EventType>,
    ): Promise<
      ReadStreamResult<
        EventType,
        EventStoreReadEventMetadata<Store> & EventMetaDataOf<EventType>
      >
    > {
      return (await decorated.readStream(
        streamName,
        options,
      )) as ReadStreamResult<
        EventType,
        EventStoreReadEventMetadata<Store> & EventMetaDataOf<EventType>
      >;
    },

    appendToStream: async <EventType extends Event>(
      streamName: string,
      events: EventType[],
      options?: AppendToStreamOptions<EventType>,
    ): Promise<AppendToStreamResult> => {
      const result = await decorated.appendToStream(
        streamName,
        events,
        options,
      );

      const currentStream = appendedEvents.get(streamName) ?? [streamName, []];

      appendedEvents.set(streamName, [
        streamName,
        [...currentStream[1], ...events],
      ]);

      return result;
    },

    appendedEvents,

    setup: async <EventType extends Event>(
      streamName: string,
      events: EventType[],
    ): Promise<AppendToStreamResult> => {
      return eventStore.appendToStream(streamName, events);
    },
  };

  Object.assign(wrapped, {
    consumer: (options?: MessageConsumerOptions) =>
      decorated.consumer({
        ...options,
        behaviours: [...behaviours, ...(options?.behaviours ?? [])],
      }),
  });

  Object.assign(
    wrapped,
    mapSessionEventStore(eventStoreSessionFactory(eventStore), (store) =>
      wrapEventStore(store, appendedEvents, behaviours),
    ),
  );

  return wrapped;
};
