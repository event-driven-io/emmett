import { EmmettTelemetryNaming } from '../observability/attributes';
import {
  ObservabilitySpec,
  testObservabilityContextGenerator,
} from '@event-driven-io/almanac';
import { describe, expect, it } from 'vitest';
import {
  ExpectedVersionConflictError,
  getInMemoryEventStore,
} from '../eventStore';
import { EmmettAttributes } from '../observability';
import { EventStoreBehaviours, WrapEventStore } from '../testing';
import { NoRetries } from '../resiliency';
import { Scheduler } from '../utils';
import { WorkflowHandler, workflowStreamName } from './handleWorkflow';
import {
  workflowOptions,
  type InitiateGroupCheckout,
} from './workflow.testHelpers';

const naming = {
  ...EmmettTelemetryNaming,
  externalNames: ['test.workflow.append.option'],
};

describe('WorkflowHandler observability', () => {
  it.each([
    {
      streamName: 'emt:workflow:GroupCheckoutWorkflow:group-checkout-context',
      mapWorkflowId: undefined,
    },
    {
      streamName: 'custom-group-checkout-context',
      mapWorkflowId: () => 'custom-group-checkout-context',
    },
  ])(
    'generates a missing input id from the message and destination stream $streamName',
    async ({ streamName, mapWorkflowId }) => {
      const command: InitiateGroupCheckout = {
        type: 'InitiateGroupCheckout',
        kind: 'Command',
        data: {
          groupCheckoutId: 'group-checkout-context',
          clerkId: 'clerk-1',
          guestStayAccountIds: ['guest-1'],
          now: new Date('2026-01-01T00:00:00.000Z'),
        },
      };
      await using store = getInMemoryEventStore();
      const handle = WorkflowHandler({
        ...workflowOptions,
        mapWorkflowId,
        observability: {
          contextGenerator: {
            ...testObservabilityContextGenerator({
              traceIds: 'trace',
              spanIds: 'span',
            }),
            generateMessageId: (context) => {
              expect(context).toEqual({ streamName, message: command });
              return 'workflow-input-message';
            },
          },
        },
      });

      await handle(store, command);

      const { events } = await store.readStream(streamName);
      expect(events[0]?.metadata).toMatchObject({
        originalMessageId: 'workflow-input-message',
        causationId: 'workflow-input-message',
      });
    },
  );

  it('uses configured context generators for workflow message context and persisted message id', async () => {
    const groupCheckoutId = 'group-checkout-1';
    const streamName = workflowStreamName({
      workflowName: 'GroupCheckoutWorkflow',
      workflowId: groupCheckoutId,
    });
    const workflowContext = testObservabilityContextGenerator({
      traceIds: ['workflow-trace', 'event-store-trace'],
      spanIds: [
        'workflow-span',
        'aggregate-span',
        'read-span',
        'append-span',
        'input-create-span',
        'output-create-span',
      ],
      messageIds: 'workflow-input-message',
      correlationIds: 'workflow-correlation',
      causationIds: 'unused-causation',
    });
    const storeContext = testObservabilityContextGenerator({
      traceIds: 'store-trace',
      spanIds: 'store-span',
      messageIds: ['stored-input-message', 'stored-output-message'],
    });
    const command: InitiateGroupCheckout = {
      type: 'InitiateGroupCheckout',
      kind: 'Command',
      data: {
        groupCheckoutId,
        clerkId: 'clerk-1',
        guestStayAccountIds: ['guest-1'],
        now: new Date('2026-01-01T00:00:00.000Z'),
      },
    };
    let metadata: unknown[] = [];

    await ObservabilitySpec.for({ naming, contextGenerator: workflowContext })(
      (observability) => ({
        store: getInMemoryEventStore({
          observability: { contextGenerator: storeContext },
        }),
        handle: WorkflowHandler({
          ...workflowOptions,
          observability,
        }),
      }),
    )
      .when(async ({ handle, store }) => {
        await handle(store, command);
        const { events } = await store.readStream(streamName);
        metadata = events.map((event) => event.metadata);
      })
      .then(() => {
        // trace/span come from each message's create span (a child of the
        // append span), not the workflow span: everyone who appends is
        // instrumented uniformly.
        expect(metadata[0]).toMatchObject({
          messageId: 'stored-input-message',
          originalMessageId: 'workflow-input-message',
          correlationId: 'workflow-correlation',
          causationId: 'workflow-input-message',
          traceId: 'workflow-trace',
          spanId: 'input-create-span',
        });
        expect(metadata[1]).toMatchObject({
          messageId: 'stored-output-message',
          correlationId: 'workflow-correlation',
          causationId: 'workflow-input-message',
          traceId: 'workflow-trace',
          spanId: 'output-create-span',
        });
      });
  });

  it('uses source correlation id even when source message id is missing', async () => {
    const groupCheckoutId = 'group-checkout-with-source-correlation';
    const streamName = workflowStreamName({
      workflowName: 'GroupCheckoutWorkflow',
      workflowId: groupCheckoutId,
    });
    const workflowContext = testObservabilityContextGenerator({
      traceIds: ['workflow-trace', 'event-store-trace'],
      spanIds: [
        'workflow-span',
        'aggregate-span',
        'read-span',
        'append-span',
        'input-create-span',
        'output-create-span',
      ],
      messageIds: 'generated-input-message',
      correlationIds: 'generated-correlation',
    });
    const storeContext = testObservabilityContextGenerator({
      traceIds: 'store-trace',
      spanIds: 'store-span',
      messageIds: ['stored-input-message', 'stored-output-message'],
    });
    const command = {
      type: 'InitiateGroupCheckout',
      kind: 'Command',
      data: {
        groupCheckoutId,
        clerkId: 'clerk-1',
        guestStayAccountIds: ['guest-1'],
        now: new Date('2026-01-01T00:00:00.000Z'),
      },
      metadata: {
        now: new Date('2026-01-01T00:00:00.000Z'),
        correlationId: 'source-correlation',
      },
    } as InitiateGroupCheckout;
    let metadata: unknown[] = [];

    await ObservabilitySpec.for({ naming, contextGenerator: workflowContext })(
      (observability) => ({
        store: getInMemoryEventStore({
          observability: { contextGenerator: storeContext },
        }),
        handle: WorkflowHandler({
          ...workflowOptions,
          observability,
        }),
      }),
    )
      .when(async ({ handle, store }) => {
        await handle(store, command);
        const { events } = await store.readStream(streamName);
        metadata = events.map((event) => event.metadata);
      })
      .then(() => {
        // trace/span come from each message's create span (a child of the
        // append span), not the workflow span: everyone who appends is
        // instrumented uniformly.
        expect(metadata[0]).toMatchObject({
          messageId: 'stored-input-message',
          originalMessageId: 'generated-input-message',
          correlationId: 'source-correlation',
          causationId: 'generated-input-message',
          traceId: 'workflow-trace',
          spanId: 'input-create-span',
        });
        expect(metadata[1]).toMatchObject({
          messageId: 'stored-output-message',
          correlationId: 'source-correlation',
          causationId: 'generated-input-message',
          traceId: 'workflow-trace',
          spanId: 'output-create-span',
        });
      });
  });

  it('nests aggregate, read and append spans under workflow.handle', async () => {
    const groupCheckoutId = 'group-checkout-2';
    const streamName = workflowStreamName({
      workflowName: 'GroupCheckoutWorkflow',
      workflowId: groupCheckoutId,
    });
    const command: InitiateGroupCheckout = {
      type: 'InitiateGroupCheckout',
      kind: 'Command',
      data: {
        groupCheckoutId,
        clerkId: 'clerk-1',
        guestStayAccountIds: ['guest-1'],
        now: new Date('2026-01-01T00:00:00.000Z'),
      },
    };

    await ObservabilitySpec.for({ naming })((observability) => ({
      store: getInMemoryEventStore({ observability }),
      handle: WorkflowHandler({
        ...workflowOptions,
        observability,
      }),
    }))
      .when(({ handle, store }) => handle(store, command))
      .then(({ spans }) => {
        const workflowSpan = spans
          .hasSingleSpanNamed('emmett.workflow.handle InitiateGroupCheckout')
          .hasAttributes({
            [EmmettAttributes.scope.main]: true,
            [EmmettAttributes.workflow.id]: groupCheckoutId,
            [EmmettAttributes.workflow.type]: 'GroupCheckoutWorkflow',
            [EmmettAttributes.workflow.input.type]: 'InitiateGroupCheckout',
          });

        const aggregateSpan = workflowSpan
          .hasChildNamed('emmett.stream.aggregate')
          .hasAttributes({
            [EmmettAttributes.scope.main]: undefined,
            [EmmettAttributes.stream.operation]: 'aggregate',
            [EmmettAttributes.stream.name]: streamName,
            [EmmettAttributes.stream.version.after]: 0,
          });

        aggregateSpan.hasChildNamed('emmett.stream.read').hasAttributes({
          [EmmettAttributes.scope.main]: undefined,
          [EmmettAttributes.stream.operation]: 'read',
          [EmmettAttributes.stream.name]: streamName,
          [EmmettAttributes.stream.read.message.count]: 0,
          [EmmettAttributes.stream.read.message.types]: [],
        });

        workflowSpan.hasChildNamed('emmett.stream.append').hasAttributes({
          [EmmettAttributes.scope.main]: undefined,
          [EmmettAttributes.stream.operation]: 'append',
          [EmmettAttributes.stream.name]: streamName,
          [EmmettAttributes.stream.append.message.count]: 3,
          [EmmettAttributes.stream.version.after]: 3,
        });
      });
  });

  it('preserves append operation attributes and links while nesting append under workflow handling', async () => {
    const groupCheckoutId = 'group-checkout-3';
    const streamName = workflowStreamName({
      workflowName: 'GroupCheckoutWorkflow',
      workflowId: groupCheckoutId,
    });
    const externalParent = {
      traceId: 'external-workflow-trace',
      spanId: 'external-workflow-span',
    };
    const appendLink = {
      traceId: 'linked-workflow-trace',
      spanId: 'linked-workflow-span',
    };
    const command: InitiateGroupCheckout = {
      type: 'InitiateGroupCheckout',
      kind: 'Command',
      data: {
        groupCheckoutId,
        clerkId: 'clerk-1',
        guestStayAccountIds: ['guest-1'],
        now: new Date('2026-01-01T00:00:00.000Z'),
      },
    };

    await ObservabilitySpec.for({ naming })((observability) => ({
      store: getInMemoryEventStore({ observability }),
      handle: WorkflowHandler({
        ...workflowOptions,
        observability,
      }),
    }))
      .when(({ handle, store }) =>
        handle(store, command, {
          observability: {
            parent: externalParent,
            attributes: { 'test.workflow.append.option': 'kept' },
            links: [appendLink],
          },
        }),
      )
      .then(({ spans }) => {
        const workflowSpan = spans
          .hasSingleSpanNamed('emmett.workflow.handle InitiateGroupCheckout')
          .hasParent(externalParent)
          .hasLinks([appendLink]);

        workflowSpan
          .hasChildNamed('emmett.stream.append')
          .hasAttributes({
            'test.workflow.append.option': 'kept',
            [EmmettAttributes.stream.operation]: 'append',
            [EmmettAttributes.stream.name]: streamName,
            [EmmettAttributes.stream.append.message.count]: 3,
            [EmmettAttributes.stream.version.after]: 3,
          })
          .hasCreationLinks([appendLink]);
      });
  });

  it('keeps retry attempts inside a single workflow handling span', async () => {
    const groupCheckoutId = 'group-checkout-retry';
    const streamName = workflowStreamName({
      workflowName: 'GroupCheckoutWorkflow',
      workflowId: groupCheckoutId,
    });
    const command: InitiateGroupCheckout = {
      type: 'InitiateGroupCheckout',
      kind: 'Command',
      data: {
        groupCheckoutId,
        clerkId: 'clerk-1',
        guestStayAccountIds: ['guest-1'],
        now: new Date('2026-01-01T00:00:00.000Z'),
      },
    };
    const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
    const scheduler = Scheduler.fixed();

    await ObservabilitySpec.for({ naming })((observability) => ({
      store: WrapEventStore(getInMemoryEventStore({ observability }), {
        behaviours: [conflicts],
      }),
      handle: WorkflowHandler({ ...workflowOptions, observability, scheduler }),
    }))
      .when(({ handle, store }) => {
        conflicts.times(1);
        return scheduler.advanceUntil(
          handle(store, command, {
            retry: { retries: 1, minTimeout: 0, factor: 1 },
          }),
        );
      })
      .then(({ spans }) => {
        const workflowSpan = spans
          .hasSingleSpanNamed('emmett.workflow.handle InitiateGroupCheckout')
          .hasAttributes({
            [EmmettAttributes.scope.main]: true,
            [EmmettAttributes.workflow.id]: groupCheckoutId,
            [EmmettAttributes.workflow.type]: 'GroupCheckoutWorkflow',
            [EmmettAttributes.workflow.input.type]: 'InitiateGroupCheckout',
          });

        spans
          .haveSpansNamed('emmett.stream.aggregate')
          .hasCount(2)
          .haveParentSpanNamed('emmett.workflow.handle InitiateGroupCheckout')
          .haveAttributes({
            [EmmettAttributes.scope.main]: undefined,
            [EmmettAttributes.stream.operation]: 'aggregate',
            [EmmettAttributes.stream.name]: streamName,
            [EmmettAttributes.stream.version.after]: 0,
          });

        workflowSpan.hasChildNamed('emmett.stream.append').hasAttributes({
          [EmmettAttributes.scope.main]: undefined,
          [EmmettAttributes.stream.operation]: 'append',
          [EmmettAttributes.stream.name]: streamName,
          [EmmettAttributes.stream.append.message.count]: 3,
          [EmmettAttributes.stream.version.after]: 3,
        });
      });
  });

  it('records the stream versions on the workflow span with no messaging attributes', async () => {
    const groupCheckoutId = 'group-checkout-versions';
    const streamName = workflowStreamName({
      workflowName: 'GroupCheckoutWorkflow',
      workflowId: groupCheckoutId,
    });
    await using store = getInMemoryEventStore();
    const handle = WorkflowHandler(workflowOptions);
    await handle(store, {
      type: 'InitiateGroupCheckout',
      kind: 'Command',
      data: {
        groupCheckoutId,
        clerkId: 'clerk-1',
        guestStayAccountIds: ['guest-1'],
        now: new Date('2026-01-01T00:00:00.000Z'),
      },
    });

    await ObservabilitySpec.for({ naming })((observability) =>
      WorkflowHandler({ ...workflowOptions, observability }),
    )
      .when((handleObserved) =>
        handleObserved(store, {
          type: 'GuestCheckedOut',
          data: {
            guestStayAccountId: 'guest-1',
            groupCheckoutId,
            checkedOutAt: new Date('2026-01-01T00:00:00.000Z'),
          },
        }),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.workflow.handle GuestCheckedOut')
          .hasAttributes({
            [EmmettAttributes.stream.name]: streamName,
            [EmmettAttributes.stream.version.before]: 3,
            [EmmettAttributes.stream.version.after]: 5,
          })
          .hasNoAttributeStartingWith('messaging.'),
      );
  });

  it('logs a failure of a workflow handled directly once, at error', async () => {
    const error = new Error('boom');
    const groupCheckoutId = 'group-checkout-failure';

    await ObservabilitySpec.for({ naming })((observability) =>
      WorkflowHandler({
        ...workflowOptions,
        workflow: {
          ...workflowOptions.workflow,
          decide: () => {
            throw error;
          },
        },
        observability,
      }),
    )
      .when((handle) =>
        handle(getInMemoryEventStore(), {
          type: 'InitiateGroupCheckout',
          kind: 'Command',
          data: {
            groupCheckoutId,
            clerkId: 'clerk-1',
            guestStayAccountIds: ['guest-1'],
            now: new Date('2026-01-01T00:00:00.000Z'),
          },
        }),
      )
      .thenThrows(({ spans }) =>
        spans
          .loggedCount(1)
          .logged('error', 'emmett.workflow.handle.exception', {
            error,
            attributes: {
              [EmmettAttributes.workflow.id]: groupCheckoutId,
              [EmmettAttributes.workflow.type]: 'GroupCheckoutWorkflow',
              [EmmettAttributes.stream.name]: workflowStreamName({
                workflowName: 'GroupCheckoutWorkflow',
                workflowId: groupCheckoutId,
              }),
            },
          }),
      );
  });

  it('logs a version conflict of a workflow handled directly once, at debug', async () => {
    const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();

    await ObservabilitySpec.for({ naming })((observability) => ({
      store: WrapEventStore(getInMemoryEventStore({ observability }), {
        behaviours: [conflicts],
      }),
      handle: WorkflowHandler({ ...workflowOptions, observability }),
    }))
      .when(({ handle, store }) => {
        conflicts.times(1);
        return handle(
          store,
          {
            type: 'InitiateGroupCheckout',
            kind: 'Command',
            data: {
              groupCheckoutId: 'group-checkout-conflict',
              clerkId: 'clerk-1',
              guestStayAccountIds: ['guest-1'],
              now: new Date('2026-01-01T00:00:00.000Z'),
            },
          },
          { retry: NoRetries },
        );
      })
      .thenThrows(({ spans, error }) => {
        expect(error).toBeInstanceOf(ExpectedVersionConflictError);
        spans
          .loggedCount(1)
          .logged('debug', 'emmett.workflow.handle.exception');
      });
  });

  it('records the stream version after on the workflow span for an input it already processed', async () => {
    const groupCheckoutId = 'group-checkout-duplicate';
    await using store = getInMemoryEventStore();
    const handle = WorkflowHandler(workflowOptions);
    const checkedOut = {
      type: 'GuestCheckedOut' as const,
      data: {
        guestStayAccountId: 'guest-1',
        groupCheckoutId,
        checkedOutAt: new Date('2026-01-01T00:00:00.000Z'),
      },
      metadata: { messageId: 'checked-out-1' },
    };
    await handle(store, {
      type: 'InitiateGroupCheckout',
      kind: 'Command',
      data: {
        groupCheckoutId,
        clerkId: 'clerk-1',
        guestStayAccountIds: ['guest-1', 'guest-2'],
        now: new Date('2026-01-01T00:00:00.000Z'),
      },
    });
    await handle(store, checkedOut);
    const { currentStreamVersion } = await store.readStream(
      workflowStreamName({
        workflowName: 'GroupCheckoutWorkflow',
        workflowId: groupCheckoutId,
      }),
    );

    await ObservabilitySpec.for({ naming })((observability) =>
      WorkflowHandler({ ...workflowOptions, observability }),
    )
      .when((handleObserved) => handleObserved(store, checkedOut))
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.workflow.handle GuestCheckedOut')
          .hasAttributes({
            [EmmettAttributes.stream.version.before]:
              Number(currentStreamVersion),
            [EmmettAttributes.stream.version.after]:
              Number(currentStreamVersion),
          }),
      );
  });

  it('puts the input fields on the workflow span when payloads are on', async () => {
    const groupCheckoutId = 'group-checkout-payload';

    await ObservabilitySpec.for({ naming })((observability) =>
      WorkflowHandler({
        ...workflowOptions,
        observability: { ...observability, includeMessagePayloads: true },
      }),
    )
      .when((handle) =>
        handle(getInMemoryEventStore(), {
          type: 'InitiateGroupCheckout',
          kind: 'Command',
          data: {
            groupCheckoutId,
            clerkId: 'clerk-1',
            guestStayAccountIds: ['guest-1'],
            now: new Date('2026-01-01T00:00:00.000Z'),
          },
        }),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.workflow.handle InitiateGroupCheckout')
          .hasAttributes({
            'emmett.message.data.groupCheckoutId': groupCheckoutId,
            'emmett.message.data.clerkId': 'clerk-1',
            'emmett.message.data.guestStayAccountIds': ['guest-1'],
            'emmett.message.data.now': '2026-01-01T00:00:00.000Z',
            'messaging.message.body.size': undefined,
          }),
      );
  });

  it('records no input fields on the workflow span by default', async () => {
    await ObservabilitySpec.for({ naming })(
      ({ includeMessagePayloads: _, ...observability }) =>
        WorkflowHandler({ ...workflowOptions, observability }),
    )
      .when((handle) =>
        handle(getInMemoryEventStore(), {
          type: 'InitiateGroupCheckout',
          kind: 'Command',
          data: {
            groupCheckoutId: 'group-checkout-no-payload',
            clerkId: 'clerk-1',
            guestStayAccountIds: ['guest-1'],
            now: new Date('2026-01-01T00:00:00.000Z'),
          },
        }),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.workflow.handle InitiateGroupCheckout')
          .hasNoAttributeStartingWith('emmett.message.data.'),
      );
  });

  it('puts the messageAttributes output for the input on the workflow span', async () => {
    await ObservabilitySpec.for({
      naming: {
        ...naming,
        externalNames: [...naming.externalNames, 'shop.message.kind'],
      },
    })((observability) =>
      WorkflowHandler({
        ...workflowOptions,
        observability: {
          ...observability,
          messageAttributes: (message) => ({
            'shop.message.kind': message.type,
          }),
        },
      }),
    )
      .when((handle) =>
        handle(getInMemoryEventStore(), {
          type: 'InitiateGroupCheckout',
          kind: 'Command',
          data: {
            groupCheckoutId: 'group-checkout-attributes',
            clerkId: 'clerk-1',
            guestStayAccountIds: ['guest-1'],
            now: new Date('2026-01-01T00:00:00.000Z'),
          },
        }),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.workflow.handle InitiateGroupCheckout')
          .hasAttribute('shop.message.kind', 'InitiateGroupCheckout'),
      );
  });

  it('handles the input, keeps its payload fields and logs a warning when messageAttributes throws', async () => {
    const failure = new Error('attributes failed');
    await ObservabilitySpec.for({ naming })((observability) =>
      WorkflowHandler({
        ...workflowOptions,
        observability: {
          ...observability,
          includeMessagePayloads: true,
          messageAttributes: () => {
            throw failure;
          },
        },
      }),
    )
      .when((handle) =>
        handle(getInMemoryEventStore(), {
          type: 'InitiateGroupCheckout',
          kind: 'Command',
          data: {
            groupCheckoutId: 'group-checkout-attributes-failure',
            clerkId: 'clerk-1',
            guestStayAccountIds: ['guest-1'],
            now: new Date('2026-01-01T00:00:00.000Z'),
          },
        }),
      )
      .then(({ spans, result }) => {
        expect(result.appendedMessages.length).toBeGreaterThan(0);
        spans
          .hasSingleSpanNamed('emmett.workflow.handle InitiateGroupCheckout')
          .hasAttributes({
            'emmett.message.data.groupCheckoutId':
              'group-checkout-attributes-failure',
            'emmett.message.data.clerkId': 'clerk-1',
            'emmett.message.data.guestStayAccountIds': ['guest-1'],
            'emmett.message.data.now': '2026-01-01T00:00:00.000Z',
          })
          .hasNoError()
          .logged('warn', 'emmett.workflow.handle.attributes.exception', {
            attributes: {
              [EmmettAttributes.message.type]: 'InitiateGroupCheckout',
            },
            error: failure,
          });
      });
  });
});
