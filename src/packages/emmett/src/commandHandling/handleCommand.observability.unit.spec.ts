import { EmmettTelemetryNaming } from '../observability/attributes';
import {
  MessagingAttributes,
  ObservabilitySpec,
  testObservabilityContextGenerator,
} from '@event-driven-io/almanac';
import { v4 as uuid } from 'uuid';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ExpectedVersionConflictError,
  getInMemoryEventStore,
} from '../eventStore';
import { setupEmmettObservability } from '../observability';
import {
  EmmettAttributes,
  EmmettMetrics,
  MessagingSystemName,
} from '../observability/attributes';
import {
  assertDeepEqual,
  EventStoreBehaviours,
  WrapEventStore,
} from '../testing';
import type { Event } from '../typing';
import { CommandHandler } from './handleCommand';

const naming = {
  ...EmmettTelemetryNaming,
  externalNames: ['test.append.option'],
};

type ItemAdded = Event<'ItemAdded', { productId: string }>;
type Cart = { count: number };

describe('handler observability', () => {
  const given = ObservabilitySpec.for({ naming });

  afterEach(() => setupEmmettObservability(undefined));

  it('uses default observability without handler configuration', () => {
    const eventStore = getInMemoryEventStore();
    const streamId = uuid();
    const context = testObservabilityContextGenerator({
      traceIds: 'generated-trace-1',
      spanIds: 'generated-span-1',
      correlationIds: 'flow-1',
    });
    const expectedCorrelationId = context.generateCorrelationId();

    return given(
      (observability) => {
        setupEmmettObservability(observability);
        return CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
        });
      },
      {
        contextGenerator: context,
      },
    )
      .when((handler) =>
        handler(
          eventStore,
          streamId,
          () => [{ type: 'ItemAdded', data: { productId: 'p1' } }],
          {
            observability: {
              context: { correlationId: expectedCorrelationId },
            },
          },
        ),
      )
      .then(({ spans }) => {
        const commandSpan = spans
          .hasSingleSpanNamed('emmett.command.handle')
          .hasAttributes({
            [EmmettAttributes.scope.type]: 'command',
            [EmmettAttributes.scope.main]: true,
            [EmmettAttributes.stream.name]: streamId,
            [EmmettAttributes.command.status]: 'success',
            [EmmettAttributes.command.event.types]: ['ItemAdded'],
            [EmmettAttributes.command.event.count]: 1,
            [EmmettAttributes.stream.version.before]: 0,
            [EmmettAttributes.stream.version.after]: 1,
            [MessagingAttributes.message.correlationId]: expectedCorrelationId,
            [MessagingAttributes.batch.messageCount]: 1,
            [MessagingAttributes.destination.name]: streamId,
            [MessagingAttributes.system]: MessagingSystemName,
          });

        commandSpan.hasChildNamed('emmett.stream.append').hasAttributes({
          [MessagingAttributes.message.correlationId]: expectedCorrelationId,
        });
      });
  });

  void describe('observability propagation', () => {
    void it('propagates correlationId and causationId from handle options onto the command and append spans', () => {
      const eventStore = getInMemoryEventStore();
      const streamId = uuid();
      const expectedSpanId = 'exp-span-1';
      const expectedTraceId = 'exp-trace-1';
      const context = testObservabilityContextGenerator({
        traceIds: 'generated-trace-2',
        spanIds: 'generated-span-2',
        correlationIds: 'flow-1',
        causationIds: 'cmd-1',
      });
      const expectedCorrelationId = context.generateCorrelationId();
      const expectedCausationId = context.generateCausationId();

      const event: ItemAdded = {
        type: 'ItemAdded',
        data: { productId: 'p1' },
      };

      return given(
        (observability) =>
          CommandHandler<Cart, ItemAdded>({
            evolve: (state) => state,
            initialState: () => ({ count: 0 }),
            observability,
          }),
        {
          contextGenerator: context,
        },
      )
        .when(async (handler) =>
          handler(eventStore, streamId, () => [event], {
            observability: {
              parent: {
                spanId: expectedSpanId,
                traceId: expectedTraceId,
              },
              context: {
                correlationId: expectedCorrelationId,
                causationId: expectedCausationId,
              },
            },
          }),
        )
        .then(({ spans }) => {
          const commandSpan = spans
            .hasSingleSpanNamed('emmett.command.handle')
            .hasParent({ traceId: expectedTraceId, spanId: expectedSpanId })
            .hasAttributes({
              [MessagingAttributes.message.correlationId]:
                expectedCorrelationId,
              [MessagingAttributes.message.causationId]: expectedCausationId,
            });

          commandSpan.hasChildNamed('emmett.stream.append').hasAttributes({
            [MessagingAttributes.message.correlationId]: expectedCorrelationId,
            [MessagingAttributes.message.causationId]: expectedCausationId,
          });
        });
    });

    void it('propagates provided correlationId and causationId when there is no parent', async () => {
      const eventStore = getInMemoryEventStore();
      const streamId = uuid();
      const context = testObservabilityContextGenerator({
        traceIds: 'generated-trace-3',
        spanIds: 'generated-span-3',
        correlationIds: 'flow-2',
        causationIds: 'cmd-1',
      });
      const expectedCorrelationId = context.generateCorrelationId();
      const expectedCausationId = context.generateCausationId();

      const event: ItemAdded = {
        type: 'ItemAdded',
        data: { productId: 'p1' },
      };

      return given(
        (observability) =>
          CommandHandler<Cart, ItemAdded>({
            evolve: (state) => state,
            initialState: () => ({ count: 0 }),
            observability,
          }),
        {
          contextGenerator: context,
        },
      )
        .when(async (handler) =>
          handler(eventStore, streamId, () => [event], {
            observability: {
              context: {
                correlationId: expectedCorrelationId,
                causationId: expectedCausationId,
              },
            },
          }),
        )
        .then(({ spans }) => {
          const commandSpan = spans
            .hasSingleSpanNamed('emmett.command.handle')
            .hasNoParent()
            .hasAttributes({
              [MessagingAttributes.message.correlationId]:
                expectedCorrelationId,
              [MessagingAttributes.message.causationId]: expectedCausationId,
            });

          commandSpan.hasChildNamed('emmett.stream.append').hasAttributes({
            [MessagingAttributes.message.correlationId]: expectedCorrelationId,
            [MessagingAttributes.message.causationId]: expectedCausationId,
          });
        });
    });

    void it('roots the causationId on the correlationId when not provided', async () => {
      const eventStore = getInMemoryEventStore();
      const streamId = uuid();
      const context = testObservabilityContextGenerator({
        traceIds: 'generated-trace-4',
        spanIds: 'generated-span-4',
        correlationIds: 'flow-3',
      });
      const expectedCorrelationId = context.generateCorrelationId();

      const event: ItemAdded = {
        type: 'ItemAdded',
        data: { productId: 'p1' },
      };

      return given(
        (observability) =>
          CommandHandler<Cart, ItemAdded>({
            evolve: (state) => state,
            initialState: () => ({ count: 0 }),
            observability,
          }),
        {
          contextGenerator: context,
        },
      )
        .when(async (handler) =>
          handler(eventStore, streamId, () => [event], {
            observability: {
              context: { correlationId: expectedCorrelationId },
            },
          }),
        )
        .then(({ spans }) => {
          const commandSpan = spans
            .hasSingleSpanNamed('emmett.command.handle')
            .hasNoParent()
            .hasAttributes({
              [MessagingAttributes.message.correlationId]:
                expectedCorrelationId,
              [MessagingAttributes.message.causationId]: expectedCorrelationId,
            });

          commandSpan.hasChildNamed('emmett.stream.append').hasAttributes({
            [MessagingAttributes.message.correlationId]: expectedCorrelationId,
            [MessagingAttributes.message.causationId]: expectedCorrelationId,
          });
        });
    });

    void it('preserves append operation attributes and links while nesting append under command handling', async () => {
      const externalParent = {
        traceId: 'external-command-trace',
        spanId: 'external-command-span',
      };
      const appendLink = {
        traceId: 'linked-trace',
        spanId: 'linked-span',
      };
      const streamId = uuid();
      const event: ItemAdded = {
        type: 'ItemAdded',
        data: { productId: 'p1' },
      };

      return given((observability) => ({
        eventStore: getInMemoryEventStore({ observability }),
        handler: CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          observability,
        }),
      }))
        .when(({ eventStore, handler }) =>
          handler(eventStore, streamId, () => [event], {
            observability: {
              parent: externalParent,
              attributes: { 'test.append.option': 'kept' },
              links: [appendLink],
            },
          }),
        )
        .then(({ spans }) => {
          const commandSpan = spans
            .hasSingleSpanNamed('emmett.command.handle')
            .hasParent(externalParent);

          commandSpan
            .hasChildNamed('emmett.stream.append')
            .hasAttributes({
              'test.append.option': 'kept',
              [EmmettAttributes.stream.operation]: 'append',
              [EmmettAttributes.stream.name]: streamId,
              [EmmettAttributes.stream.append.batchSize]: 1,
              [EmmettAttributes.stream.append.status]: 'success',
              [EmmettAttributes.stream.version.after]: 1,
              [MessagingAttributes.operation.type]: 'send',
              [MessagingAttributes.batch.messageCount]: 1,
              [MessagingAttributes.destination.name]: streamId,
              [MessagingAttributes.system]: MessagingSystemName,
            })
            .hasCreationLinks([appendLink]);
        });
    });
  });

  void describe('persisted event metadata', () => {
    void it('stamps appended events with the flow ids the scope resolves', async () => {
      const streamId = uuid();
      const event: ItemAdded = { type: 'ItemAdded', data: { productId: 'p1' } };

      return given(
        (observability) => ({
          eventStore: getInMemoryEventStore({ observability }),
          handler: CommandHandler<Cart, ItemAdded>({
            evolve: (state) => state,
            initialState: () => ({ count: 0 }),
            observability,
          }),
        }),
        {
          contextGenerator: testObservabilityContextGenerator({
            traceIds: 'trace-1',
            spanIds: 'span-1',
            messageIds: 'msg-1',
          }),
        },
      )
        .when(async ({ eventStore, handler }) => {
          await handler(eventStore, streamId, () => [event], {
            observability: { context: { correlationId: 'flow-1' } },
          });
          return eventStore.readStream<ItemAdded>(streamId);
        })
        .then(({ result }) => {
          const { messageId, correlationId, causationId, traceId, spanId } =
            result.events[0]!.metadata;

          assertDeepEqual(
            { messageId, correlationId, causationId, traceId, spanId },
            {
              messageId: 'msg-1',
              correlationId: 'flow-1',
              // no causation seeded: it self-roots to the correlationId
              causationId: 'flow-1',
              traceId: 'trace-1',
              spanId: 'span-1',
            },
          );
        });
    });
  });

  void describe('command type', () => {
    void it('forwards commandType option to span attribute', () => {
      return given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          commandType: 'AddItem',
          observability,
        }),
      )
        .when(async (handler) =>
          handler(getInMemoryEventStore(), uuid(), () => [
            { type: 'ItemAdded', data: { productId: 'p1' } },
          ]),
        )
        .then(({ spans }) => {
          spans
            .hasSingleSpanNamed('emmett.command.handle AddItem')
            .hasAttribute(EmmettAttributes.command.type, 'AddItem');
        });
    });

    void it('uses options.name as commandType when commandType is not set', () => {
      return given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          name: 'PlaceOrder',
          observability,
        }),
      )
        .when(async (handler) =>
          handler(getInMemoryEventStore(), uuid(), () => [
            { type: 'ItemAdded', data: { productId: 'p1' } },
          ]),
        )
        .then(({ spans }) => {
          spans
            .hasSingleSpanNamed('emmett.command.handle PlaceOrder')
            .hasAttribute(EmmettAttributes.command.type, 'PlaceOrder');
        });
    });

    void it('falls back to handler function name when neither commandType nor name is set', () => {
      function addItem(_state: Cart): ItemAdded {
        return { type: 'ItemAdded', data: { productId: 'p1' } };
      }

      return given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          observability,
        }),
      )
        .when(async (handler) =>
          handler(getInMemoryEventStore(), uuid(), addItem),
        )
        .then(({ spans }) => {
          spans
            .hasSingleSpanNamed('emmett.command.handle addItem')
            .hasAttribute(EmmettAttributes.command.type, 'addItem');
        });
    });

    void it('records handler names as an array for an array of named functions', () => {
      function addItem(_state: Cart): ItemAdded {
        return { type: 'ItemAdded', data: { productId: 'p1' } };
      }
      function addAnotherItem(_state: Cart): ItemAdded {
        return { type: 'ItemAdded', data: { productId: 'p2' } };
      }

      return given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          observability,
        }),
      )
        .when(async (handler) =>
          handler(getInMemoryEventStore(), uuid(), [addItem, addAnotherItem]),
        )
        .then(({ spans }) => {
          spans
            .hasSingleSpanNamed('emmett.command.handle')
            .hasAttribute(EmmettAttributes.command.type, [
              'addItem',
              'addAnotherItem',
            ]);
        });
    });

    void it('leaves command type undefined for an anonymous handler with no name or commandType', () => {
      return given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          observability,
        }),
      )
        .when(async (handler) =>
          handler(getInMemoryEventStore(), uuid(), (): [] => []),
        )
        .then(({ spans }) => {
          spans
            .hasSingleSpanNamed('emmett.command.handle')
            .hasAttribute(EmmettAttributes.command.type, undefined);
        });
    });
  });

  void describe('span attributes', () => {
    void it('nests event store aggregate, read and append spans under command handling', () => {
      const streamId = uuid();

      return given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state, _event) => ({ count: state.count + 1 }),
          initialState: () => ({ count: 0 }),
          observability,
        }),
      )
        .when(async (handler) =>
          handler(getInMemoryEventStore(), streamId, () => [
            { type: 'ItemAdded', data: { productId: 'p1' } },
          ]),
        )
        .then(({ spans }) => {
          const commandSpan = spans
            .hasSingleSpanNamed('emmett.command.handle')
            .hasAttributes({
              [EmmettAttributes.scope.type]: 'command',
              [EmmettAttributes.scope.main]: true,
              [EmmettAttributes.stream.name]: streamId,
              [EmmettAttributes.command.status]: 'success',
              [EmmettAttributes.command.event.types]: ['ItemAdded'],
              [EmmettAttributes.command.event.count]: 1,
              [EmmettAttributes.stream.version.before]: 0,
              [EmmettAttributes.stream.version.after]: 1,
              [MessagingAttributes.batch.messageCount]: 1,
              [MessagingAttributes.destination.name]: streamId,
              [MessagingAttributes.system]: MessagingSystemName,
            });

          const aggregateSpan = commandSpan
            .hasChildNamed('emmett.stream.aggregate')
            .hasAttributes({
              [EmmettAttributes.scope.main]: undefined,
              [EmmettAttributes.stream.operation]: 'aggregate',
              [EmmettAttributes.stream.name]: streamId,
              [EmmettAttributes.stream.aggregate.status]: 'success',
              [EmmettAttributes.stream.version.after]: 0,
              [MessagingAttributes.operation.type]: 'process',
              [MessagingAttributes.destination.name]: streamId,
              [MessagingAttributes.system]: MessagingSystemName,
            });

          aggregateSpan.hasChildNamed('emmett.stream.read').hasAttributes({
            [EmmettAttributes.scope.main]: undefined,
            [EmmettAttributes.stream.operation]: 'read',
            [EmmettAttributes.stream.name]: streamId,
            [EmmettAttributes.stream.read.status]: 'success',
            [EmmettAttributes.stream.read.event.count]: 0,
            [EmmettAttributes.stream.read.event.types]: [],
            [MessagingAttributes.operation.type]: 'receive',
            [MessagingAttributes.destination.name]: streamId,
            [MessagingAttributes.system]: MessagingSystemName,
          });

          commandSpan.hasChildNamed('emmett.stream.append').hasAttributes({
            [EmmettAttributes.scope.main]: undefined,
            [EmmettAttributes.stream.operation]: 'append',
            [EmmettAttributes.stream.name]: streamId,
            [EmmettAttributes.stream.append.batchSize]: 1,
            [EmmettAttributes.stream.append.status]: 'success',
            [EmmettAttributes.stream.version.after]: 1,
            [MessagingAttributes.operation.type]: 'send',
            [MessagingAttributes.batch.messageCount]: 1,
            [MessagingAttributes.destination.name]: streamId,
            [MessagingAttributes.system]: MessagingSystemName,
          });
        });
    });

    void it('records stream name, success status, event types, event count and stream versions', () => {
      const streamId = uuid();

      return given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          observability,
        }),
      )
        .when(async (handler) =>
          handler(getInMemoryEventStore(), streamId, () => [
            { type: 'ItemAdded', data: { productId: 'p1' } },
          ]),
        )
        .then(({ spans }) => {
          spans.hasSingleSpanNamed('emmett.command.handle').hasAttributes({
            [EmmettAttributes.stream.name]: streamId,
            [EmmettAttributes.command.status]: 'success',
            [EmmettAttributes.command.event.types]: ['ItemAdded'],
            [EmmettAttributes.command.event.count]: 1,
            [EmmettAttributes.stream.version.before]: 0,
            [EmmettAttributes.stream.version.after]: 1,
          });
        });
    });

    void it('keeps retry attempts inside a single command handling span', () => {
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      const eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [conflicts],
      });
      const streamId = uuid();
      const event: ItemAdded = {
        type: 'ItemAdded',
        data: { productId: 'p1' },
      };
      conflicts.times(1);

      return given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state, _event) => ({ count: state.count + 1 }),
          initialState: () => ({ count: 0 }),
          observability,
        }),
      )
        .when((handler) =>
          handler(eventStore, streamId, () => [event], {
            retry: { retries: 1, minTimeout: 0, factor: 1 },
          }),
        )
        .then(({ spans }) => {
          const commandSpan = spans
            .hasSingleSpanNamed('emmett.command.handle')
            .hasAttributes({
              [EmmettAttributes.scope.type]: 'command',
              [EmmettAttributes.scope.main]: true,
              [EmmettAttributes.stream.name]: streamId,
              [EmmettAttributes.command.status]: 'success',
              [EmmettAttributes.command.event.types]: ['ItemAdded'],
              [EmmettAttributes.command.event.count]: 1,
              [EmmettAttributes.stream.version.before]: 0,
              [EmmettAttributes.stream.version.after]: 1,
              [MessagingAttributes.batch.messageCount]: 1,
              [MessagingAttributes.destination.name]: streamId,
              [MessagingAttributes.system]: MessagingSystemName,
            });

          spans
            .haveSpansNamed('emmett.stream.aggregate')
            .hasCount(2)
            .haveParentSpanNamed('emmett.command.handle')
            .haveAttributes({
              [EmmettAttributes.scope.main]: undefined,
              [EmmettAttributes.stream.operation]: 'aggregate',
              [EmmettAttributes.stream.name]: streamId,
              [EmmettAttributes.stream.aggregate.status]: 'success',
              [EmmettAttributes.stream.version.after]: 0,
              [MessagingAttributes.operation.type]: 'process',
              [MessagingAttributes.destination.name]: streamId,
              [MessagingAttributes.system]: MessagingSystemName,
            });

          commandSpan.hasChildNamed('emmett.stream.append').hasAttributes({
            [EmmettAttributes.scope.main]: undefined,
            [EmmettAttributes.stream.operation]: 'append',
            [EmmettAttributes.stream.name]: streamId,
            [EmmettAttributes.stream.append.batchSize]: 1,
            [EmmettAttributes.stream.append.status]: 'success',
            [EmmettAttributes.stream.version.after]: 1,
            [MessagingAttributes.operation.type]: 'send',
            [MessagingAttributes.batch.messageCount]: 1,
            [MessagingAttributes.destination.name]: streamId,
            [MessagingAttributes.system]: MessagingSystemName,
          });
        });
    });
  });

  void describe('metrics', () => {
    void it('records handling duration histogram with success status', () => {
      return given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          observability,
        }),
      )
        .when(async (handler) =>
          handler(getInMemoryEventStore(), uuid(), () => [
            { type: 'ItemAdded', data: { productId: 'p1' } },
          ]),
        )
        .then(({ metrics }) => {
          metrics
            .haveHistogramNamed(EmmettMetrics.command.handlingDuration.name)
            .hasValueAtLeast(0)
            .hasAttribute(EmmettAttributes.command.status, 'success');
        });
    });

    void it('tags duration histogram with commandType when it is a scalar string', () => {
      return given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          commandType: 'AddItem',
          observability,
        }),
      )
        .when(async (handler) =>
          handler(getInMemoryEventStore(), uuid(), () => [
            { type: 'ItemAdded', data: { productId: 'p1' } },
          ]),
        )
        .then(({ metrics }) => {
          metrics
            .haveHistogramNamed(EmmettMetrics.command.handlingDuration.name)
            .hasAttribute(EmmettAttributes.command.type, 'AddItem');
        });
    });

    void it('increments the event appending counter once per successfully stored event', () => {
      return given((observability) => ({
        handler: CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          observability,
        }),
        eventStore: getInMemoryEventStore({ observability }),
      }))
        .when(async ({ handler, eventStore }) =>
          handler(eventStore, uuid(), () => [
            { type: 'ItemAdded', data: { productId: 'p1' } },
            { type: 'ItemAdded', data: { productId: 'p2' } },
          ]),
        )
        .then(({ metrics }) => {
          metrics
            .haveCounterNamed(EmmettMetrics.event.appended.name)
            .hasValue(2)
            .recordedTimes(2)
            .hasUnit('{event}')
            .hasAttribute(EmmettAttributes.event.type, 'ItemAdded');
        });
    });

    void it('records duration histogram with failure status when handler throws', () => {
      const eventStore = getInMemoryEventStore();

      return given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          observability,
        }),
      )
        .when(async (handler) => {
          try {
            await handler(eventStore, uuid(), () => {
              throw new Error('business rule violated');
            });
          } catch {
            // expected
          }
        })
        .then(({ metrics }) => {
          metrics
            .haveHistogramNamed(EmmettMetrics.command.handlingDuration.name)
            .hasAttribute(EmmettAttributes.command.status, 'failure');
        });
    });
  });

  void describe('error handling', () => {
    void it('a handler failure fails the command span and logs it at error', () => {
      return given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          observability,
        }),
      )
        .when(async (handler) =>
          handler(getInMemoryEventStore(), uuid(), () => {
            throw new Error('business rule violated');
          }),
        )
        .thenThrows(({ spans, error }) => {
          spans
            .hasSingleSpanNamed('emmett.command.handle')
            .hasError(error)
            .hasAttributes({
              [EmmettAttributes.command.status]: 'failure',
              error: undefined,
              'exception.message': undefined,
              'exception.type': undefined,
            })
            .logged('error', 'emmett.command.handle.exception')
            .loggedCount(1);
          expect((error as Error).message).toBe('business rule violated');
        });
    });

    void it('a concurrency conflict fails the command span and logs it at debug', () => {
      const eventStore = getInMemoryEventStore();
      const streamId = uuid();

      return given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          observability,
        }),
      )
        .when(async (handler) => {
          const seedEvent: ItemAdded = {
            type: 'ItemAdded',
            data: { productId: 'seed' },
          };
          await eventStore.appendToStream(streamId, [seedEvent]);
          await handler(
            eventStore,
            streamId,
            () => [{ type: 'ItemAdded', data: { productId: 'p1' } }],
            { expectedStreamVersion: 0n },
          );
        })
        .thenThrows(({ spans, error }) => {
          spans
            .hasSingleSpanNamed('emmett.command.handle')
            .hasError(error)
            .hasAttributes({
              [EmmettAttributes.command.status]: 'failure',
              error: undefined,
              'exception.type': undefined,
            })
            .logged('debug', 'emmett.command.handle.exception')
            .loggedCount(1);
          expect(error).toBeInstanceOf(ExpectedVersionConflictError);
        });
    });

    void it('records failure histogram when handler throws', () => {
      return given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          observability,
        }),
      )
        .when(async (handler) =>
          handler(getInMemoryEventStore(), uuid(), () => {
            throw new Error('business rule violated');
          }),
        )
        .thenThrows(({ metrics }) => {
          metrics
            .haveHistogramNamed(EmmettMetrics.command.handlingDuration.name)
            .hasAttribute(EmmettAttributes.command.status, 'failure');
        });
    });

    void it('records failure histogram when infrastructure throws a concurrency error', () => {
      const eventStore = getInMemoryEventStore();
      const streamId = uuid();

      return given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          observability,
        }),
      )
        .when(async (handler) => {
          const seedEvent: ItemAdded = {
            type: 'ItemAdded',
            data: { productId: 'seed' },
          };
          await eventStore.appendToStream(streamId, [seedEvent]);
          await handler(
            eventStore,
            streamId,
            () => [{ type: 'ItemAdded', data: { productId: 'p1' } }],
            { expectedStreamVersion: 0n },
          );
        })
        .thenThrows(({ metrics }) => {
          metrics
            .haveHistogramNamed(EmmettMetrics.command.handlingDuration.name)
            .hasAttribute(EmmettAttributes.command.status, 'failure');
        });
    });
  });
});
