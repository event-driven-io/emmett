export type StoppableContainer = { stop: () => Promise<unknown> };

export type SharedContainer<Container extends StoppableContainer> = {
  container: Promise<Container>;
  users: number;
};

/**
 * Vitest loads a global setup once per project, each copy with its own module
 * state, but runs all of them in the main process. Keeping the containers on
 * globalThis lets every project of a run share one container per database,
 * instead of starting them one after another before the first test.
 */
export type SharedContainerSlot<Container extends StoppableContainer> = {
  get: () => SharedContainer<Container> | undefined;
  set: (shared: SharedContainer<Container> | undefined) => void;
};

export const sharedContainer = <Container extends StoppableContainer>(
  slot: SharedContainerSlot<Container>,
  start: () => Promise<Container>,
) => ({
  acquire: (): Promise<Container> => {
    const shared = slot.get() ?? { container: start(), users: 0 };
    slot.set(shared);
    shared.users++;

    return shared.container;
  },
  release: async (): Promise<void> => {
    const shared = slot.get();

    if (!shared || --shared.users > 0) return;

    slot.set(undefined);
    await (await shared.container).stop();
  },
});
