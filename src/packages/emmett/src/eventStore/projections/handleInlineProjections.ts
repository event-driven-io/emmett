import {
  MessagingAttributes,
  type ObservabilityScope,
} from '@event-driven-io/almanac';
import {
  EmmettAttributes,
  MessagingSystemName,
} from '../../observability/attributes';
import type { ProjectionDefinition } from '../../projections';
import type { AnyReadEventMetadata, Event, ReadEvent } from '../../typing';

export const handleInlineProjections = async <
  EventType extends Event,
  Metadata extends AnyReadEventMetadata,
  Projection extends Pick<
    ProjectionDefinition<EventType, Metadata>,
    'name' | 'version' | 'canHandle'
  >,
>({
  projections,
  events,
  observabilityScope,
  partition,
  streamName,
  handle,
}: {
  projections: ReadonlyArray<Projection>;
  events: ReadEvent<EventType, Metadata>[];
  observabilityScope: ObservabilityScope;
  partition?: string;
  streamName?: string;
  handle: (
    projection: Projection,
    events: ReadEvent<EventType, Metadata>[],
    scope: ObservabilityScope,
  ) => unknown;
}): Promise<void> => {
  if (projections.length === 0) return;

  await observabilityScope.scope(
    'eventStore.inlineProjection',
    async (batchScope) => {
      for (const projection of projections) {
        const matchingEvents = events.filter(({ type }) =>
          projection.canHandle.includes(type),
        );
        if (matchingEvents.length === 0) continue;

        await batchScope.scope(
          `projection.handle.${projection.name ?? 'unnamed'}`,
          async (scope) => {
            await handle(projection, matchingEvents, scope);
          },
          {
            attributes: {
              [EmmettAttributes.projection.name]: projection.name,
              [EmmettAttributes.projection.version]: projection.version ?? 1,
              [EmmettAttributes.projection.partition]: partition,
              [EmmettAttributes.projection.handlingType]: 'inline',
              [EmmettAttributes.projection.eventCount]: matchingEvents.length,
            },
          },
        );
      }
    },
    {
      attributes: {
        [EmmettAttributes.eventStore.operation]: 'inlineProjection',
        [EmmettAttributes.stream.name]: streamName,
        [MessagingAttributes.operation.type]: 'process',
        [MessagingAttributes.destination.name]: streamName,
        [MessagingAttributes.system]: MessagingSystemName,
      },
    },
  );
};
