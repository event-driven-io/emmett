import { describe, it } from 'vitest';
import { CommandHandler } from '../commandHandling';
import { EmmettError } from '../errors';
import {
  getInMemoryEventStore,
  isExpectedVersionConflictError,
  STREAM_DOES_NOT_EXIST,
  type EventStore,
  type EventStoreSession,
  type EventStoreSessionFactory,
} from '../eventStore';
import type { Event } from '../typing';
import {
  assertDeepEqual,
  assertMatches,
  assertThrowsAsync,
} from './assertions';
import {
  EventStoreBehaviours,
  WrapEventStore,
  type EventStoreBehaviour,
} from './wrapEventStore';

type SomethingHappened = Event<'Did', { something: string }>;

type Entity = { something: string };

const initialState = (): Entity => ({ something: 'Meh' });

const evolve = (_entity: Entity, _event: SomethingHappened): Entity => ({
  something: 'Nothing',
});

const handle = CommandHandler<Entity, SomethingHappened>({
  evolve,
  initialState,
});

const event: SomethingHappened = {
  type: 'Did',
  data: { something: 'Yes!' },
};

/**
 * Mirrors a store that opens a session per command - PostgreSQL does this. The
 * session yields its own store instance, not the one the caller was holding.
 */
const withSessionSupport = <Store extends EventStore>(
  eventStore: Store,
): Store & EventStoreSessionFactory<Store> => ({
  ...eventStore,
  withSession: (callback) =>
    callback({ eventStore, close: () => Promise.resolve() }),
});

void describe('WrapEventStore', () => {
  void it('records events appended by a command handler', async () => {
    const eventStore = WrapEventStore(getInMemoryEventStore());

    await handle(eventStore, 'stream-1', () => [event]);

    assertMatches(Array.from(eventStore.appendedEvents.values()), [
      ['stream-1', [event]],
    ]);
  });

  void it('records events appended by a command handler through a session', async () => {
    const eventStore = WrapEventStore(
      withSessionSupport(getInMemoryEventStore()),
    );

    await handle(eventStore, 'stream-2', () => [event]);

    assertMatches(Array.from(eventStore.appendedEvents.values()), [
      ['stream-2', [event]],
    ]);
  });

  void it('passes the session options to the wrapped store', async () => {
    const inner = getInMemoryEventStore();
    const receivedOptions: unknown[] = [];
    const eventStore = WrapEventStore({
      ...inner,
      withSession: <T>(
        callback: (session: EventStoreSession<typeof inner>) => Promise<T>,
        options?: { transaction: string },
      ): Promise<T> => {
        receivedOptions.push(options);
        return callback({
          eventStore: inner,
          close: () => Promise.resolve(),
        });
      },
    });

    await eventStore.withSession(() => Promise.resolve(), {
      transaction: 'opened by the caller',
    });

    assertDeepEqual(receivedOptions, [{ transaction: 'opened by the caller' }]);
  });

  void describe('behaviours', () => {
    void it('makes the next appends conflict until the command handler retries enough', async () => {
      // #region conflicts-on-the-next-appends
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      const eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [conflicts],
      });

      conflicts.times(2);
      await handle(eventStore, 'stream-3', () => [event], {
        retry: { onVersionConflict: 2 },
      });
      // #endregion conflicts-on-the-next-appends

      assertMatches(Array.from(eventStore.appendedEvents.values()), [
        ['stream-3', [event]],
      ]);
    });

    void it('makes the next appends conflict also when the command handler appends through a session', async () => {
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      const eventStore = WrapEventStore(
        withSessionSupport(getInMemoryEventStore()),
        { behaviours: [conflicts] },
      );

      conflicts.times(1);

      await assertThrowsAsync(
        () => handle(eventStore, 'stream-4', () => [event]),
        isExpectedVersionConflictError,
      );
    });

    void it('stops conflicting once the set number of appends conflicted', async () => {
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      const eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [conflicts],
      });

      conflicts.times(1);

      await assertThrowsAsync(
        () => eventStore.appendToStream('stream-5', [event]),
        isExpectedVersionConflictError,
      );
      await eventStore.appendToStream('stream-5', [event]);

      assertMatches(Array.from(eventStore.appendedEvents.values()), [
        ['stream-5', [event]],
      ]);
    });

    void it('reports the expected version of the append it makes conflict', async () => {
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      const eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [conflicts],
      });

      conflicts.times(1);

      await assertThrowsAsync(
        () =>
          eventStore.appendToStream('stream-6', [event], {
            expectedStreamVersion: STREAM_DOES_NOT_EXIST,
          }),
        (error) =>
          isExpectedVersionConflictError(error) &&
          error.expected === STREAM_DOES_NOT_EXIST &&
          error.message ===
            "The append to 'stream-6' conflicted, as conflictsOnTheNextAppends set up",
      );
    });

    void it('fails the next calls of any method with the given error and then recovers', async () => {
      const failures = EventStoreBehaviours.failsOnTheNextCalls();
      const eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [failures],
      });
      const unavailable = new EmmettError('The store is unavailable');

      failures.times(4, unavailable);

      for (const call of [
        () => eventStore.readStream('stream-7'),
        () =>
          eventStore.aggregateStream('stream-7', {
            evolve,
            initialState,
          }),
        () => eventStore.streamExists('stream-7'),
        () => eventStore.appendToStream('stream-7', [event]),
      ])
        await assertThrowsAsync(call, (error) => error === unavailable);
      await eventStore.appendToStream('stream-7', [event]);

      assertMatches(Array.from(eventStore.appendedEvents.values()), [
        ['stream-7', [event]],
      ]);
    });

    void it('fails the next calls through a session too', async () => {
      const failures = EventStoreBehaviours.failsOnTheNextCalls();
      const eventStore = WrapEventStore(
        withSessionSupport(getInMemoryEventStore()),
        { behaviours: [failures] },
      );

      failures.times(1);

      await assertThrowsAsync(
        () => handle(eventStore, 'stream-8', () => [event]),
        (error) => error.message === 'The event store is unavailable',
      );
    });

    void it('fails transiently after two to four calls, never twice in a row', async () => {
      const eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [
          EventStoreBehaviours.failsTransiently({ random: () => 0 }),
        ],
      });
      const failed: boolean[] = [];

      for (let call = 0; call < 6; call++)
        failed.push(
          await eventStore.readStream('stream-11').then(
            () => false,
            () => true,
          ),
        );

      assertDeepEqual(failed, [false, true, false, true, false, true]);
    });

    void it('waits up to four calls before the next transient failure', async () => {
      const eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [
          EventStoreBehaviours.failsTransiently({ random: () => 0.99 }),
        ],
      });
      const failed: boolean[] = [];

      for (let call = 0; call < 8; call++)
        failed.push(
          await eventStore.streamExists('stream-12').then(
            () => false,
            () => true,
          ),
        );

      assertDeepEqual(failed, [
        false,
        false,
        false,
        true,
        false,
        false,
        false,
        true,
      ]);
    });

    void it('fails transiently with the given error', async () => {
      const timeout = new EmmettError('The store timed out');
      const eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [
          EventStoreBehaviours.failsTransiently({
            random: () => 0,
            error: timeout,
          }),
        ],
      });

      await eventStore.appendToStream('stream-13', [event]);

      await assertThrowsAsync(
        () => eventStore.appendToStream('stream-13', [event]),
        (error) => error === timeout,
      );
    });

    void it('does not fail the setup of a test', async () => {
      const failures = EventStoreBehaviours.failsOnTheNextCalls();
      const eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [failures],
      });

      failures.times(1);
      await eventStore.setup('stream-9', [event]);

      await assertThrowsAsync(
        () => eventStore.readStream('stream-9'),
        (error) => error.message === 'The event store is unavailable',
      );
    });

    void it('decorates the store with a custom behaviour', async () => {
      // #region custom-behaviour
      const appends: [string, Event[]][] = [];
      const recordsAppends: EventStoreBehaviour = {
        decorate: (eventStore) => ({
          ...eventStore,
          appendToStream: (streamName, events, options) => {
            appends.push([streamName, events]);
            return eventStore.appendToStream(streamName, events, options);
          },
        }),
      };

      const eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [recordsAppends],
      });
      // #endregion custom-behaviour

      await eventStore.appendToStream('stream-10', [event]);

      assertDeepEqual(appends, [['stream-10', [event]]]);
    });
  });
});
