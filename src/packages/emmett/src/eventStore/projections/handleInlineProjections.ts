import {
  MessagingAttributes,
  type ObservabilityScope,
} from '@event-driven-io/almanac';
import {
  EmmettAttributes,
  EmmettSpans,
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
  for (const projection of projections) {
    const matchingEvents = events.filter(({ type }) =>
      projection.canHandle.includes(type),
    );
    if (matchingEvents.length === 0) continue;

    await observabilityScope.scope(
      EmmettSpans.projection.handle,
      async (scope) => {
        await handle(projection, matchingEvents, scope);
      },
      {
        target: projection.name ?? 'unnamed',
        attributePrefix: 'emmett',
        attributes: {
          [EmmettAttributes.projection.name]: projection.name,
          [EmmettAttributes.projection.version]: projection.version ?? 1,
          [EmmettAttributes.projection.partition]: partition,
          [EmmettAttributes.projection.handlingType]: 'inline',
          [EmmettAttributes.projection.eventCount]: matchingEvents.length,
          [EmmettAttributes.stream.name]: streamName,
          [MessagingAttributes.operation.type]: 'process',
          [MessagingAttributes.destination.name]: streamName,
          [MessagingAttributes.system.name]: MessagingSystemName,
        },
      },
    );
  }
};
