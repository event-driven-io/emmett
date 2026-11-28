import { EmmettError } from '../errors';
import {
  canCreateEventStoreSession,
  ExpectedVersionConflictError,
  NO_CONCURRENCY_CHECK,
  type AggregateStreamOptions,
  type AggregateStreamResult,
  type AppendToStreamOptions,
  type AppendToStreamResult,
  type EventStore,
  type EventStoreReadEventMetadata,
  type EventStoreSession,
  type EventStoreSessionFactory,
  type ReadStreamOptions,
  type ReadStreamResult,
} from '../eventStore';
import type { Event, EventMetaDataOf } from '../typing';

export type TestEventStream<EventType extends Event = Event> = [
  string,
  EventType[],
];

export type EventStoreBehaviour = {
  decorate: <Store extends EventStore>(eventStore: Store) => Store;
};

const forwardingMissingMembers = <Decorated extends object>(
  decorated: Decorated,
  eventStore: object,
): Decorated =>
  new Proxy(decorated, {
    get: (target, property, receiver): unknown => {
      if (property in target) return Reflect.get(target, property, receiver);

      const member: unknown = Reflect.get(eventStore, property);
      return typeof member === 'function' ? member.bind(eventStore) : member;
    },
    has: (target, property) => property in target || property in eventStore,
  });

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

const storeUnavailable = () =>
  new EmmettError('The event store is unavailable');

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
    let failures = 0;
    let failure: Error | undefined;

    return {
      ...failsCalls(() => {
        if (failures === 0) return undefined;

        failures--;
        return failure ?? storeUnavailable();
      }),
      times: (count, error) => {
        failures = count;
        failure = error;
      },
    };
  },

  failsTransiently: (
    options: { random?: () => number; error?: Error } = {},
  ): EventStoreBehaviour => {
    const random = options.random ?? Math.random;
    const nextGap = () => 2 + Math.floor(random() * 3);
    let callsUntilFailure = nextGap();

    return failsCalls(() => {
      if (--callsUntilFailure > 0) return undefined;

      callsUntilFailure = nextGap();
      return options.error ?? storeUnavailable();
    });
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
  const decorated = behaviours.reduce(
    (store, behaviour) =>
      forwardingMissingMembers(behaviour.decorate(store), store),
    eventStore,
  );

  const wrapped = forwardingMissingMembers(
    {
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

        const currentStream = appendedEvents.get(streamName) ?? [
          streamName,
          [],
        ];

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
    },
    decorated,
  );

  if (canCreateEventStoreSession(eventStore))
    Object.assign(
      wrapped,
      sessionsRecordingAppendedEvents(eventStore, appendedEvents, behaviours),
    );

  return wrapped;
};

const sessionsRecordingAppendedEvents = <Store extends EventStore>(
  sessionFactory: EventStoreSessionFactory<Store, unknown>,
  appendedEvents: Map<string, TestEventStream>,
  behaviours: EventStoreBehaviour[],
): EventStoreSessionFactory<Store, unknown> => ({
  withSession: <T = unknown>(
    callback: (session: EventStoreSession<Store>) => Promise<T>,
    options?: unknown,
  ): Promise<T> =>
    sessionFactory.withSession(
      (session) =>
        callback({
          ...session,
          eventStore: wrapEventStore(
            session.eventStore,
            appendedEvents,
            behaviours,
          ),
        }),
      options,
    ),
});
