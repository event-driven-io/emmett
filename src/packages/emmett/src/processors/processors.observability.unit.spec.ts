import { EmmettTelemetryNaming } from '../observability/attributes';
import {
  assertThatSpan,
  assertThatSpans,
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
  MessagingSystemName,
} from '../observability/attributes';
import { withOperationScope } from '../observability/options';
import { assertDeepEqual } from '../testing';
import type {
  AnyMessage,
  AnyRecordedMessageMetadata,
  MessageHandlerContext,
} from '../typing';
import { ProcessorCheckpoint } from './checkpoints';
import { projector, reactor } from './processors';

const naming = {
  ...EmmettTelemetryNaming,
  externalNames: ['almanac.scope.main', 'caller'],
};

const A = EmmettAttributes;
const M = {
  system: 'messaging.system',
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
            [A.projection.eventCount]: 2,
            [M.operationType]: 'process',
            [M.system]: MessagingSystemName,
          });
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
          [A.scope.type]: 'processor',
          [A.scope.main]: true,
          [A.processor.id]: 'test',
          [A.processor.type]: 'reactor',
          [A.processor.batchSize]: 1,
          [A.processor.eventTypes]: ['OrderPlaced'],
          [A.processor.status]: 'ack',
          [M.system]: MessagingSystemName,
          [M.batchMessageCount]: 1,
        });

        spans
          .hasSingleSpanNamed('emmett.processor.message.handle OrderPlaced')
          .hasParent({ traceId: 'trace-A', spanId: 'span-x' })
          .hasAttributes({
            [A.scope.type]: 'reactor',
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
            [A.scope.type]: 'reactor',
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
            [A.scope.type]: 'reactor',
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

  it('starting a processor logs one Processor started at info with start_from BEGINNING', async () => {
    const started = {
      ...processorIds,
      [A.processor.startFrom]: 'BEGINNING',
      [A.processor.checkpoint]: undefined,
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
          .logged('info', 'Processor started', started)
          .loggedCount(2),
      );
  });

  it('starting a processor from END logs Processor started with start_from END', async () => {
    const started = {
      ...processorIds,
      [A.processor.startFrom]: 'END',
      [A.processor.checkpoint]: undefined,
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
          .logged('info', 'Processor started', started)
          .loggedCount(2),
      );
  });

  it('starting a processor from an explicit checkpoint logs Processor started with start_from explicit and the checkpoint', async () => {
    const checkpoint = ProcessorCheckpoint('42');
    const started = {
      ...processorIds,
      [A.processor.startFrom]: 'explicit',
      [A.processor.checkpoint]: checkpoint,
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
          .logged('info', 'Processor started', started)
          .loggedCount(2),
      );
  });

  it('starting a processor from a stored checkpoint logs Processor started with start_from checkpoint and the checkpoint', async () => {
    const checkpoint = ProcessorCheckpoint('42');
    const started = {
      ...processorIds,
      [A.processor.startFrom]: 'checkpoint',
      [A.processor.checkpoint]: checkpoint,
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
          .logged('info', 'Processor started', started)
          .loggedCount(2),
      );
  });

  it('lifecycle details are logged at debug', async () => {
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
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.start.operation)
          .logged('debug', 'Starting processor', processorIds)
          .logged('debug', 'Acquiring processor lock', processorIds)
          .logged('debug', 'Running processor onStart hook', processorIds)
          .logged('info', 'Processor started')
          .loggedCount(4),
      );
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
        ObservabilityScope(config).startScope(
          spanDefinition('caller'),
          (scope) => reactor.start({ observabilityScope: scope }),
        ),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.start.operation)
          .hasParentSpanNamed('caller')
          .logged('info', 'Processor started'),
      );
  });

  it('a second start while active logs at debug and opens no new processing', async () => {
    await given((config) =>
      reactor({
        processorId: 'orders',
        processorInstanceId: 'orders-1',
        eachMessage: () => Promise.resolve(),
        observability: config,
      }),
    )
      .when(async (reactor, config) => {
        await reactor.start({});
        const position = await reactor.start({});

        return {
          position,
          startSpans: config.tracer.spans.filter(
            (s) => s.name === S.start.operation,
          ),
        };
      })
      .then(({ result: { position, startSpans } }) => {
        assertDeepEqual(position, undefined);
        assertDeepEqual(startSpans.length, 2);
        assertThatSpan(startSpans[1])
          .logged('debug', 'Processor already active', processorIds)
          .loggedCount(1);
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
              context.observabilityScope.log(LogEvent.debug('lock attempt'));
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
          .logged('debug', 'lock attempt')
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
            context.observabilityScope.log(LogEvent.info('hook ran'));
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
          .logged('info', 'hook ran')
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
          .hasAttributes({ [A.processor.checkpoint]: checkpoint })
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
          .hasAttributes({ [A.processor.checkpoint]: undefined }),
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
      .when(async (reactor, config) => {
        await reactor.start({});
        return config.tracer.spans.map((s) => s.name);
      })
      .then(({ result }) => assertDeepEqual(result, [S.start.operation]));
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
        spans
          .hasSingleSpanNamed(S.start.operation)
          .hasError(failure)
          .logged('debug', 'Starting processor')
          .logged('debug', 'Running processor onStart hook')
          .loggedCount(2);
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
      .when(async (reactor, config) => {
        await reactor.start({});
        await reactor.close({});
        return config.tracer.spans.filter((s) => s.name === S.close.operation);
      })
      .then(({ result: closeSpans }) => {
        assertDeepEqual(closeSpans.length, 1);
        assertThatSpan(closeSpans[0])
          .logged('info', 'Processor stopped', processorIds)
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
              context.observabilityScope.log(LogEvent.debug('lock released'));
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
      .when(async (reactor, config) => {
        await reactor.start({});
        await reactor.close({});
        return {
          steps: [...steps],
          spans: config.tracer.spans.filter(
            (s) =>
              s.name === S.close.operation ||
              s.name === S.lock.release.operation,
          ),
        };
      })
      .then(({ result }) => {
        assertDeepEqual(result.steps, ['release', 'onClose']);
        assertThatSpans(result.spans)
          .hasSingleSpanNamed(S.lock.release.operation)
          .hasParentSpanNamed(S.close.operation)
          .logged('debug', 'lock released')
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
      .when(async (reactor, config) => {
        await reactor.start({});
        await reactor.close({});
        return config.tracer.spans.map((s) => s.name);
      })
      .then(({ result }) =>
        assertDeepEqual(result, [S.start.operation, S.close.operation]),
      );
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
        await ObservabilityScope(config).startScope(
          spanDefinition('caller'),
          (scope) => reactor.close({ observabilityScope: scope }),
        );
        return config.tracer.spans.filter(
          (s) => s.name === S.close.operation || s.name === 'caller',
        );
      })
      .then(({ result }) =>
        assertThatSpans(result)
          .hasSingleSpanNamed(S.close.operation)
          .hasParentSpanNamed('caller')
          .logged('info', 'Processor stopped'),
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
      .when(async (reactor) => {
        await reactor.start({});
        const result = await reactor.handle([failingMessage], {});
        return { result, isActive: reactor.isActive };
      })
      .then(({ result, spans }) => {
        assertDeepEqual(result, {
          result: {
            type: 'STOP',
            reason: 'Error during message processing',
            error: failure,
            lastSuccessfulMessage: undefined,
          },
          isActive: false,
        });
        spans
          .hasSingleSpanNamed('emmett.processor.message.handle OrderPlaced')
          .logged('error', 'Processor stopped: message handling failed', {
            ...processorIds,
            [A.event.type]: 'OrderPlaced',
            'messaging.message.id': 'message-1',
            [A.stream.name]: 'order-1',
            [A.stream.position]: 3,
            [A.processor.checkpointBefore]: checkpointBefore,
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
      .when(async (reactor, config) => {
        await reactor.start({});
        await reactor.handle([failingMessage], {});
        return config.tracer.spans.flatMap((s) =>
          s.logs.filter((l) => l.metadata.level === 'error'),
        );
      })
      .then(({ result: errorLogs }) => {
        assertDeepEqual(errorLogs.length, 1);
        assertDeepEqual(
          errorLogs[0]!.name,
          'emmett.processor.message.exception',
        );
        assertDeepEqual(errorLogs[0]!.data.error, failure);
      });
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
      .when(async (reactor, config) => {
        await reactor.start({});
        const result = await reactor.handle([failingMessage], {});
        return {
          result,
          isActive: reactor.isActive,
          errorLogs: config.tracer.spans.flatMap((s) =>
            s.logs.filter((l) => l.metadata.level === 'error'),
          ),
        };
      })
      .then(({ result: { result, isActive, errorLogs }, spans }) => {
        assertDeepEqual(result, {
          type: 'STOP',
          reason: 'Error during message processing',
          error: failure,
        });
        assertDeepEqual(isActive, false);
        assertDeepEqual(errorLogs.length, 1);
        assertDeepEqual(errorLogs[0]!.data.error, failure);
        spans
          .hasSingleSpanNamed('emmett.processor.handle orders')
          .hasError(failure)
          .logged(
            'error',
            'Processor stopped: processing failed',
            processorIds,
          );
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
      .when(async (reactor, config) => {
        await reactor.start({});
        await reactor.handle([failingMessage], {});
        return config.tracer.spans.flatMap((s) =>
          s.logs.filter((l) => l.metadata.level === 'error'),
        ).length;
      })
      .then(({ result }) => assertDeepEqual(result, 1));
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
        const messageSpans = config.tracer.spans.filter(
          (span) => span.name === 'emmett.processor.message.handle OrderPlaced',
        );
        return {
          result,
          isActive: reactor.isActive,
          batchContexts: config.tracer.spans
            .filter((span) => span.name === 'emmett.processor.handle orders')
            .map((span) => span.ownContext),
          attemptLinks: messageSpans.map((span) => span.startOptions.links),
          attemptErrors: messageSpans.map((span) => span.error),
          attemptLogs: messageSpans.map((span) =>
            span.logs.map((log) => ({
              level: log.metadata.level,
              name: log.name,
              body: log.data.body,
              attempt: log.data.attributes?.[A.processor.retryAttempt],
              error: log.data.error,
            })),
          ),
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
            [A.scope.type]: 'processor',
            [A.scope.main]: true,
            [A.processor.id]: 'orders',
            [A.processor.type]: 'reactor',
            [A.processor.batchSize]: 1,
            [A.processor.eventTypes]: ['OrderPlaced'],
            [A.processor.status]: 'ack',
            [M.system]: MessagingSystemName,
            [M.batchMessageCount]: 1,
          });
        spans
          .haveSpansNamed('emmett.processor.message.handle OrderPlaced')
          .hasCount(2)
          .haveAttributes({
            [A.scope.type]: 'reactor',
            [A.processor.id]: 'orders',
            [A.processor.type]: 'reactor',
            [M.operationType]: 'process',
            'messaging.message.id': 'message-1',
          });
        assertDeepEqual(attempt.attemptLinks, [
          attempt.batchContexts,
          attempt.batchContexts,
        ]);
        assertDeepEqual(attempt.attemptErrors, [failure, undefined]);
        assertDeepEqual(attempt.attemptLogs, [
          [
            {
              level: 'warn',
              name: 'emmett.processor.message.retry',
              body: 'Processor retrying: message handling failed',
              attempt: 1,
              error: failure,
            },
          ],
          [],
        ]);
        metrics
          .haveHistogramNamed(EmmettMetrics.processor.processingDuration)
          .recordedTimes(1)
          .hasAttributes({
            [A.processor.id]: 'orders',
            [A.processor.type]: 'reactor',
            [A.processor.status]: 'success',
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
      .when(async (reactor, config) => {
        await reactor.start({});
        const result = await reactor.handle([failingMessage], {});
        return {
          result,
          isActive: reactor.isActive,
          attemptLogs: config.tracer.spans
            .filter(
              (span) =>
                span.name === 'emmett.processor.message.handle OrderPlaced',
            )
            .map((span) =>
              span.logs.map((log) => ({
                level: log.metadata.level,
                name: log.name,
                attempt: log.data.attributes?.[A.processor.retryAttempt],
                error: log.data.error,
              })),
            ),
        };
      })
      .then(({ result: attempt, spans }) => {
        assertDeepEqual(attempt.result, undefined);
        assertDeepEqual(attempt.isActive, true);
        spans
          .hasSingleSpanNamed('emmett.processor.handle orders')
          .hasNoError()
          .noLogs();
        assertDeepEqual(attempt.attemptLogs, [
          [
            {
              level: 'warn',
              name: 'emmett.processor.message.retry',
              attempt: 1,
              error: failure,
            },
          ],
          [],
        ]);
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

  it('a failed batch that will not be retried logs why at debug', async () => {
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
          .logged(
            'debug',
            'Processor not retrying: the error is not retryable',
            {
              ...processorIds,
              [A.processor.retryAttempt]: 1,
              [A.processor.retryDecision]: 'not_retryable',
            },
          );
      });
  });

  it('a failed batch with no attempts left logs that at debug', async () => {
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
          .logged('debug', 'Processor not retrying: no attempts left', {
            ...processorIds,
            [A.processor.retryAttempt]: 2,
            [A.processor.retryDecision]: 'attempts_exhausted',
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
          .logged('warn', 'Processor retrying: batch handling failed', {
            ...processorIds,
            [A.processor.batchSize]: 1,
            [A.processor.retryAttempt]: 1,
          })
          .logged('error', 'Processor stopped: batch handling failed', {
            ...processorIds,
            [A.processor.batchSize]: 1,
          })
          .logged('debug', 'Processor not retrying: no attempts left', {
            ...processorIds,
            [A.processor.retryAttempt]: 2,
            [A.processor.retryDecision]: 'attempts_exhausted',
          })
          .loggedCount(3)
          .hasAttributes({
            [A.scope.type]: 'processor',
            [A.scope.main]: true,
            [A.processor.id]: 'orders',
            [A.processor.type]: 'reactor',
            [A.processor.batchSize]: 1,
            [A.processor.eventTypes]: ['OrderPlaced'],
            [M.system]: MessagingSystemName,
            [M.batchMessageCount]: 1,
          });
        metrics
          .haveHistogramNamed(EmmettMetrics.processor.processingDuration)
          .recordedTimes(1)
          .hasAttributes({
            [A.processor.id]: 'orders',
            [A.processor.type]: 'reactor',
            [A.processor.status]: 'failure',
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
          .logged('error', 'Processor stopped: batch handling failed', {
            ...processorIds,
            [A.processor.batchSize]: 1,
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
          .logged('error', 'Processor stopped: batch handling failed', {
            ...processorIds,
            [A.processor.batchSize]: 2,
            [A.processor.batch.checkpoint.first]: '3',
            [A.processor.batch.checkpoint.last]: '4',
            [A.processor.checkpointBefore]: checkpointBefore,
          })
          .logged(
            'debug',
            'Processor not retrying: the error is not retryable',
            {
              ...processorIds,
              [A.processor.retryDecision]: 'not_retryable',
            },
          )
          .loggedCount(2);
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
      .when(async (reactor, config) => {
        await reactor.start({});
        await reactor.handle([failingMessage], {});
        return config.tracer.spans.flatMap((s) =>
          s.logs.filter((l) => l.metadata.level === 'error'),
        );
      })
      .then(({ result: errorLogs }) => {
        assertDeepEqual(errorLogs.length, 1);
        assertDeepEqual(errorLogs[0]!.name, 'emmett.processor.batch.exception');
        assertDeepEqual(errorLogs[0]!.data.error, failure);
      });
  });
});
