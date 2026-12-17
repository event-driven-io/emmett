import { EmmettTelemetryNaming } from '../observability/attributes';
import {
  ObservabilityScope,
  ObservabilitySpec,
  spanDefinition,
  testObservabilityContextGenerator,
} from '@event-driven-io/almanac';
import { v4 as uuid } from 'uuid';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ExpectedVersionConflictError,
  getInMemoryEventStore,
} from '../eventStore';
import { setupEmmettObservability } from '../observability';
import { EmmettAttributes, EmmettMetrics } from '../observability/attributes';
import {
  assertDeepEqual,
  EventStoreBehaviours,
  WrapEventStore,
} from '../testing';
import type { Command, Event } from '../typing';
import { NoRetries } from '../resiliency';
import { Scheduler } from '../utils';
import { CommandHandler, type CommandHandlerFunction } from './handleCommand';
import { rejectOn, skipOn, stopAfter } from './middleware';

const naming = {
  ...EmmettTelemetryNaming,
  externalNames: ['shop.product.id', 'test.append.option', 'test.request'],
};

type ItemAdded = Event<'ItemAdded', { productId: string }>;
type Cart = { count: number };

describe('handler observability', () => {
  const given = ObservabilitySpec.for({ naming });

  afterEach(() => setupEmmettObservability(undefined));

  it('uses default observability without handler configuration', async () => {
    await using eventStore = getInMemoryEventStore();
    const streamId = uuid();
    const context = testObservabilityContextGenerator({
      traceIds: 'generated-trace-1',
      spanIds: 'generated-span-1',
      correlationIds: 'flow-1',
    });
    const expectedCorrelationId = context.generateCorrelationId();

    await given(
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
            [EmmettAttributes.scope.main]: true,
            [EmmettAttributes.stream.name]: streamId,
            [EmmettAttributes.command.event.types]: ['ItemAdded'],
            [EmmettAttributes.command.event.count]: 1,
            [EmmettAttributes.stream.version.before]: 0,
            [EmmettAttributes.stream.version.after]: 1,
            [EmmettAttributes.message.correlationId]: expectedCorrelationId,
          });

        commandSpan.hasChildNamed('emmett.stream.append').hasAttributes({
          [EmmettAttributes.message.correlationId]: expectedCorrelationId,
        });
      });
  });

  void describe('observability propagation', () => {
    void it('propagates correlationId and causationId from handle options onto the command and append spans', async () => {
      await using eventStore = getInMemoryEventStore();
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

      await given(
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
              [EmmettAttributes.message.correlationId]: expectedCorrelationId,
              [EmmettAttributes.message.causationId]: expectedCausationId,
            });

          commandSpan.hasChildNamed('emmett.stream.append').hasAttributes({
            [EmmettAttributes.message.correlationId]: expectedCorrelationId,
            [EmmettAttributes.message.causationId]: expectedCausationId,
          });
        });
    });

    for (const propagation of ['propagate', undefined] as const) {
      void it(`keeps observability.parent as the parent of the command span with ${propagation ?? 'no'} propagation`, () => {
        const parent = { traceId: 'upstream-trace', spanId: 'upstream-span' };

        return given((observability) =>
          CommandHandler<Cart, ItemAdded>({
            evolve: (state) => state,
            initialState: () => ({ count: 0 }),
            observability,
          }),
        )
          .when((handler) =>
            handler(
              getInMemoryEventStore(),
              uuid(),
              () => [{ type: 'ItemAdded', data: { productId: 'p1' } }],
              { observability: { parent, propagation } },
            ),
          )
          .then(({ spans }) => {
            spans
              .hasSingleSpanNamed('emmett.command.handle')
              .hasParent(parent)
              .hasLinks([]);
          });
      });
    }

    void it('turns observability.parent into a link in a new trace with links propagation', () => {
      const parent = { traceId: 'upstream-trace', spanId: 'upstream-span' };

      return given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          observability,
        }),
      )
        .when((handler) =>
          handler(
            getInMemoryEventStore(),
            uuid(),
            () => [{ type: 'ItemAdded', data: { productId: 'p1' } }],
            { observability: { parent, propagation: 'links' } },
          ),
        )
        .then(({ spans }) => {
          spans
            .hasSingleSpanNamed('emmett.command.handle')
            .hasNoParent()
            .hasLinks([parent]);
        });
    });

    void it('propagates provided correlationId and causationId when there is no parent', async () => {
      await using eventStore = getInMemoryEventStore();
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

      await given(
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
              [EmmettAttributes.message.correlationId]: expectedCorrelationId,
              [EmmettAttributes.message.causationId]: expectedCausationId,
            });

          commandSpan.hasChildNamed('emmett.stream.append').hasAttributes({
            [EmmettAttributes.message.correlationId]: expectedCorrelationId,
            [EmmettAttributes.message.causationId]: expectedCausationId,
          });
        });
    });

    void it('roots the causationId on the correlationId when not provided', async () => {
      await using eventStore = getInMemoryEventStore();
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

      await given(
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
              [EmmettAttributes.message.correlationId]: expectedCorrelationId,
              [EmmettAttributes.message.causationId]: expectedCorrelationId,
            });

          commandSpan.hasChildNamed('emmett.stream.append').hasAttributes({
            [EmmettAttributes.message.correlationId]: expectedCorrelationId,
            [EmmettAttributes.message.causationId]: expectedCorrelationId,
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
              [EmmettAttributes.stream.append.message.count]: 1,
              [EmmettAttributes.stream.version.after]: 1,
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
            {
              messageId: 'msg-1',
              correlationId: 'flow-1',
              // no causation seeded: it self-roots to the correlationId
              causationId: 'flow-1',
              traceId: 'trace-1',
              spanId: 'span-1',
            },
            { messageId, correlationId, causationId, traceId, spanId },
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
              [EmmettAttributes.scope.main]: true,
              [EmmettAttributes.stream.name]: streamId,
              [EmmettAttributes.command.event.types]: ['ItemAdded'],
              [EmmettAttributes.command.event.count]: 1,
              [EmmettAttributes.stream.version.before]: 0,
              [EmmettAttributes.stream.version.after]: 1,
            });

          const aggregateSpan = commandSpan
            .hasChildNamed('emmett.stream.aggregate')
            .hasAttributes({
              [EmmettAttributes.scope.main]: undefined,
              [EmmettAttributes.stream.operation]: 'aggregate',
              [EmmettAttributes.stream.name]: streamId,
              [EmmettAttributes.stream.version.after]: 0,
            });

          aggregateSpan.hasChildNamed('emmett.stream.read').hasAttributes({
            [EmmettAttributes.scope.main]: undefined,
            [EmmettAttributes.stream.operation]: 'read',
            [EmmettAttributes.stream.name]: streamId,
            [EmmettAttributes.stream.read.message.count]: 0,
            [EmmettAttributes.stream.read.message.types]: [],
          });

          commandSpan.hasChildNamed('emmett.stream.append').hasAttributes({
            [EmmettAttributes.scope.main]: undefined,
            [EmmettAttributes.stream.operation]: 'append',
            [EmmettAttributes.stream.name]: streamId,
            [EmmettAttributes.stream.append.message.count]: 1,
            [EmmettAttributes.stream.version.after]: 1,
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
            [EmmettAttributes.command.event.types]: ['ItemAdded'],
            [EmmettAttributes.command.event.count]: 1,
            [EmmettAttributes.stream.version.before]: 0,
            [EmmettAttributes.stream.version.after]: 1,
          });
        });
    });

    void it('keeps retry attempts inside a single command handling span', async () => {
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [conflicts],
      });
      const streamId = uuid();
      const event: ItemAdded = {
        type: 'ItemAdded',
        data: { productId: 'p1' },
      };
      conflicts.times(1);
      const scheduler = Scheduler.fixed();

      await given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state, _event) => ({ count: state.count + 1 }),
          initialState: () => ({ count: 0 }),
          observability,
          scheduler,
        }),
      )
        .when(async (handler) => {
          const handled = handler(eventStore, streamId, () => [event], {
            retry: { retries: 1, minTimeout: 0, factor: 1 },
          });
          return scheduler.advanceUntil(handled);
        })
        .then(({ spans }) => {
          const commandSpan = spans
            .hasSingleSpanNamed('emmett.command.handle')
            .hasAttributes({
              [EmmettAttributes.scope.main]: true,
              [EmmettAttributes.stream.name]: streamId,
              [EmmettAttributes.command.event.types]: ['ItemAdded'],
              [EmmettAttributes.command.event.count]: 1,
              [EmmettAttributes.stream.version.before]: 0,
              [EmmettAttributes.stream.version.after]: 1,
            });

          spans
            .haveSpansNamed('emmett.stream.aggregate')
            .hasCount(2)
            .haveParentSpanNamed('emmett.command.handle')
            .haveAttributes({
              [EmmettAttributes.scope.main]: undefined,
              [EmmettAttributes.stream.operation]: 'aggregate',
              [EmmettAttributes.stream.name]: streamId,
              [EmmettAttributes.stream.version.after]: 0,
            });

          commandSpan.hasChildNamed('emmett.stream.append').hasAttributes({
            [EmmettAttributes.scope.main]: undefined,
            [EmmettAttributes.stream.operation]: 'append',
            [EmmettAttributes.stream.name]: streamId,
            [EmmettAttributes.stream.append.message.count]: 1,
            [EmmettAttributes.stream.version.after]: 1,
          });
        });
    });
  });

  void describe('decide spans', () => {
    void it('records a rejected step on its own decide span with status Unset and appends nothing', async () => {
      await using eventStore = getInMemoryEventStore();
      const streamId = uuid();

      await given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          middleware: {
            decision: [rejectOn((event) => event.data.productId === 'p2')],
          },
          observability,
        }),
      )
        .when(async (handler) => {
          await handler(
            eventStore,
            streamId,
            [
              () => ({ type: 'ItemAdded', data: { productId: 'p1' } }),
              () => ({ type: 'ItemAdded', data: { productId: 'p2' } }),
            ],
            { commandType: ['AddItem', 'Reserve'] },
          );
          return eventStore.readStream(streamId);
        })
        .then(({ spans, result }) => {
          spans
            .hasSingleSpanNamed('emmett.command.decide AddItem')
            .hasParentSpanNamed('emmett.command.handle')
            .hasKind('internal')
            .hasStatus('unset')
            .hasAttributes({
              [EmmettAttributes.command.type]: 'AddItem',
              [EmmettAttributes.command.result]: 'append',
              [EmmettAttributes.command.event.count]: 1,
              [EmmettAttributes.command.event.types]: ['ItemAdded'],
            });
          spans
            .hasSingleSpanNamed('emmett.command.decide Reserve')
            .hasParentSpanNamed('emmett.command.handle')
            .hasKind('internal')
            .hasStatus('unset')
            .hasNoError()
            .hasAttributes({
              [EmmettAttributes.command.type]: 'Reserve',
              [EmmettAttributes.command.result]: 'reject',
              [EmmettAttributes.command.event.count]: 1,
              [EmmettAttributes.command.event.types]: ['ItemAdded'],
            });
          expect(result.events).toEqual([]);
        });
    });

    const addItem: CommandHandlerFunction<Cart, ItemAdded> =
      function addItem() {
        return { type: 'ItemAdded', data: { productId: 'p1' } };
      };
    const confirm: CommandHandlerFunction<Cart, ItemAdded> =
      function confirm() {
        return { type: 'ItemAdded', data: { productId: 'p2' } };
      };

    void it.each<{
      rule: string;
      handlers: CommandHandlerFunction<Cart, ItemAdded>[];
      name: string | undefined;
      commandType: string | string[] | undefined;
      expected: string[];
    }>([
      {
        rule: 'an array commandType paired by position',
        handlers: [addItem, confirm],
        name: undefined,
        commandType: ['AddItem', 'Confirm'],
        expected: ['AddItem', 'Confirm'],
      },
      {
        rule: 'a single commandType for every step',
        handlers: [addItem, confirm],
        name: undefined,
        commandType: 'AddItem',
        expected: ['AddItem', 'AddItem'],
      },
      {
        rule: 'the handler function names',
        handlers: [addItem, confirm],
        name: undefined,
        commandType: undefined,
        expected: ['addItem', 'confirm'],
      },
      {
        rule: 'unnamed for anonymous handlers',
        handlers: [
          () => ({ type: 'ItemAdded', data: { productId: 'p1' } }),
          () => ({ type: 'ItemAdded', data: { productId: 'p2' } }),
        ],
        name: undefined,
        commandType: undefined,
        expected: ['unnamed', 'unnamed'],
      },
      {
        rule: "the CommandHandler's name before the function names",
        handlers: [addItem, confirm],
        name: 'Cart',
        commandType: undefined,
        expected: ['Cart', 'Cart'],
      },
      {
        rule: 'the next rule when the commandType array does not match the handler count',
        handlers: [addItem, confirm],
        name: undefined,
        commandType: ['AddItem'],
        expected: ['addItem', 'confirm'],
      },
    ])(
      'names decide spans after $rule',
      ({ handlers, name, commandType, expected }) =>
        given((observability) =>
          CommandHandler<Cart, ItemAdded>({
            evolve: (state) => state,
            initialState: () => ({ count: 0 }),
            name,
            observability,
          }),
        )
          .when((handler) =>
            handler(getInMemoryEventStore(), uuid(), handlers, {
              commandType,
            }),
          )
          .then(({ spans }) => {
            for (const commandType of new Set(expected))
              spans
                .haveSpansNamed(`emmett.command.decide ${commandType}`)
                .hasCount(expected.filter((t) => t === commandType).length)
                .haveAttribute(EmmettAttributes.command.type, commandType);
          }),
    );

    void it('records a skip from the decision middleware on the decide span and appends nothing for that step', async () => {
      await using eventStore = getInMemoryEventStore();
      const streamId = uuid();

      await given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          middleware: {
            decision: [skipOn((event) => event.data.productId === 'p2')],
          },
          observability,
        }),
      )
        .when(async (handler) => {
          await handler(
            eventStore,
            streamId,
            [
              () => ({ type: 'ItemAdded', data: { productId: 'p1' } }),
              () => ({ type: 'ItemAdded', data: { productId: 'p2' } }),
            ],
            { commandType: ['AddItem', 'Reserve'] },
          );
          return eventStore.readStream<ItemAdded>(streamId);
        })
        .then(({ spans, result }) => {
          spans
            .hasSingleSpanNamed('emmett.command.decide Reserve')
            .hasStatus('unset')
            .hasAttributes({
              [EmmettAttributes.command.result]: 'skip',
              [EmmettAttributes.command.event.count]: 1,
            });
          expect(
            result.events.map(({ type, data }) => ({ type, data })),
          ).toEqual([{ type: 'ItemAdded', data: { productId: 'p1' } }]);
        });
    });

    void it('records append_and_stop on the decide span and appends its events', async () => {
      await using eventStore = getInMemoryEventStore();
      const streamId = uuid();

      await given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          middleware: {
            decision: [stopAfter((event) => event.data.productId === 'p1')],
          },
          observability,
        }),
      )
        .when(async (handler) => {
          await handler(
            eventStore,
            streamId,
            [
              () => ({ type: 'ItemAdded', data: { productId: 'p1' } }),
              () => ({ type: 'ItemAdded', data: { productId: 'p2' } }),
            ],
            { commandType: ['AddItem', 'Reserve'] },
          );
          return eventStore.readStream<ItemAdded>(streamId);
        })
        .then(({ spans, result }) => {
          spans
            .hasSingleSpanNamed('emmett.command.decide AddItem')
            .hasAttributes({
              [EmmettAttributes.command.result]: 'append_and_stop',
              [EmmettAttributes.command.event.count]: 1,
              [EmmettAttributes.command.event.types]: ['ItemAdded'],
            });
          spans.haveSpansNamed('emmett.command.decide Reserve').hasCount(0);
          expect(
            result.events.map(({ type, data }) => ({ type, data })),
          ).toEqual([{ type: 'ItemAdded', data: { productId: 'p1' } }]);
        });
    });

    void it('gives each retry attempt its own decide span', async () => {
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [conflicts],
      });
      conflicts.times(1);
      const scheduler = Scheduler.fixed();

      await given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          commandType: 'AddItem',
          observability,
          scheduler,
        }),
      )
        .when(async (handler) => {
          const handled = handler(
            eventStore,
            uuid(),
            () => ({ type: 'ItemAdded', data: { productId: 'p1' } }),
            {
              retry: { retries: 1, minTimeout: 0, factor: 1 },
            },
          );
          return scheduler.advanceUntil(handled);
        })
        .then(({ spans }) => {
          spans
            .haveSpansNamed('emmett.command.decide AddItem')
            .hasCount(2)
            .haveParentSpanNamed('emmett.command.handle AddItem')
            .haveAttributes({
              [EmmettAttributes.command.result]: 'append',
              [EmmettAttributes.command.event.count]: 1,
            });
        });
    });

    void it('fails the decide span and the command span when a handler throws', () => {
      const failure = new Error('business rule violated');

      return given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          commandType: 'AddItem',
          observability,
        }),
      )
        .when((handler) =>
          handler(getInMemoryEventStore(), uuid(), () => {
            throw failure;
          }),
        )
        .thenThrows(({ spans, metrics }) => {
          spans
            .hasSingleSpanNamed('emmett.command.decide AddItem')
            .hasError(failure)
            .hasAttributes({
              'error.type': 'Error',
              [EmmettAttributes.command.result]: undefined,
            })
            .noLogs();
          spans
            .hasSingleSpanNamed('emmett.command.handle AddItem')
            .hasError(failure)
            .hasAttribute('error.type', 'Error')
            .logged('error', 'emmett.command.handle.exception');
          metrics
            .haveHistogramNamed(EmmettMetrics.command.decide.duration.name)
            .recordedTimes(1)
            .hasAttributes({
              [EmmettAttributes.command.type]: 'AddItem',
              [EmmettAttributes.command.result]: undefined,
              'error.type': 'Error',
            });
        });
    });

    void it('keeps the totals and the type array on the command span after the decide spans end', () => {
      return given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          observability,
        }),
      )
        .when((handler) =>
          handler(
            getInMemoryEventStore(),
            uuid(),
            [
              () => ({ type: 'ItemAdded', data: { productId: 'p1' } }),
              () => [
                { type: 'ItemAdded', data: { productId: 'p2' } },
                { type: 'ItemAdded', data: { productId: 'p3' } },
              ],
            ],
            { commandType: ['AddItem', 'AddTwo'] },
          ),
        )
        .then(({ spans, metrics }) => {
          spans.hasSingleSpanNamed('emmett.command.handle').hasAttributes({
            [EmmettAttributes.command.type]: ['AddItem', 'AddTwo'],
            [EmmettAttributes.command.event.count]: 3,
            [EmmettAttributes.command.result]: undefined,
          });
          metrics
            .haveHistogramNamed(EmmettMetrics.command.handle.duration.name)
            .recordedTimes(1)
            .hasAttribute(EmmettAttributes.command.type, undefined);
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
            .haveHistogramNamed(EmmettMetrics.command.handle.duration.name)
            .hasValueAtLeast(0)
            .hasAttribute('error.type', undefined);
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
            .haveHistogramNamed(EmmettMetrics.command.handle.duration.name)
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
            .haveCounterNamed(EmmettMetrics.stream.append.messages.name)
            .hasValue(2)
            .recordedTimes(2)
            .hasUnit('{message}')
            .hasAttribute(EmmettAttributes.message.type, 'ItemAdded');
        });
    });

    void it('records duration histogram with failure status when handler throws', async () => {
      await using eventStore = getInMemoryEventStore();

      await given((observability) =>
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
            .haveHistogramNamed(EmmettMetrics.command.handle.duration.name)
            .hasAttributes({
              'error.type': 'Error',
              'emmett.command.status': undefined,
            });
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
              error: undefined,
              'exception.message': undefined,
              'exception.type': undefined,
            })
            .logged('error', 'emmett.command.handle.exception')
            .loggedCount(1);
          expect((error as Error).message).toBe('business rule violated');
        });
    });

    void it("writes no exception log when the command runs in the caller's own scope", () => {
      const failure = new Error('boom');

      return given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          observability,
        }),
      )
        .when((handler, config) =>
          ObservabilityScope({
            ...config,
            attributePrefix: 'emmett',
          }).startScope(spanDefinition('test.request'), (request) =>
            handler(
              getInMemoryEventStore(),
              uuid(),
              () => {
                throw failure;
              },
              { observability: { scope: request } },
            ),
          ),
        )
        .thenThrows(({ spans }) => {
          spans
            .hasSingleSpanNamed('emmett.command.handle')
            .hasParentSpanNamed('test.request')
            .hasError(failure)
            .noLogs();
          spans.hasSingleSpanNamed('test.request').noLogs();
        });
    });

    void it('a concurrency conflict fails the command span and logs it at debug', async () => {
      await using eventStore = getInMemoryEventStore();
      const streamId = uuid();

      await given((observability) =>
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
              error: undefined,
              'exception.type': undefined,
            })
            .logged('debug', 'emmett.command.handle.exception')
            .loggedCount(1);
          spans.loggedCount(1);
          expect(error).toBeInstanceOf(ExpectedVersionConflictError);
        });
    });

    void it('logs an append conflict once, on the command and not on the append', async () => {
      await using eventStore = getInMemoryEventStore();
      const streamId = uuid();

      await given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          retry: NoRetries,
          observability,
        }),
      )
        .when((handler) =>
          handler(eventStore, streamId, async () => {
            await eventStore.appendToStream<ItemAdded>(streamId, [
              { type: 'ItemAdded', data: { productId: 'concurrent' } },
            ]);
            return [{ type: 'ItemAdded', data: { productId: 'p1' } }];
          }),
        )
        .thenThrows(({ spans, error }) => {
          expect(error).toBeInstanceOf(ExpectedVersionConflictError);
          spans
            .hasSingleSpanNamed('emmett.command.handle')
            .hasChildNamed('emmett.stream.append')
            .hasStatus('error');
          spans
            .loggedCount(1)
            .logged('debug', 'emmett.command.handle.exception');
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
            .haveHistogramNamed(EmmettMetrics.command.handle.duration.name)
            .hasAttributes({
              'error.type': 'Error',
              'emmett.command.status': undefined,
            });
        });
    });

    void it('records failure histogram when infrastructure throws a concurrency error', async () => {
      await using eventStore = getInMemoryEventStore();
      const streamId = uuid();

      await given((observability) =>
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
            .haveHistogramNamed(EmmettMetrics.command.handle.duration.name)
            .hasAttribute('error.type', 'ExpectedVersionConflictError');
        });
    });
  });

  void describe('message payloads', () => {
    void it('records no command fields when payloads are on in the instrumentation, and puts the event fields on its create span', () =>
      given((observability) => {
        setupEmmettObservability({ includeMessagePayloads: true });
        const { includeMessagePayloads: _, ...withoutPayloadSetting } =
          observability;
        return {
          eventStore: getInMemoryEventStore({
            observability: withoutPayloadSetting,
          }),
          handler: CommandHandler<Cart, ItemAdded>({
            evolve: (state) => state,
            initialState: () => ({ count: 0 }),
            commandType: 'AddItem',
            observability: withoutPayloadSetting,
          }),
        };
      })
        .when(({ eventStore, handler }) =>
          handler(eventStore, uuid(), () => [
            { type: 'ItemAdded', data: { productId: 'p1' } },
          ]),
        )
        .then(({ spans }) => {
          spans
            .hasSingleSpanNamed('emmett.command.handle AddItem')
            .hasNoAttributeStartingWith('emmett.message.data.');
          spans
            .hasSingleSpanNamed('emmett.command.decide AddItem')
            .hasNoAttributeStartingWith('emmett.message.data.');
          spans
            .hasSingleSpanNamed('emmett.stream.message.append ItemAdded')
            .hasAttribute('emmett.message.data.productId', 'p1');
        }));

    void it('puts the per-call attributes on the command span', () =>
      given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          commandType: 'AddItem',
          observability,
        }),
      )
        .when((handler) =>
          handler(
            getInMemoryEventStore(),
            uuid(),
            () => [{ type: 'ItemAdded', data: { productId: 'p1' } }],
            { observability: { attributes: { 'shop.product.id': 'p-1' } } },
          ),
        )
        .then(({ spans }) => {
          spans
            .hasSingleSpanNamed('emmett.command.handle AddItem')
            .hasAttribute('shop.product.id', 'p-1');
        }));
  });

  void describe('commands', () => {
    type AddItem = Command<'AddItem', { productId: string }>;
    type Confirm = Command<'Confirm', { reason: string }>;
    type CartCommand = AddItem | Confirm;

    const decide = (command: CartCommand): ItemAdded[] =>
      command.type === 'AddItem'
        ? [{ type: 'ItemAdded', data: { productId: command.data.productId } }]
        : [];

    const cartHandler = (
      observability: Parameters<typeof CommandHandler>[0]['observability'],
    ) =>
      CommandHandler<Cart, ItemAdded, ItemAdded, CartCommand>({
        evolve: (state) => ({ count: state.count + 1 }),
        initialState: () => ({ count: 0 }),
        observability,
      });

    void it('names each decide span after its command and the command span after all of them', () =>
      given((observability) => cartHandler(observability))
        .when((handler) =>
          handler(
            getInMemoryEventStore(),
            uuid(),
            [
              { type: 'AddItem', data: { productId: 'p1' } },
              { type: 'Confirm', data: { reason: 'done' } },
            ],
            (command) => decide(command),
          ),
        )
        .then(({ spans }) => {
          spans
            .hasSingleSpanNamed('emmett.command.handle')
            .hasAttribute(EmmettAttributes.command.type, [
              'AddItem',
              'Confirm',
            ]);
          spans
            .hasSingleSpanNamed('emmett.command.decide AddItem')
            .hasParentSpanNamed('emmett.command.handle')
            .hasAttribute(EmmettAttributes.command.type, 'AddItem');
          spans
            .hasSingleSpanNamed('emmett.command.decide Confirm')
            .hasParentSpanNamed('emmett.command.handle')
            .hasAttribute(EmmettAttributes.command.type, 'Confirm');
        }));

    void it('names the command span and its decide span after a single command', () =>
      given((observability) => cartHandler(observability))
        .when((handler) =>
          handler(
            getInMemoryEventStore(),
            uuid(),
            { type: 'AddItem', data: { productId: 'p1' } },
            (command) => decide(command),
          ),
        )
        .then(({ spans }) => {
          spans
            .hasSingleSpanNamed('emmett.command.handle AddItem')
            .hasAttribute(EmmettAttributes.command.type, 'AddItem');
          spans
            .hasSingleSpanNamed('emmett.command.decide AddItem')
            .hasAttribute(EmmettAttributes.command.type, 'AddItem');
        }));

    void it('puts the command fields on its decide span and off the command span when payloads are on', () =>
      given((observability) =>
        cartHandler({ ...observability, includeMessagePayloads: true }),
      )
        .when((handler) =>
          handler(
            getInMemoryEventStore(),
            uuid(),
            { type: 'AddItem', data: { productId: 'p1' } },
            (command) => decide(command),
          ),
        )
        .then(({ spans }) => {
          spans
            .hasSingleSpanNamed('emmett.command.decide AddItem')
            .hasAttributes({ 'emmett.message.data.productId': 'p1' });
          spans
            .hasSingleSpanNamed('emmett.command.handle AddItem')
            .hasNoAttributeStartingWith('emmett.message.data.');
        }));

    void it('takes the decide span types only from the commands, never from a per-call commandType', () =>
      given((observability) => cartHandler(observability))
        .when((handler) =>
          handler(
            getInMemoryEventStore(),
            uuid(),
            { type: 'AddItem', data: { productId: 'p1' } },
            (command) => decide(command),
            // @ts-expect-error the command overload takes the type from the command
            { commandType: 'Cart' },
          ),
        )
        .then(({ spans }) => {
          spans
            .hasSingleSpanNamed('emmett.command.handle AddItem')
            .hasAttribute(EmmettAttributes.command.type, 'AddItem');
          spans
            .hasSingleSpanNamed('emmett.command.decide AddItem')
            .hasAttribute(EmmettAttributes.command.type, 'AddItem');
        }));

    void it('accepts only the command types of the handler in commandType', () =>
      given((observability) =>
        CommandHandler<Cart, ItemAdded, ItemAdded, CartCommand>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          // @ts-expect-error 'AddItm' is not a command type of this handler
          commandType: 'AddItm',
          observability,
        }),
      )
        .when((handler) =>
          handler(getInMemoryEventStore(), uuid(), () => [
            { type: 'ItemAdded', data: { productId: 'p1' } },
          ]),
        )
        .then(({ spans }) => {
          spans.hasSingleSpanNamed('emmett.command.decide AddItm');
        }));
  });

  void describe('decision context', () => {
    void it('adds the attributes a step sets through its context to its decide span only', () =>
      given((observability) =>
        CommandHandler<Cart, ItemAdded>({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          commandType: 'AddItem',
          observability,
        }),
      )
        .when((handler) =>
          handler(getInMemoryEventStore(), uuid(), (_state, context) => {
            context.setAttributes({ 'shop.product.id': 'p1' });
            return [{ type: 'ItemAdded', data: { productId: 'p1' } }];
          }),
        )
        .then(({ spans }) => {
          spans
            .hasSingleSpanNamed('emmett.command.decide AddItem')
            .hasAttribute('shop.product.id', 'p1');
          spans
            .hasSingleSpanNamed('emmett.command.handle AddItem')
            .hasAttribute('shop.product.id', undefined);
        }));

    void it('adds the attributes a command step sets through its context to its decide span', () =>
      given((observability) =>
        CommandHandler<
          Cart,
          ItemAdded,
          ItemAdded,
          Command<'AddItem', { productId: string }>
        >({
          evolve: (state) => state,
          initialState: () => ({ count: 0 }),
          observability,
        }),
      )
        .when((handler) =>
          handler(
            getInMemoryEventStore(),
            uuid(),
            { type: 'AddItem', data: { productId: 'p1' } },
            (command, _state, context) => {
              context.setAttributes({
                'shop.product.id': command.data.productId,
              });
              return [{ type: 'ItemAdded', data: command.data }];
            },
          ),
        )
        .then(({ spans }) => {
          spans
            .hasSingleSpanNamed('emmett.command.decide AddItem')
            .hasAttribute('shop.product.id', 'p1');
        }));
  });
});
