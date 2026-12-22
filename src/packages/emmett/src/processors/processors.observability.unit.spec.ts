import { EmmettTelemetryNaming } from '../observability/attributes';
import {
  LogEvent,
  MessagingAttributes,
  noopScope,
  ObservabilityScope,
  consoleTracer,
  ObservabilitySpec,
  testObservabilityContextGenerator,
  type ObservabilityTestConfig,
  spanDefinition,
} from '@event-driven-io/almanac';
import { afterEach, describe, it, vi, onTestFinished } from 'vitest';
import { EmmettError, TransientError } from '../errors';
import { getInMemoryEventStore, type EventStore } from '../eventStore';
import {
  EmmettAttributes,
  EmmettMetrics,
  EmmettSpans,
} from '../observability/attributes';
import { setupEmmettObservability } from '../observability/defaultObservability';
import { withOperationScope } from '../observability/options';
import {
  assertDeepEqual,
  assertThatArray,
  assertThrowsAsync,
} from '../testing';
import { Scheduler } from '../utils';
import type {
  AnyMessage,
  AnyMessageHandlerContext,
  AnyRecordedMessageMetadata,
  MessageHandlerContext,
  PartialHandlerContext,
  RecordedMessage,
  SingleRecordedMessageHandlerWithContext,
} from '../typing';
import { ProcessorCheckpoint } from './checkpoints';
import { MessageProcessor, projector, reactor } from './processors';

const naming = {
  ...EmmettTelemetryNaming,
  externalNames: [
    'almanac.scope.main',
    'shop.message.kind',
    'shop.product.id',
    'shop.summary.update',
    'test.caller',
    'test.hook_ran',
    'test.lock_attempt',
    'test.lock_released',
  ],
};

const A = EmmettAttributes;
const M = MessagingAttributes;

const makeMessage = (type: string, meta: Record<string, unknown> = {}) => ({
  type,
  data: {},
  kind: 'Event' as const,
  schemaVersion: 1 as const,
  metadata: meta as unknown as AnyRecordedMessageMetadata,
});

const given = ObservabilitySpec.for({ naming });

describe('processors observability wiring', () => {
  it('nests a span for the projection beneath the batch span of a projector, as for an inline projection', async () => {
    // Given
    const handledBatches: number[] = [];
    await given((config) =>
      projector({
        processorId: 'carts-projector',
        projection: {
          name: 'carts',
          version: 2,
          canHandle: ['OrderPlaced'],
          handle: (events) => {
            handledBatches.push(events.length);
            return Promise.resolve();
          },
        },
        observability: config,
      }),
    )
      .when(async (projector) => {
        await projector.start({});
        // When
        await projector.handle(
          [makeMessage('OrderPlaced'), makeMessage('OrderPlaced')],
          {},
        );
        await projector.close({});
      })
      .then(({ spans }) => {
        // Then
        assertDeepEqual([2], handledBatches);
        spans
          .hasSingleSpanNamed('emmett.processor.handle carts-projector')
          .hasChildNamed('emmett.projection.handle carts')
          .hasNoError()
          .hasAttributes({
            [A.projection.name]: 'carts',
            [A.projection.version]: 2,
            [A.projection.handlingType]: 'async',
            [A.projection.event.count]: 2,
          })
          .hasNoAttributeStartingWith('messaging.');
      });
  });

  it('the message store on the handler context appends into the handled message flow', async () => {
    await using eventStore = getInMemoryEventStore({
      observability: {
        contextGenerator: testObservabilityContextGenerator({
          traceIds: 'store-trace',
          spanIds: 'store-span',
          messageIds: 'appended-message',
        }),
      },
    });
    const streamName = 'reaction-2';
    let metadata: AnyRecordedMessageMetadata | undefined;

    await given((config) =>
      reactor<
        AnyMessage,
        AnyRecordedMessageMetadata,
        MessageHandlerContext<
          Record<never, never>,
          { messageStore: EventStore }
        >
      >({
        processorId: 'test',
        eachMessage: async (_message, context) => {
          await context.session.messageStore.appendToStream(streamName, [
            { type: 'OrderConfirmed', kind: 'Event', data: {} },
          ]);
        },
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({ session: { messageStore: eventStore } });
        await reactor.handle(
          [
            makeMessage('OrderPlaced', {
              messageId: 'trigger-message',
              correlationId: 'flow-1',
            }),
          ],
          { session: { messageStore: eventStore } },
        );
        await reactor.close({ session: { messageStore: eventStore } });

        const { events } = await eventStore.readStream(streamName);
        metadata = events[0]?.metadata;
      })
      .then(() => {
        const { messageId, correlationId, causationId } = metadata!;

        assertDeepEqual(
          {
            messageId: 'appended-message',
            correlationId: 'flow-1',
            causationId: 'trigger-message',
          },
          { messageId, correlationId, causationId },
        );
      });
  });

  it('what a reactor appends is caused by the message it handles', async () => {
    await using eventStore = getInMemoryEventStore({
      observability: {
        contextGenerator: testObservabilityContextGenerator({
          traceIds: 'store-trace',
          spanIds: 'store-span',
          messageIds: 'appended-message',
        }),
      },
    });
    const streamName = 'reaction-1';
    let metadata: AnyRecordedMessageMetadata | undefined;

    await given((config) =>
      reactor({
        processorId: 'test',
        eachMessage: async (_message, context) => {
          await eventStore.appendToStream(
            streamName,
            [{ type: 'OrderConfirmed', kind: 'Event', data: {} }],
            { observability: withOperationScope(context.observabilityScope) },
          );
        },
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        await reactor.handle(
          [
            makeMessage('OrderPlaced', {
              messageId: 'trigger-message',
              correlationId: 'flow-1',
            }),
          ],
          {},
        );
        await reactor.close({});

        const { events } = await eventStore.readStream(streamName);
        metadata = events[0]?.metadata;
      })
      .then(() => {
        const { messageId, correlationId, causationId } = metadata!;

        assertDeepEqual(
          {
            messageId: 'appended-message',
            correlationId: 'flow-1',
            causationId: 'trigger-message',
          },
          { messageId, correlationId, causationId },
        );
      });
  });
});

describe('processors as messaging consumers', () => {
  const traceA = { traceId: 'trace-A', spanId: 'create-a' };
  const traceB = { traceId: 'trace-B', spanId: 'create-b' };
  const batchSpan = 'emmett.processor.handle cart-summary';

  const cartReactor =
    (
      eachMessage: SingleRecordedMessageHandlerWithContext<
        AnyMessage,
        AnyRecordedMessageMetadata,
        AnyMessageHandlerContext
      > = () => Promise.resolve(),
    ) =>
    (config: ObservabilityTestConfig) =>
      reactor({
        processorId: 'cart-summary',
        eachMessage,
        observability: config,
      });

  const handle = async <MessageType extends AnyMessage>(
    processor: MessageProcessor<
      MessageType,
      AnyRecordedMessageMetadata,
      AnyMessageHandlerContext
    >,
    messages: RecordedMessage<MessageType, AnyRecordedMessageMetadata>[],
  ) => {
    await processor.start({});
    await processor.handle(messages, {});
    await processor.close({});
  };

  it('records the batch spans of a reactor and a projector as CONSUMER spans with their messaging attributes', async () => {
    await given((config) => ({
      reactor: cartReactor()(config),
      projector: projector({
        processorId: 'carts-projector',
        projection: {
          name: 'carts',
          canHandle: ['ProductItemAdded'],
          handle: () => Promise.resolve(),
        },
        observability: config,
      }),
    }))
      .when(async ({ reactor, projector }) => {
        await handle(reactor, [makeMessage('ProductItemAdded')]);
        await handle(projector, [makeMessage('ProductItemAdded')]);
      })
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed(batchSpan)
          .hasKind('consumer')
          .hasAttributes({
            [A.processor.id]: 'cart-summary',
            [A.processor.type]: 'reactor',
            [A.processor.batch.message.count]: 1,
            [M.system.name]: 'emmett',
            [M.operation.name]: 'handle',
            [M.operation.type]: 'process',
            [M.consumer.group.name]: 'cart-summary',
            [M.batch.messageCount]: 1,
          });
        spans
          .hasSingleSpanNamed('emmett.processor.handle carts-projector')
          .hasKind('consumer')
          .hasAttributes({
            [A.processor.type]: 'projector',
            [M.consumer.group.name]: 'carts-projector',
            [M.batch.messageCount]: 1,
          });
      });
  });

  it('records the message span as a CONSUMER span with the facts of its message and no batch count', async () => {
    await given(
      cartReactor((_message, context) => {
        context.observabilityScope.setAttributes({ 'shop.product.id': 'p-1' });
        return Promise.resolve();
      }),
    )
      .when((reactor) =>
        handle(reactor, [
          makeMessage('ProductItemAdded', {
            messageId: 'msg-1',
            correlationId: 'corr-1',
            streamName: 'shopping_cart-123',
            streamPosition: 42n,
          }),
          makeMessage('ProductItemAdded', {
            messageId: 'msg-2',
            correlationId: 'corr-1',
            streamName: 'shopping_cart-123',
            streamPosition: 43n,
          }),
        ]),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed(
            'emmett.processor.message.handle ProductItemAdded',
            {
              attributes: { [A.message.id]: 'msg-1' },
            },
          )
          .hasKind('consumer')
          .hasAttributes({
            [A.processor.id]: 'cart-summary',
            [A.processor.type]: 'reactor',
            [A.message.id]: 'msg-1',
            [A.message.type]: 'ProductItemAdded',
            [A.stream.name]: 'shopping_cart-123',
            [A.stream.position]: 42,
            [A.message.correlationId]: 'corr-1',
            [A.message.causationId]: 'msg-1',
            [M.system.name]: 'emmett',
            [M.operation.name]: 'handle',
            [M.operation.type]: 'process',
            [M.consumer.group.name]: 'cart-summary',
            [M.message.id]: 'msg-1',
            [M.message.conversationId]: 'corr-1',
            'shop.product.id': 'p-1',
          })
          .hasNoAttributeStartingWith(M.batch.messageCount);
        spans
          .haveSpansNamed('emmett.processor.message.handle ProductItemAdded')
          .hasCount(2)
          .haveAttribute('shop.product.id', 'p-1');

        const batch = spans.hasSingleSpanNamed(batchSpan).hasAttributes({
          [A.processor.batch.message.count]: 2,
          [M.batch.messageCount]: 2,
        });
        for (const name of [
          A.message.id,
          A.message.type,
          A.stream.name,
          A.stream.position,
          M.message.id,
          M.message.conversationId,
          'shop.product.id',
        ])
          batch.hasNoAttributeStartingWith(name);
      });
  });

  it('keeps attributes the handler sets on its current span off the batch span', async () => {
    await given(
      cartReactor((_message, context) => {
        context.observabilityScope.setAttributes(
          { 'shop.product.id': 'p-1' },
          { target: 'currentSpan' },
        );
        return Promise.resolve();
      }),
    )
      .when((reactor) =>
        handle(reactor, [
          makeMessage('ProductItemAdded'),
          makeMessage('ProductItemAdded'),
        ]),
      )
      .then(({ spans }) => {
        spans
          .haveSpansNamed('emmett.processor.message.handle ProductItemAdded')
          .hasCount(2)
          .haveAttribute('shop.product.id', 'p-1');
        spans.hasSingleSpanNamed(batchSpan).hasNoAttributeStartingWith('shop.');
      });
  });

  it('gives the message span the correlation id stamped on what the handler appends, when the message has none', async () => {
    await using eventStore = getInMemoryEventStore();
    let appendedCorrelationId: string | undefined;

    await given(
      cartReactor(async (_message, context) => {
        await eventStore.appendToStream(
          'cart-summary-1',
          [{ type: 'SummaryUpdated', kind: 'Event', data: {} }],
          { observability: withOperationScope(context.observabilityScope) },
        );
      }),
    )
      .when(async (reactor) => {
        await handle(reactor, [
          makeMessage('ProductItemAdded', { messageId: 'msg-1' }),
        ]);
        const { events } = await eventStore.readStream('cart-summary-1');
        appendedCorrelationId = events[0]?.metadata.correlationId;
      })
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed(
            'emmett.processor.message.handle ProductItemAdded',
          )
          .hasAttributes({
            [A.message.correlationId]: appendedCorrelationId,
            [M.message.conversationId]: appendedCorrelationId,
          });
      });
  });

  it('records each message span in the default propagation as a root, linking the batch span and its creation context', async () => {
    await given(cartReactor())
      .when(async (reactor, config) => {
        await handle(reactor, [
          makeMessage('ProductItemAdded', { ...traceA, messageId: 'msg-1' }),
          makeMessage('ProductItemRemoved', { ...traceB, messageId: 'msg-2' }),
        ]);
        return config.tracer.spans.find((s) => s.name === batchSpan)!
          .ownContext;
      })
      .then(({ result: batchContext, spans }) => {
        spans
          .hasSingleSpanNamed(batchSpan)
          .hasNoParent()
          .hasLinks([traceA, traceB]);
        spans
          .hasSingleSpanNamed(
            'emmett.processor.message.handle ProductItemAdded',
          )
          .hasNoParent()
          .hasLinks([batchContext, traceA]);
        spans
          .hasSingleSpanNamed(
            'emmett.processor.message.handle ProductItemRemoved',
          )
          .hasNoParent()
          .hasLinks([batchContext, traceB]);
      });
  });

  for (const propagation of ['links', 'propagate'] as const) {
    it(`records a message without a trace context in ${propagation} mode as a root, linking the batch span`, async () => {
      await given(cartReactor(), { propagation })
        .when(async (reactor, config) => {
          await handle(reactor, [makeMessage('ProductItemAdded')]);
          return config.tracer.spans.find((s) => s.name === batchSpan)!
            .ownContext;
        })
        .then(({ result: batchContext, spans }) => {
          spans
            .hasSingleSpanNamed(
              'emmett.processor.message.handle ProductItemAdded',
            )
            .hasNoParent()
            .hasLinks([batchContext]);
        });
    });
  }

  it('records the batch span of a projector as a root linking every creation context', async () => {
    await given((config) =>
      projector({
        processorId: 'carts-projector',
        projection: {
          name: 'carts',
          canHandle: ['ProductItemAdded', 'ProductItemRemoved'],
          handle: () => Promise.resolve(),
        },
        observability: config,
      }),
    )
      .when((projector) =>
        handle(projector, [
          makeMessage('ProductItemAdded', traceA),
          makeMessage('ProductItemRemoved', traceB),
        ]),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.processor.handle carts-projector')
          .hasNoParent()
          .hasLinks([traceA, traceB]);
      });
  });

  it('nests a child scope the handler starts under the message span, with no link', async () => {
    await given(
      cartReactor((_message, context) =>
        context.observabilityScope.scope(
          spanDefinition('shop.summary.update'),
          () => Promise.resolve(),
        ),
      ),
    )
      .when((reactor) =>
        handle(reactor, [makeMessage('ProductItemAdded', traceA)]),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('shop.summary.update')
          .hasParentSpanNamed(
            'emmett.processor.message.handle ProductItemAdded',
          )
          .hasLinks([]);
      });
  });

  it('records each message span in propagate mode as a child of its creation context, linking the batch span', async () => {
    await given(
      cartReactor((_message, context) =>
        context.observabilityScope.scope(
          spanDefinition('shop.summary.update'),
          () => Promise.resolve(),
        ),
      ),
      {
        propagation: 'propagate' as const,
      },
    )
      .when(async (reactor, config) => {
        await handle(reactor, [
          makeMessage('ProductItemAdded', traceA),
          makeMessage('ProductItemRemoved', traceB),
        ]);
        return config.tracer.spans.find((s) => s.name === batchSpan)!
          .ownContext;
      })
      .then(({ result: batchContext, spans }) => {
        spans.hasSingleSpanNamed(batchSpan).hasLinks([traceA, traceB]);
        spans
          .hasSingleSpanNamed(
            'emmett.processor.message.handle ProductItemAdded',
          )
          .hasParent(traceA)
          .hasLinks([batchContext]);
        spans
          .hasSingleSpanNamed(
            'emmett.processor.message.handle ProductItemRemoved',
          )
          .hasParent(traceB)
          .hasLinks([batchContext]);
        spans
          .hasSingleSpanNamed('shop.summary.update', {
            parentSpanNamed: 'emmett.processor.message.handle ProductItemAdded',
          })
          .hasLinks([]);
      });
  });

  it('records the batch span of a projector in propagate mode linking every creation context', async () => {
    await given(
      (config) =>
        projector({
          processorId: 'carts-projector',
          projection: {
            name: 'carts',
            canHandle: ['ProductItemAdded', 'ProductItemRemoved'],
            handle: () => Promise.resolve(),
          },
          observability: config,
        }),
      { propagation: 'propagate' as const },
    )
      .when((projector) =>
        handle(projector, [
          makeMessage('ProductItemAdded', traceA),
          makeMessage('ProductItemRemoved', traceB),
        ]),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.processor.handle carts-projector')
          .hasLinks([traceA, traceB]);
      });
  });
});

describe('processor message span in the console', () => {
  it('shows the message id and correlation id of the handled message on the console line in simple mode', async () => {
    const lines: string[] = [];
    const log = vi
      .spyOn(console, 'log')
      .mockImplementation((line: string) => void lines.push(line));
    onTestFinished(() => log.mockRestore());

    const processor = reactor({
      processorId: 'cart-summary',
      eachMessage: () => Promise.resolve(),
      observability: {
        tracer: consoleTracer({ mode: 'simple', suppressLogs: true }),
      },
    });
    await processor.start({});
    await processor.handle(
      [
        makeMessage('ProductItemAdded', {
          messageId: 'msg-1',
          correlationId: 'corr-1',
        }),
      ],
      {},
    );
    await processor.close({});

    const messageSpanLine = lines.find((line) =>
      line.startsWith(
        '[span] emmett.processor.message.handle ProductItemAdded',
      ),
    );
    assertThatArray(
      (messageSpanLine ?? '').split(' ').filter((part) => part.includes('=')),
    ).containsElements([
      `${A.message.id}=msg-1`,
      `${A.message.correlationId}=corr-1`,
    ]);
  });
});

describe('processor start observability', () => {
  const S = EmmettSpans.processor;
  const processorIds = {
    [A.processor.id]: 'orders',
    [A.processor.instanceId]: 'orders-1',
    [A.processor.type]: 'reactor',
  };

  it('starting a processor opens an emmett.processor.start span with processor ids', async () => {
    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        eachMessage: () => Promise.resolve(),
        observability: config,
      }),
    )
      .when((reactor) => reactor.start({}))
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.start.operation)
          .hasNoParent()
          .hasAttributes({ ...processorIds, [A.scope.main]: true }),
      );
  });

  it('starting a processor logs one Processor started at info with start.from BEGINNING', async () => {
    const started = {
      ...processorIds,
      [A.processor.start.from]: 'BEGINNING',
      [A.processor.checkpoint.last]: undefined,
    };

    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        eachMessage: () => Promise.resolve(),
        observability: config,
      }),
    )
      .when((reactor) => reactor.start({}))
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.start.operation)
          .hasAttributes(started)
          .logged('info', 'emmett.processor.start.completed', {
            attributes: started,
          })
          .loggedCount(1),
      );
  });

  it('starting a processor from END logs Processor started with start.from END', async () => {
    const started = {
      ...processorIds,
      [A.processor.start.from]: 'END',
      [A.processor.checkpoint.last]: undefined,
    };

    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        eachMessage: () => Promise.resolve(),
        startFrom: 'END',
        observability: config,
      }),
    )
      .when((reactor) => reactor.start({}))
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.start.operation)
          .hasAttributes(started)
          .logged('info', 'emmett.processor.start.completed', {
            attributes: started,
          })
          .loggedCount(1),
      );
  });

  it('starting a processor from a configured checkpoint logs Processor started with start.from checkpoint and the checkpoint', async () => {
    const checkpoint = ProcessorCheckpoint('42');
    const started = {
      ...processorIds,
      [A.processor.start.from]: 'checkpoint',
      [A.processor.checkpoint.last]: checkpoint,
    };

    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        eachMessage: () => Promise.resolve(),
        startFrom: { lastCheckpoint: checkpoint },
        observability: config,
      }),
    )
      .when((reactor) => reactor.start({}))
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.start.operation)
          .hasAttributes(started)
          .logged('info', 'emmett.processor.start.completed', {
            attributes: started,
          })
          .loggedCount(1),
      );
  });

  it('starting a processor from a stored checkpoint logs Processor started with start.from checkpoint and the checkpoint', async () => {
    const checkpoint = ProcessorCheckpoint('42');
    const started = {
      ...processorIds,
      [A.processor.start.from]: 'checkpoint',
      [A.processor.checkpoint.last]: checkpoint,
    };

    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        eachMessage: () => Promise.resolve(),
        checkpoints: {
          read: () => Promise.resolve({ lastCheckpoint: checkpoint }),
          store: () => Promise.resolve({ success: true, newCheckpoint: null }),
          reset: () => Promise.resolve({ success: true, newCheckpoint: null }),
        },
        observability: config,
      }),
    )
      .when((reactor) => reactor.start({}))
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.start.operation)
          .hasAttributes(started)
          .logged('info', 'emmett.processor.start.completed', {
            attributes: started,
          })
          .loggedCount(1),
      );
  });

  it('start steps are recorded as spans, and only the completed start is logged', async () => {
    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        eachMessage: () => Promise.resolve(),
        lock: {
          lock: {
            tryAcquire: () => Promise.resolve(true),
            release: () => Promise.resolve(),
          },
        },
        hooks: { onStart: () => Promise.resolve() },
        observability: config,
      }),
    )
      .when((reactor) => reactor.start({}))
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed(S.start.operation)
          .hasAttribute(A.processor.start.result, 'started')
          .logged('info', 'emmett.processor.start.completed', {
            attributes: processorIds,
          })
          .loggedCount(1);
        spans
          .hasSingleSpanNamed(S.lock.acquire.operation)
          .hasParentSpanNamed(S.start.operation);
        spans
          .hasSingleSpanNamed(S.hooks.onStart.operation)
          .hasParentSpanNamed(S.start.operation);
      });
  });

  it("the start span is a child of the caller's scope when one is given", async () => {
    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        eachMessage: () => Promise.resolve(),
        observability: config,
      }),
    )
      .when((reactor, config) =>
        ObservabilityScope({ ...config, attributePrefix: 'emmett' }).startScope(
          spanDefinition('test.caller'),
          (scope) => reactor.start({ observabilityScope: scope }),
        ),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.start.operation)
          .hasParentSpanNamed('test.caller')
          .logged('info', 'emmett.processor.start.completed'),
      );
  });

  it('a second start while active is a no-op and opens no second start span', async () => {
    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        eachMessage: () => Promise.resolve(),
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        return reactor.start({});
      })
      .then(({ result: position, spans }) => {
        assertDeepEqual(undefined, position);
        spans
          .hasSingleSpanNamed(S.start.operation)
          .hasAttributes({
            ...processorIds,
            [A.processor.start.result]: 'started',
          })
          .logged('info', 'emmett.processor.start.completed');
      });
  });
});

describe('processor start steps observability', () => {
  const S = EmmettSpans.processor;
  const lock = {
    tryAcquire: () => Promise.resolve(true),
    release: () => Promise.resolve(),
  };

  it('lock acquisition runs in an acquire_lock span under the start span', async () => {
    await given((config) =>
      reactor({
        processorId: 'orders',
        eachMessage: () => Promise.resolve(),
        lock: {
          lock: {
            ...lock,
            tryAcquire: (context) => {
              context.observabilityScope.log(
                LogEvent.debug('test.lock_attempt', { body: 'lock attempt' }),
              );
              return Promise.resolve(true);
            },
          },
        },
        observability: config,
      }),
    )
      .when((reactor) => reactor.start({}))
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.lock.acquire.operation)
          .hasParentSpanNamed(S.start.operation)
          .logged('debug', 'test.lock_attempt')
          .loggedCount(1),
      );
  });

  it('the onStart hook runs in a hooks.on_start span and receives that scope', async () => {
    await given((config) =>
      reactor({
        processorId: 'orders',
        eachMessage: () => Promise.resolve(),
        hooks: {
          onStart: (context) => {
            context.observabilityScope.log(
              LogEvent.info('test.hook_ran', { body: 'hook ran' }),
            );
            return Promise.resolve();
          },
        },
        observability: config,
      }),
    )
      .when((reactor) => reactor.start({}))
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.hooks.onStart.operation)
          .hasParentSpanNamed(S.start.operation)
          .logged('info', 'test.hook_ran')
          .loggedCount(1),
      );
  });

  it('reading the checkpoint runs in a read_checkpoint span carrying the checkpoint', async () => {
    const checkpoint = ProcessorCheckpoint('42');

    await given((config) =>
      reactor({
        processorId: 'orders',
        eachMessage: () => Promise.resolve(),
        checkpoints: {
          read: () => Promise.resolve({ lastCheckpoint: checkpoint }),
          store: () => Promise.resolve({ success: true, newCheckpoint: null }),
          reset: () => Promise.resolve({ success: true, newCheckpoint: null }),
        },
        observability: config,
      }),
    )
      .when((reactor) => reactor.start({}))
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.checkpoint.read.operation)
          .hasParentSpanNamed(S.start.operation)
          .hasAttributes({ [A.processor.checkpoint.last]: checkpoint })
          .noLogs(),
      );
  });

  it('reading an empty checkpoint leaves the read_checkpoint span without a checkpoint', async () => {
    await given((config) =>
      reactor({
        processorId: 'orders',
        eachMessage: () => Promise.resolve(),
        checkpoints: {
          read: () => Promise.resolve({ lastCheckpoint: null }),
          store: () => Promise.resolve({ success: true, newCheckpoint: null }),
          reset: () => Promise.resolve({ success: true, newCheckpoint: null }),
        },
        observability: config,
      }),
    )
      .when((reactor) => reactor.start({}))
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.checkpoint.read.operation)
          .hasParentSpanNamed(S.start.operation)
          .hasAttributes({ [A.processor.checkpoint.last]: undefined }),
      );
  });

  it('no acquire_lock, hooks.on_start or read_checkpoint span is created when the processor has none of them', async () => {
    await given((config) =>
      reactor({
        processorId: 'orders',
        eachMessage: () => Promise.resolve(),
        observability: config,
      }),
    )
      .when((reactor) => reactor.start({}))
      .then(({ spans }) => {
        spans.haveSpansNamed(S.start.operation).hasCount(1);
        spans.haveSpansNamed(S.lock.acquire.operation).hasCount(0);
        spans.haveSpansNamed(S.hooks.onStart.operation).hasCount(0);
        spans.haveSpansNamed(S.checkpoint.read.operation).hasCount(0);
      });
  });

  it('a failing onStart hook fails its span and the start span and logs nothing', async () => {
    const failure = new Error('hook failed');

    await given((config) =>
      reactor({
        processorId: 'orders',
        eachMessage: () => Promise.resolve(),
        hooks: { onStart: () => Promise.reject(failure) },
        observability: config,
      }),
    )
      .when((reactor) => reactor.start({}))
      .thenThrows(({ spans, error }) => {
        assertDeepEqual(failure, error);
        spans
          .hasSingleSpanNamed(S.hooks.onStart.operation)
          .hasParentSpanNamed(S.start.operation)
          .hasError(failure)
          .noLogs();
        spans.hasSingleSpanNamed(S.start.operation).hasError(failure).noLogs();
      });
  });
});

describe('processor close observability', () => {
  const S = EmmettSpans.processor;
  const processorIds = {
    [A.processor.id]: 'orders',
    [A.processor.instanceId]: 'orders-1',
    [A.processor.type]: 'reactor',
  };

  it('a close opens one emmett.processor.close span with processor ids, also when it is closed again', async () => {
    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        eachMessage: () => Promise.resolve(),
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        await reactor.close({});
      })
      .then(({ spans }) =>
        spans
          .haveSpansNamed(S.close.operation)
          .hasCount(1)
          .haveAttributes({ ...processorIds, [A.scope.main]: true }),
      );
  });

  it('a clean close logs Processor stopped once inside the close span', async () => {
    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        eachMessage: () => Promise.resolve(),
        observability: config,
      }),
    )
      .when((reactor) => reactor.start({}))
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed(S.close.operation)
          .logged('info', 'emmett.processor.close.completed', {
            attributes: processorIds,
          })
          .loggedCount(1);
      });
  });

  it('the lock is released in a release_lock span under the stop span before close and onClose run', async () => {
    const steps: string[] = [];

    await given((config) =>
      reactor({
        processorId: 'orders',
        eachMessage: () => Promise.resolve(),
        lock: {
          lock: {
            tryAcquire: () => Promise.resolve(true),
            release: (context) => {
              steps.push('release');
              context.observabilityScope.log(
                LogEvent.debug('test.lock_released', { body: 'lock released' }),
              );
              return Promise.resolve();
            },
          },
        },
        hooks: {
          onClose: () => {
            steps.push('onClose');
            return Promise.resolve();
          },
        },
        observability: config,
      }),
    )
      .when((reactor) => reactor.start({}))
      .then(({ spans }) => {
        assertDeepEqual(['release', 'onClose'], steps);
        spans.hasSingleSpanNamed(S.stop.operation);
        spans.hasSingleSpanNamed(S.close.operation);
        spans
          .hasSingleSpanNamed(S.lock.release.operation)
          .hasParentSpanNamed(S.stop.operation)
          .logged('debug', 'test.lock_released')
          .loggedCount(1);
      });
  });

  it('stopping a started processor opens one emmett.processor.stop span with processor ids', async () => {
    await given((config) =>
      reactor({
        processorId: 'p0',
        processorInstanceId: 'p0-1',
        eachMessage: () => Promise.resolve(),
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        await reactor.stop({});
        await reactor.stop({});
      })
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.stop.operation)
          .hasAttributes({
            [A.processor.id]: 'p0',
            [A.processor.instanceId]: 'p0-1',
            [A.processor.type]: 'reactor',
            [A.scope.main]: true,
          })
          .hasNoAttributeStartingWith('messaging.'),
      );
  });

  it('closing a processor that never acquired a lock creates no release_lock span', async () => {
    await given((config) =>
      reactor({
        processorId: 'orders',
        eachMessage: () => Promise.resolve(),
        hooks: { onClose: () => Promise.resolve() },
        observability: config,
      }),
    )
      .when((reactor) => reactor.start({}))
      .then(({ spans }) => {
        spans.haveSpansNamed(S.start.operation).hasCount(1);
        spans.haveSpansNamed(S.close.operation).hasCount(1);
        spans.haveSpansNamed(S.lock.release.operation).hasCount(0);
      });
  });

  it("the close span is a child of the caller's scope when one is given", async () => {
    await given((config) =>
      reactor({
        processorId: 'orders',
        eachMessage: () => Promise.resolve(),
        observability: config,
      }),
    )
      .when(async (reactor, config) => {
        await reactor.start({});
        await ObservabilityScope({
          ...config,
          attributePrefix: 'emmett',
        }).startScope(spanDefinition('test.caller'), (scope) =>
          reactor.close({ observabilityScope: scope }),
        );
      })
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.close.operation, {
            parentSpanNamed: 'test.caller',
          })
          .logged('info', 'emmett.processor.close.completed'),
      );
  });

  it('closes the processing scope inside emmett.processor.close after hooks.onClose and records scope close failures on the span', async () => {
    const steps: string[] = [];
    const scopeError = new Error('pool close failed');
    const processingScope = Object.assign(
      async <Result>(
        handler: (context: MessageHandlerContext) => Result | Promise<Result>,
        partialContext: PartialHandlerContext<MessageHandlerContext>,
      ) =>
        handler({
          ...partialContext,
          session: {},
          observabilityScope: partialContext.observabilityScope ?? noopScope,
        }),
      {
        close: () => {
          steps.push('scopeClose');
          return Promise.reject(scopeError);
        },
      },
    );

    await given((config) =>
      reactor({
        processorId: 'orders',
        eachMessage: () => Promise.resolve(),
        processingScope,
        hooks: {
          onClose: () => {
            steps.push('onClose');
            return Promise.resolve();
          },
        },
        observability: config,
      }),
    )
      .when(async (processor) => {
        await processor.start({});
        await processor.stop({});
        assertDeepEqual([], steps);
        await assertThrowsAsync(
          () => processor.close({}),
          (error) => error === scopeError,
        );
        await processor.close({});
      })
      .then(({ spans }) => {
        assertDeepEqual(['onClose', 'scopeClose'], steps);
        spans
          .hasSingleSpanNamed(S.close.operation)
          .hasError(scopeError)
          .logged('error', 'emmett.processor.close.exception');
      });
  });

  it('still closes the processing scope when hooks.onClose throws and rejects with AggregateError when both fail', async () => {
    const hookError = new Error('hook close failed');
    const scopeError = new Error('scope close failed');
    const steps: string[] = [];
    const processingScope = Object.assign(
      async <Result>(
        handler: (context: MessageHandlerContext) => Result | Promise<Result>,
        partialContext: PartialHandlerContext<MessageHandlerContext>,
      ) =>
        handler({
          ...partialContext,
          session: {},
          observabilityScope: partialContext.observabilityScope ?? noopScope,
        }),
      {
        close: () => {
          steps.push('scopeClose');
          return Promise.reject(scopeError);
        },
      },
    );

    await given((config) =>
      reactor({
        processorId: 'orders',
        eachMessage: () => Promise.resolve(),
        processingScope,
        hooks: {
          onClose: () => {
            steps.push('onClose');
            return Promise.reject(hookError);
          },
        },
        observability: config,
      }),
    )
      .when(async (processor) => {
        const failure = await assertThrowsAsync<AggregateError>(
          () => processor.close({}),
          (error) => error instanceof AggregateError,
        );
        return failure.errors as unknown[];
      })
      .then(({ result: errors, spans }) => {
        assertDeepEqual(['onClose', 'scopeClose'], steps);
        assertDeepEqual([hookError, scopeError], errors);
        spans
          .hasSingleSpanNamed(S.close.operation)
          .logged('error', 'emmett.processor.close.exception');
      });
  });
});

describe('processor failure observability', () => {
  const processorIds = {
    [A.processor.id]: 'orders',
    [A.processor.instanceId]: 'orders-1',
    [A.processor.type]: 'reactor',
  };
  const checkpointBefore = ProcessorCheckpoint('2');
  const failingMessage = makeMessage('OrderPlaced', {
    messageId: 'message-1',
    streamName: 'order-1',
    streamPosition: 3n,
    checkpoint: ProcessorCheckpoint('3'),
  });

  it('a failing message handler logs one error with message and processor attributes and stops the processor', async () => {
    const failure = new EmmettError('boom');

    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        startFrom: { lastCheckpoint: checkpointBefore },
        eachMessage: () => Promise.reject(failure),
        observability: config,
      }),
    )
      .when(async (reactor, config) => {
        await reactor.start({});
        const result = await reactor.handle([failingMessage], {});
        return {
          result,
          isActive: reactor.isActive,
          logAttributeNames: () =>
            config.tracer.spans.flatMap((span) =>
              span.logs.flatMap((log) =>
                Object.keys(log.data.attributes ?? {}),
              ),
            ),
        };
      })
      .then(({ result: { logAttributeNames, ...result }, spans }) => {
        assertDeepEqual(
          {
            result: {
              type: 'STOP',
              reason: 'Error during message processing',
              error: failure,
              lastSuccessfulMessage: undefined,
            },
            isActive: false,
          },
          result,
        );
        assertDeepEqual(
          [],
          logAttributeNames().filter((name) => name.startsWith('messaging.')),
        );
        spans
          .hasSingleSpanNamed('emmett.processor.message.handle OrderPlaced')
          .logged('error', 'emmett.processor.message.handle.exception', {
            attributes: {
              ...processorIds,
              [A.message.type]: 'OrderPlaced',
              [A.message.id]: 'message-1',
              [A.stream.name]: 'order-1',
              [A.stream.position]: 3,
              [A.processor.checkpoint.before]: checkpointBefore,
            },
          })
          .loggedCount(1);
      });
  });

  it('the message failure log is named emmett.processor.message.exception and carries the error', async () => {
    const failure = new EmmettError('boom');

    await given((config) =>
      reactor({
        processorId: 'orders',
        eachMessage: () => Promise.reject(failure),
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        await reactor.handle([failingMessage], {});
      })
      .then(({ spans }) =>
        spans
          .loggedCount(1, 'error')
          .logged('error', 'emmett.processor.message.handle.exception', {
            error: failure,
          }),
      );
  });

  it('the message span of a failing handler has error status', async () => {
    const failure = new EmmettError('boom');

    await given((config) =>
      reactor({
        processorId: 'orders',
        eachMessage: () => Promise.reject(failure),
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        await reactor.handle([failingMessage], {});
      })
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.processor.message.handle OrderPlaced')
          .hasError(failure),
      );
  });

  it('a failing checkpoint store logs one error and stops the processor', async () => {
    const failure = new EmmettError('store failed');

    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        eachMessage: () => Promise.resolve(),
        checkpoints: {
          read: () => Promise.resolve({ lastCheckpoint: null }),
          store: () => Promise.reject(failure),
          reset: () => Promise.resolve({ success: true, newCheckpoint: null }),
        },
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        const result = await reactor.handle([failingMessage], {});
        return { result, isActive: reactor.isActive };
      })
      .then(({ result: { result, isActive }, spans }) => {
        assertDeepEqual(
          {
            type: 'STOP',
            reason: 'Error during message processing',
            error: failure,
          },
          result,
        );
        assertDeepEqual(false, isActive);
        spans.loggedCount(1, 'error');
        spans
          .hasSingleSpanNamed('emmett.processor.handle orders')
          .hasStatus('error')
          .hasAttributes({
            'error.type': 'EmmettError',
            [A.processor.result]: 'stop',
          })
          .logged('error', 'emmett.processor.handle.exception', {
            attributes: processorIds,
          });
      });
  });

  it('exactly one error log is written per failure', async () => {
    await given((config) =>
      reactor({
        processorId: 'orders',
        eachMessage: () => Promise.reject(new Error('boom')),
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        await reactor.handle([failingMessage], {});
      })
      .then(({ spans }) => spans.loggedCount(1, 'error'));
  });

  it('a retried batch links the message spans of its attempts to one processor.handle span', async () => {
    const scheduler = Scheduler.fixed();
    const failure = new EmmettError('boom');
    let attempts = 0;

    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        retry: { retries: 2, minTimeout: 1, factor: 1 },
        eachMessage: () =>
          ++attempts === 1 ? Promise.reject(failure) : Promise.resolve(),
        observability: config,
        scheduler,
      }),
    )
      .when(async (reactor, config) => {
        await reactor.start({});
        const result = await scheduler.advanceUntil(
          reactor.handle([failingMessage], {}),
        );
        return {
          result,
          isActive: reactor.isActive,
          batchContext: config.tracer.spans.find(
            (span) => span.name === 'emmett.processor.handle orders',
          )!.ownContext,
        };
      })
      .then(({ result: attempt, spans, metrics }) => {
        assertDeepEqual(undefined, attempt.result);
        assertDeepEqual(true, attempt.isActive);
        spans
          .hasSingleSpanNamed('emmett.processor.handle orders')
          .hasNoError()
          .noLogs()
          .hasAttributes({
            [A.scope.main]: true,
            [A.processor.id]: 'orders',
            [A.processor.type]: 'reactor',
            [A.processor.batch.message.count]: 1,
            [A.processor.batch.message.types]: ['OrderPlaced'],
            [A.processor.result]: 'ack',
            [M.batch.messageCount]: 1,
          });
        spans
          .haveSpansNamed('emmett.processor.message.handle OrderPlaced')
          .hasCount(2)
          .haveAttributes({
            [A.processor.id]: 'orders',
            [A.processor.type]: 'reactor',
            [M.operation.type]: 'process',
            [M.message.id]: 'message-1',
          });
        spans
          .hasSingleSpanNamed('emmett.processor.message.handle OrderPlaced', {
            attributes: { [A.processor.retry.attempt]: 1 },
          })
          .hasNoParent()
          .hasLinks([attempt.batchContext])
          .hasError(failure)
          .logged('warn', 'emmett.processor.message.handle.retry', {
            body: 'Processor retrying: message handling failed',
            attributes: { [A.processor.retry.attempt]: 1 },
            error: failure,
          })
          .loggedCount(1);
        spans
          .hasSingleSpanNamed('emmett.processor.message.handle OrderPlaced', {
            attributes: { [A.processor.retry.attempt]: 2 },
          })
          .hasNoParent()
          .hasLinks([attempt.batchContext])
          .hasNoError()
          .noLogs();
        metrics
          .haveHistogramNamed(EmmettMetrics.processor.handle.duration.name)
          .recordedTimes(1)
          .hasAttributes({
            [A.processor.id]: 'orders',
            [A.processor.type]: 'reactor',
          });
      });
  });

  it('a message that failed with a transient error is retried by default, with the retry logged in its message span', async () => {
    const scheduler = Scheduler.fixed();
    const failure = new TransientError('Lost');
    let attempts = 0;

    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        eachMessage: () =>
          ++attempts === 1 ? Promise.reject(failure) : Promise.resolve(),
        observability: config,
        scheduler,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        const result = await scheduler.advanceUntil(
          reactor.handle([failingMessage], {}),
        );
        return { result, isActive: reactor.isActive };
      })
      .then(({ result: attempt, spans }) => {
        assertDeepEqual(undefined, attempt.result);
        assertDeepEqual(true, attempt.isActive);
        spans
          .hasSingleSpanNamed('emmett.processor.handle orders')
          .hasNoError()
          .noLogs();
        spans
          .hasSingleSpanNamed('emmett.processor.message.handle OrderPlaced', {
            attributes: { [A.processor.retry.attempt]: 1 },
          })
          .logged('warn', 'emmett.processor.message.handle.retry', {
            attributes: { [A.processor.retry.attempt]: 1 },
            error: failure,
          })
          .loggedCount(1);
        spans
          .hasSingleSpanNamed('emmett.processor.message.handle OrderPlaced', {
            attributes: { [A.processor.retry.attempt]: 2 },
          })
          .noLogs();
      });
  });

  it('a retried batch reads its checkpoint again in an emmett.processor.read_checkpoint span inside processor.handle', async () => {
    const scheduler = Scheduler.fixed();
    let attempts = 0;

    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        checkpoints: 'DISABLED',
        eachMessage: () =>
          ++attempts === 1
            ? Promise.reject(new TransientError('Lost'))
            : Promise.resolve(),
        observability: config,
        scheduler,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        await scheduler.advanceUntil(reactor.handle([failingMessage], {}));
      })
      .then(({ spans }) => {
        spans
          .haveSpansNamed(EmmettSpans.processor.checkpoint.read.operation)
          .hasCount(2);
        spans
          .hasSingleSpanNamed('emmett.processor.handle orders')
          .hasChildNamed(EmmettSpans.processor.checkpoint.read.operation);
      });
  });

  it('a failed batch that will not be retried records why on its processor.handle span', async () => {
    const failure = new EmmettError('boom');

    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        eachBatch: () => Promise.reject(failure),
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        await reactor.handle([failingMessage], {});
      })
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.processor.handle orders')
          .hasAttributes({
            [A.processor.retry.attempt]: 1,
            [A.processor.retry.decision]: 'not_retryable',
          });
      });
  });

  it('a failed batch with no attempts left records that on its processor.handle span', async () => {
    const scheduler = Scheduler.fixed();
    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        retry: { retries: 1, minTimeout: 1, factor: 1 },
        eachBatch: () => Promise.reject(new EmmettError('boom')),
        observability: config,
        scheduler,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        await scheduler.advanceUntil(reactor.handle([failingMessage], {}));
      })
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.processor.handle orders')
          .hasAttributes({
            [A.processor.retry.attempt]: 2,
            [A.processor.retry.decision]: 'attempts_exhausted',
          });
      });
  });

  it('a batch that fails every attempt has one processor.handle span with the error and stops the processor', async () => {
    const scheduler = Scheduler.fixed();
    const failure = new EmmettError('batch failed');

    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        retry: { retries: 1, minTimeout: 1, factor: 1 },
        eachBatch: () => Promise.reject(failure),
        observability: config,
        scheduler,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        const result = await scheduler.advanceUntil(
          reactor.handle([failingMessage], {}),
        );
        return { result, isActive: reactor.isActive };
      })
      .then(({ result: { result, isActive }, spans, metrics }) => {
        assertDeepEqual(
          {
            type: 'STOP',
            reason: 'Error during message processing',
            error: failure,
          },
          result,
        );
        assertDeepEqual(false, isActive);
        spans
          .hasSingleSpanNamed('emmett.processor.handle orders')
          .hasStatus('error')
          .hasAttributes({
            'error.type': 'EmmettError',
            [A.processor.result]: 'stop',
          })
          .logged('warn', 'emmett.processor.handle.retry', {
            attributes: {
              ...processorIds,
              [A.processor.batch.message.count]: 1,
              [A.processor.retry.attempt]: 1,
            },
          })
          .logged('error', 'emmett.processor.handle.exception', {
            attributes: {
              ...processorIds,
              [A.processor.batch.message.count]: 1,
            },
          })
          .hasAttributes({
            [A.processor.retry.attempt]: 2,
            [A.processor.retry.decision]: 'attempts_exhausted',
          })
          .loggedCount(2)
          .hasAttributes({
            [A.scope.main]: true,
            [A.processor.id]: 'orders',
            [A.processor.type]: 'reactor',
            [A.processor.batch.message.count]: 1,
            [A.processor.batch.message.types]: ['OrderPlaced'],
            [M.batch.messageCount]: 1,
          });
        metrics
          .haveHistogramNamed(EmmettMetrics.processor.handle.duration.name)
          .recordedTimes(1)
          .hasAttributes({
            [A.processor.id]: 'orders',
            [A.processor.type]: 'reactor',
          });
      });
  });

  it('a processor with zero retries fails like one without a retry policy', async () => {
    const failure = new EmmettError('batch failed');

    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        retry: { retries: 0 },
        eachBatch: () => Promise.reject(failure),
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        return reactor.handle([failingMessage], {});
      })
      .then(({ result, spans }) => {
        assertDeepEqual(
          {
            type: 'STOP',
            reason: 'Error during message processing',
            error: failure,
          },
          result,
        );
        spans
          .hasSingleSpanNamed('emmett.processor.handle orders')
          .hasStatus('error')
          .hasAttributes({
            'error.type': 'EmmettError',
            [A.processor.result]: 'stop',
          })
          .logged('error', 'emmett.processor.handle.exception', {
            attributes: {
              ...processorIds,
              [A.processor.batch.message.count]: 1,
            },
          })
          .loggedCount(1);
      });
  });

  it('a failing eachBatch handler logs one error with batch attributes and stops the processor', async () => {
    const failure = new EmmettError('batch failed');

    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        startFrom: { lastCheckpoint: checkpointBefore },
        eachBatch: () => Promise.reject(failure),
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        const result = await reactor.handle(
          [
            makeMessage('OrderPlaced', {
              checkpoint: ProcessorCheckpoint('3'),
            }),
            makeMessage('OrderPaid', { checkpoint: ProcessorCheckpoint('4') }),
          ],
          {},
        );
        return { result, isActive: reactor.isActive };
      })
      .then(({ result, spans }) => {
        assertDeepEqual(
          {
            result: {
              type: 'STOP',
              reason: 'Error during message processing',
              error: failure,
            },
            isActive: false,
          },
          result,
        );
        spans
          .hasSingleSpanNamed('emmett.processor.handle orders')
          .hasStatus('error')
          .hasAttributes({
            'error.type': 'EmmettError',
            [A.processor.result]: 'stop',
          })
          .logged('error', 'emmett.processor.handle.exception', {
            attributes: {
              ...processorIds,
              [A.processor.batch.message.count]: 2,
              [A.processor.batch.checkpoint.first]: '3',
              [A.processor.batch.checkpoint.last]: '4',
              [A.processor.checkpoint.before]: checkpointBefore,
            },
          })
          .hasAttribute(A.processor.retry.decision, 'not_retryable')
          .loggedCount(1);
      });
  });

  it('exactly one error log is written per batch failure', async () => {
    const failure = new EmmettError('batch failed');

    await given((config) =>
      reactor({
        processorId: 'orders',
        eachBatch: () => Promise.reject(failure),
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        await reactor.handle([failingMessage], {});
      })
      .then(({ spans }) =>
        spans
          .loggedCount(1, 'error')
          .logged('error', 'emmett.processor.handle.exception', {
            error: failure,
          }),
      );
  });
});

describe('processor result and failure status', () => {
  const productItemAdded = makeMessage('ProductItemAdded', {
    messageId: 'msg-1',
    checkpoint: ProcessorCheckpoint('14'),
  });
  const cartConfirmed = makeMessage('ShoppingCartConfirmed', {
    messageId: 'msg-2',
    checkpoint: ProcessorCheckpoint('15'),
  });
  const durationName = EmmettMetrics.processor.handle.duration.name;

  it('records ack, the batch message types and no failure when the handler returns nothing', async () => {
    await given((config) =>
      reactor({
        processorId: 'cart-summary',
        eachMessage: () => Promise.resolve(),
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        await reactor.handle([productItemAdded, cartConfirmed], {});
      })
      .then(({ spans, metrics }) => {
        spans
          .hasSingleSpanNamed('emmett.processor.handle cart-summary')
          .hasStatus('unset')
          .hasAttributes({
            [A.processor.result]: 'ack',
            [A.processor.batch.message.types]: [
              'ProductItemAdded',
              'ShoppingCartConfirmed',
            ],
          });
        metrics
          .haveHistogramNamed(durationName)
          .hasAttribute('error.type', undefined);
      });
  });

  it('records skip when the handler skips a message', async () => {
    await given((config) =>
      reactor({
        processorId: 'cart-summary',
        eachMessage: () => Promise.resolve(MessageProcessor.result.skip()),
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        await reactor.handle([productItemAdded], {});
      })
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.processor.handle cart-summary')
          .hasStatus('unset')
          .hasAttribute(A.processor.result, 'skip'),
      );
  });

  it('records stop and leaves the status unset when the handler stops without an error', async () => {
    await given((config) =>
      reactor({
        processorId: 'cart-summary',
        eachMessage: () => Promise.resolve(MessageProcessor.result.stop()),
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        await reactor.handle([productItemAdded], {});
      })
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.processor.handle cart-summary')
          .hasStatus('unset')
          .hasAttribute(A.processor.result, 'stop'),
      );
  });

  it('marks the message and batch spans failed when the handler throws', async () => {
    await given((config) =>
      reactor({
        processorId: 'cart-summary',
        eachMessage: () => Promise.reject(new EmmettError('boom')),
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        await reactor.handle([productItemAdded], {});
      })
      .then(({ spans, metrics }) => {
        spans
          .hasSingleSpanNamed(
            'emmett.processor.message.handle ProductItemAdded',
          )
          .hasStatus('error')
          .hasAttribute('error.type', 'EmmettError');
        spans
          .hasSingleSpanNamed('emmett.processor.handle cart-summary')
          .hasStatus('error')
          .hasAttribute('error.type', 'EmmettError');
        metrics
          .haveHistogramNamed(durationName)
          .hasAttribute('error.type', 'EmmettError');
      });
  });

  it('marks the message and batch spans failed when the handler returns stop with an error', async () => {
    await given((config) =>
      reactor({
        processorId: 'cart-summary',
        eachMessage: () =>
          Promise.resolve(
            MessageProcessor.result.stop({ error: new EmmettError('boom') }),
          ),
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        await reactor.handle([productItemAdded], {});
      })
      .then(({ spans, metrics }) => {
        spans
          .hasSingleSpanNamed(
            'emmett.processor.message.handle ProductItemAdded',
          )
          .hasStatus('error')
          .hasAttribute('error.type', 'EmmettError');
        spans
          .hasSingleSpanNamed('emmett.processor.handle cart-summary')
          .hasStatus('error')
          .hasAttributes({
            'error.type': 'EmmettError',
            [A.processor.result]: 'stop',
          });
        metrics
          .haveHistogramNamed(durationName)
          .hasAttribute('error.type', 'EmmettError');
      });
  });

  it('marks the batch span failed when the retries run out', async () => {
    const scheduler = Scheduler.fixed();
    await given((config) =>
      reactor({
        processorId: 'cart-summary',
        retry: { retries: 2, minTimeout: 1, factor: 1 },
        eachMessage: () => Promise.reject(new EmmettError('boom')),
        observability: config,
        scheduler,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        await scheduler.advanceUntil(reactor.handle([productItemAdded], {}));
      })
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.processor.handle cart-summary')
          .hasStatus('error')
          .hasAttribute('error.type', 'EmmettError'),
      );
  });

  it('records the stored checkpoint on the batch span', async () => {
    await given((config) =>
      reactor({
        processorId: 'cart-summary',
        eachMessage: () => Promise.resolve(),
        checkpoints: {
          read: () => Promise.resolve({ lastCheckpoint: null }),
          store: () =>
            Promise.resolve({
              success: true,
              newCheckpoint: ProcessorCheckpoint('15'),
            }),
          reset: () => Promise.resolve({ success: true, newCheckpoint: null }),
        },
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        await reactor.handle([cartConfirmed], {});
      })
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.processor.handle cart-summary')
          .hasAttribute(A.processor.checkpoint.after, '15'),
      );
  });

  it('records no checkpoint after when the checkpoint store does not succeed', async () => {
    await given((config) =>
      reactor({
        processorId: 'cart-summary',
        eachMessage: () => Promise.resolve(),
        checkpoints: {
          read: () => Promise.resolve({ lastCheckpoint: null }),
          store: () =>
            Promise.resolve({ success: false, reason: 'IGNORED' as const }),
          reset: () => Promise.resolve({ success: true, newCheckpoint: null }),
        },
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        await reactor.handle([cartConfirmed], {});
      })
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.processor.handle cart-summary')
          .hasAttribute(A.processor.checkpoint.after, undefined),
      );
  });
});

describe('processor message payloads', () => {
  const payloadMessage = (messageId: string) => ({
    type: 'ProductItemAdded',
    data: {
      productId: 'p-1',
      quantity: 2,
      price: { amount: 10, currency: 'EUR' },
    },
    kind: 'Event' as const,
    schemaVersion: 1 as const,
    metadata: {
      messageId,
      streamName: 'shopping_cart-123',
      streamPosition: 1n,
    } as unknown as AnyRecordedMessageMetadata,
  });

  const run = async (
    processor: MessageProcessor<
      AnyMessage,
      AnyRecordedMessageMetadata,
      AnyMessageHandlerContext
    >,
    messages: RecordedMessage<AnyMessage, AnyRecordedMessageMetadata>[],
  ) => {
    await processor.start({});
    const result = await processor.handle(messages, {});
    await processor.close({});
    return result;
  };

  afterEach(() => setupEmmettObservability(undefined));

  it('puts the message fields on each message span and none on the batch span', async () => {
    await given((config) =>
      reactor({
        processorId: 'cart-summary',
        eachMessage: () => Promise.resolve(),
        observability: { ...config, includeMessagePayloads: true },
      }),
    )
      .when((reactor) =>
        run(reactor, [payloadMessage('msg-1'), payloadMessage('msg-2')]),
      )
      .then(({ spans }) => {
        spans
          .haveSpansNamed('emmett.processor.message.handle ProductItemAdded')
          .hasCount(2)
          .haveAttributes({
            'emmett.message.data.productId': 'p-1',
            'emmett.message.data.quantity': 2,
            'emmett.message.data.price': { amount: 10, currency: 'EUR' },
            'messaging.message.body.size': undefined,
          });
        spans
          .hasSingleSpanNamed('emmett.processor.handle cart-summary')
          .hasNoAttributeStartingWith('emmett.message.data.');
      });
  });

  it('records no message fields when the processor setup turns payloads off and the instrumentation turns them on', async () => {
    await given((config) => {
      setupEmmettObservability({ includeMessagePayloads: true });
      return reactor({
        processorId: 'cart-summary',
        eachMessage: () => Promise.resolve(),
        observability: { ...config, includeMessagePayloads: false },
      });
    })
      .when((reactor) => run(reactor, [payloadMessage('msg-1')]))
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed(
            'emmett.processor.message.handle ProductItemAdded',
          )
          .hasNoAttributeStartingWith('emmett.message.data.');
      });
  });

  it('puts the messageAttributes output on the message span only', async () => {
    await given((config) =>
      reactor({
        processorId: 'cart-summary',
        eachMessage: () => Promise.resolve(),
        observability: {
          ...config,
          messageAttributes: (message) => ({
            'shop.message.kind': message.type,
          }),
        },
      }),
    )
      .when((reactor) => run(reactor, [payloadMessage('msg-1')]))
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed(
            'emmett.processor.message.handle ProductItemAdded',
          )
          .hasAttribute('shop.message.kind', 'ProductItemAdded');
        spans
          .hasSingleSpanNamed('emmett.processor.handle cart-summary')
          .hasNoAttributeStartingWith('shop.');
      });
  });

  it('handles the message, keeps its payload fields and logs a warning when messageAttributes throws', async () => {
    const handled: unknown[] = [];
    const failure = new Error('attributes failed');

    await given((config) =>
      reactor({
        processorId: 'cart-summary',
        eachMessage: (message) => {
          handled.push(message);
          return Promise.resolve();
        },
        observability: {
          ...config,
          includeMessagePayloads: true,
          messageAttributes: () => {
            throw failure;
          },
        },
      }),
    )
      .when((reactor) => run(reactor, [payloadMessage('msg-1')]))
      .then(({ spans }) => {
        assertDeepEqual(1, handled.length);
        spans
          .hasSingleSpanNamed(
            'emmett.processor.message.handle ProductItemAdded',
          )
          .hasNoAttributeStartingWith('shop.')
          .hasAttributes({
            'emmett.message.data.productId': 'p-1',
            'emmett.message.data.quantity': 2,
            'emmett.message.data.price': { amount: 10, currency: 'EUR' },
          })
          .hasNoError()
          .logged(
            'warn',
            'emmett.processor.message.handle.attributes.exception',
            {
              attributes: { [A.message.type]: 'ProductItemAdded' },
              error: failure,
            },
          );
        spans.loggedCount(1, 'warn');
      });
  });
});
