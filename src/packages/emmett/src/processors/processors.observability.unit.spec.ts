import { EmmettTelemetryNaming } from '../observability/attributes';
import {
  LogEvent,
  ObservabilityScope,
  ObservabilitySpec,
  testObservabilityContextGenerator,
  spanDefinition,
} from '@event-driven-io/almanac';
import { describe, it } from 'vitest';
import { EmmettError, TransientError } from '../errors';
import { getInMemoryEventStore, type EventStore } from '../eventStore';
import {
  EmmettAttributes,
  EmmettMetrics,
  EmmettSpans,
} from '../observability/attributes';
import { withOperationScope } from '../observability/options';
import { assertDeepEqual } from '../testing';
import type {
  AnyMessage,
  AnyRecordedMessageMetadata,
  MessageHandlerContext,
} from '../typing';
import { ProcessorCheckpoint } from './checkpoints';
import { MessageProcessor, projector, reactor } from './processors';

const naming = {
  ...EmmettTelemetryNaming,
  externalNames: [
    'almanac.scope.main',
    'test.caller',
    'test.hook_ran',
    'test.lock_attempt',
    'test.lock_released',
  ],
};

const A = EmmettAttributes;
const M = {
  system: { name: 'messaging.system.name' },
  batchMessageCount: 'messaging.batch.message_count',
  operationType: 'messaging.operation.type',
};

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
        assertDeepEqual(handledBatches, [2]);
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

  it('per-message span uses trace context from message metadata as parent', async () => {
    await given((config) =>
      reactor({
        processorId: 'test',
        eachMessage: () => Promise.resolve(),
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        await reactor.handle(
          [
            makeMessage('OrderPlaced', {
              traceId: 'trace-A',
              spanId: 'span-x',
            }),
          ],
          {},
        );
        await reactor.close({});
      })
      .then(({ spans }) => {
        spans.hasSingleSpanNamed('emmett.processor.handle test').hasAttributes({
          [A.scope.main]: true,
          [A.processor.id]: 'test',
          [A.processor.type]: 'reactor',
          [A.processor.batch.message.count]: 1,
          [A.processor.batch.message.types]: ['OrderPlaced'],
          [A.processor.result]: 'ack',
          [M.batchMessageCount]: 1,
        });

        spans
          .hasSingleSpanNamed('emmett.processor.message.handle OrderPlaced')
          .hasParent({ traceId: 'trace-A', spanId: 'span-x' })
          .hasAttributes({
            [A.processor.id]: 'test',
            [A.processor.type]: 'reactor',
            [M.operationType]: 'process',
          });
      });
  });

  it('per-message span without trace context has no parent', async () => {
    await given((config) =>
      reactor({
        processorId: 'test',
        eachMessage: () => Promise.resolve(),
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        await reactor.handle([makeMessage('OrderPlaced')], {});
        await reactor.close({});
      })
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.processor.message.handle OrderPlaced')
          .hasNoParent()
          .hasAttributes({
            [A.processor.id]: 'test',
            [A.processor.type]: 'reactor',
            [M.operationType]: 'process',
          }),
      );
  });

  it('root span carries source links from message trace context by default', async () => {
    await given((config) =>
      reactor({
        processorId: 'test',
        eachMessage: () => Promise.resolve(),
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        await reactor.handle(
          [
            makeMessage('OrderPlaced', {
              traceId: 'trace-A',
              spanId: 'span-x',
            }),
          ],
          {},
        );
        await reactor.close({});
      })
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.processor.handle test')
          .hasCreationLinks([{ traceId: 'trace-A', spanId: 'span-x' }]),
      );
  });

  it("per-message span forwards propagation: 'propagate' in StartSpanOptions when configured", async () => {
    await given(
      (config) =>
        reactor({
          processorId: 'test',
          eachMessage: () => Promise.resolve(),
          observability: config,
        }),
      { propagation: 'propagate' as const },
    )
      .when(async (reactor) => {
        await reactor.start({});
        await reactor.handle(
          [
            makeMessage('OrderPlaced', {
              traceId: 'trace-A',
              spanId: 'span-x',
            }),
          ],
          {},
        );
        await reactor.close({});
      })
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.processor.message.handle OrderPlaced')
          .hasPropagation('propagate')
          .hasParent({ traceId: 'trace-A', spanId: 'span-x' })
          .hasAttributes({
            [A.processor.id]: 'test',
            [A.processor.type]: 'reactor',
            [M.operationType]: 'process',
          }),
      );
  });

  it('the message store on the handler context appends into the handled message flow', async () => {
    const eventStore = getInMemoryEventStore({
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
          { messageId, correlationId, causationId },
          {
            messageId: 'appended-message',
            correlationId: 'flow-1',
            causationId: 'trigger-message',
          },
        );
      });
  });

  it('what a reactor appends is caused by the message it handles', async () => {
    const eventStore = getInMemoryEventStore({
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
          { messageId, correlationId, causationId },
          {
            messageId: 'appended-message',
            correlationId: 'flow-1',
            causationId: 'trigger-message',
          },
        );
      });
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

  it('starting a processor from an explicit checkpoint logs Processor started with start.from explicit and the checkpoint', async () => {
    const checkpoint = ProcessorCheckpoint('42');
    const started = {
      ...processorIds,
      [A.processor.start.from]: 'explicit',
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

  it('a second start while active is recorded on its start span and opens no new processing', async () => {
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
        assertDeepEqual(position, undefined);
        spans.haveSpansNamed(S.start.operation).hasCount(2);
        spans
          .hasSingleSpanNamed(S.start.operation, {
            attributes: { [A.processor.start.result]: 'already_active' },
          })
          .hasAttributes(processorIds)
          .noLogs();
        spans
          .hasSingleSpanNamed(S.start.operation, {
            attributes: { [A.processor.start.result]: 'started' },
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
        assertDeepEqual(error, failure);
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

  it('every close opens an emmett.processor.close span with processor ids', async () => {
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
          .hasCount(2)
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

  it('the lock is released in a release_lock span under the close span, before onClose runs', async () => {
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
        assertDeepEqual(steps, ['release', 'onClose']);
        spans
          .hasSingleSpanNamed(S.lock.release.operation)
          .hasParentSpanNamed(S.close.operation)
          .logged('debug', 'test.lock_released')
          .loggedCount(1);
      });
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
        assertDeepEqual(result, {
          result: {
            type: 'STOP',
            reason: 'Error during message processing',
            error: failure,
            lastSuccessfulMessage: undefined,
          },
          isActive: false,
        });
        assertDeepEqual(
          logAttributeNames().filter((name) => name.startsWith('messaging.')),
          [],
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
        assertDeepEqual(result, {
          type: 'STOP',
          reason: 'Error during message processing',
          error: failure,
        });
        assertDeepEqual(isActive, false);
        spans.loggedCount(1, 'error');
        spans
          .hasSingleSpanNamed('emmett.processor.handle orders')
          .hasError(failure)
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

  it('a retried batch keeps its attempts in one processor.handle span, with a linked message span per attempt', async () => {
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
      }),
    )
      .when(async (reactor, config) => {
        await reactor.start({});
        const result = await reactor.handle([failingMessage], {});
        return {
          result,
          isActive: reactor.isActive,
          batchContext: config.tracer.spans.find(
            (span) => span.name === 'emmett.processor.handle orders',
          )!.ownContext,
        };
      })
      .then(({ result: attempt, spans, metrics }) => {
        assertDeepEqual(attempt.result, undefined);
        assertDeepEqual(attempt.isActive, true);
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
            [M.batchMessageCount]: 1,
          });
        spans
          .haveSpansNamed('emmett.processor.message.handle OrderPlaced')
          .hasCount(2)
          .haveAttributes({
            [A.processor.id]: 'orders',
            [A.processor.type]: 'reactor',
            [M.operationType]: 'process',
            'messaging.message.id': 'message-1',
          });
        spans
          .hasSingleSpanNamed('emmett.processor.message.handle OrderPlaced', {
            attributes: { [A.processor.retry.attempt]: 1 },
          })
          .hasCreationLinks([attempt.batchContext])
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
          .hasCreationLinks([attempt.batchContext])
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
    const failure = new TransientError('Lost');
    let attempts = 0;

    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        eachMessage: () =>
          ++attempts === 1 ? Promise.reject(failure) : Promise.resolve(),
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        const result = await reactor.handle([failingMessage], {});
        return { result, isActive: reactor.isActive };
      })
      .then(({ result: attempt, spans }) => {
        assertDeepEqual(attempt.result, undefined);
        assertDeepEqual(attempt.isActive, true);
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
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        await reactor.handle([failingMessage], {});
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
    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        retry: { retries: 1, minTimeout: 1, factor: 1 },
        eachBatch: () => Promise.reject(new EmmettError('boom')),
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
            [A.processor.retry.attempt]: 2,
            [A.processor.retry.decision]: 'attempts_exhausted',
          });
      });
  });

  it('a batch that fails every attempt has one processor.handle span with the error and stops the processor', async () => {
    const failure = new EmmettError('batch failed');

    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        retry: { retries: 1, minTimeout: 1, factor: 1 },
        eachBatch: () => Promise.reject(failure),
        observability: config,
      }),
    )
      .when(async (reactor) => {
        await reactor.start({});
        const result = await reactor.handle([failingMessage], {});
        return { result, isActive: reactor.isActive };
      })
      .then(({ result: { result, isActive }, spans, metrics }) => {
        assertDeepEqual(result, {
          type: 'STOP',
          reason: 'Error during message processing',
          error: failure,
        });
        assertDeepEqual(isActive, false);
        spans
          .hasSingleSpanNamed('emmett.processor.handle orders')
          .hasError(failure)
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
            [M.batchMessageCount]: 1,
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
        assertDeepEqual(result, {
          type: 'STOP',
          reason: 'Error during message processing',
          error: failure,
        });
        spans
          .hasSingleSpanNamed('emmett.processor.handle orders')
          .hasError(failure)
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
        assertDeepEqual(result, {
          result: {
            type: 'STOP',
            reason: 'Error during message processing',
            error: failure,
          },
          isActive: false,
        });
        spans
          .hasSingleSpanNamed('emmett.processor.handle orders')
          .hasError(failure)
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
    await given((config) =>
      reactor({
        processorId: 'cart-summary',
        retry: { retries: 2, minTimeout: 1, factor: 1 },
        eachMessage: () => Promise.reject(new EmmettError('boom')),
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
