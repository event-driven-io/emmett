import { EmmettTelemetryNaming } from '../observability/attributes';
import {
  ObservabilitySpec,
  testObservabilityContextGenerator,
} from '@event-driven-io/almanac';
import { describe, expect, it } from 'vitest';
import { getInMemoryEventStore } from '../eventStore';
import {
  EmmettAttributes,
  MessagingAttributes,
  MessagingSystemName,
} from '../observability';
import { EventStoreBehaviours, WrapEventStore } from '../testing';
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
      const store = getInMemoryEventStore();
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
      spanIds: ['workflow-span', 'event-store-span'],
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
        // trace/span come from the append span (a child of workflow.handle),
        // not the workflow span: everyone who appends is instrumented uniformly.
        expect(metadata[0]).toMatchObject({
          messageId: 'stored-input-message',
          originalMessageId: 'workflow-input-message',
          correlationId: 'workflow-correlation',
          causationId: 'workflow-input-message',
          traceId: 'event-store-trace',
          spanId: 'event-store-span',
        });
        expect(metadata[1]).toMatchObject({
          messageId: 'stored-output-message',
          correlationId: 'workflow-correlation',
          causationId: 'workflow-input-message',
          traceId: 'event-store-trace',
          spanId: 'event-store-span',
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
      spanIds: ['workflow-span', 'event-store-span'],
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
        // trace/span come from the append span (a child of workflow.handle),
        // not the workflow span: everyone who appends is instrumented uniformly.
        expect(metadata[0]).toMatchObject({
          messageId: 'stored-input-message',
          originalMessageId: 'generated-input-message',
          correlationId: 'source-correlation',
          causationId: 'generated-input-message',
          traceId: 'event-store-trace',
          spanId: 'event-store-span',
        });
        expect(metadata[1]).toMatchObject({
          messageId: 'stored-output-message',
          correlationId: 'source-correlation',
          causationId: 'generated-input-message',
          traceId: 'event-store-trace',
          spanId: 'event-store-span',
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
            [EmmettAttributes.scope.type]: 'workflow',
            [EmmettAttributes.scope.main]: true,
            [EmmettAttributes.workflow.id]: groupCheckoutId,
            [EmmettAttributes.workflow.type]: 'GroupCheckoutWorkflow',
            [EmmettAttributes.workflow.input.type]: 'InitiateGroupCheckout',
            [MessagingAttributes.system.name]: MessagingSystemName,
          });

        const aggregateSpan = workflowSpan
          .hasChildNamed('emmett.stream.aggregate')
          .hasAttributes({
            [EmmettAttributes.scope.main]: undefined,
            [EmmettAttributes.stream.operation]: 'aggregate',
            [EmmettAttributes.stream.name]: streamName,
            [EmmettAttributes.stream.aggregate.status]: 'success',
            [EmmettAttributes.stream.version.after]: 0,
            [MessagingAttributes.operation.type]: 'process',
            [MessagingAttributes.destination.name]: streamName,
            [MessagingAttributes.system.name]: MessagingSystemName,
          });

        aggregateSpan.hasChildNamed('emmett.stream.read').hasAttributes({
          [EmmettAttributes.scope.main]: undefined,
          [EmmettAttributes.stream.operation]: 'read',
          [EmmettAttributes.stream.name]: streamName,
          [EmmettAttributes.stream.read.status]: 'success',
          [EmmettAttributes.stream.read.event.count]: 0,
          [EmmettAttributes.stream.read.event.types]: [],
          [MessagingAttributes.operation.type]: 'receive',
          [MessagingAttributes.destination.name]: streamName,
          [MessagingAttributes.system.name]: MessagingSystemName,
        });

        workflowSpan.hasChildNamed('emmett.stream.append').hasAttributes({
          [EmmettAttributes.scope.main]: undefined,
          [EmmettAttributes.stream.operation]: 'append',
          [EmmettAttributes.stream.name]: streamName,
          [EmmettAttributes.stream.append.batchSize]: 3,
          [EmmettAttributes.stream.append.status]: 'success',
          [EmmettAttributes.stream.version.after]: 3,
          [MessagingAttributes.operation.type]: 'send',
          [MessagingAttributes.batch.messageCount]: 3,
          [MessagingAttributes.destination.name]: streamName,
          [MessagingAttributes.system.name]: MessagingSystemName,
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
          .hasParent(externalParent);

        workflowSpan
          .hasChildNamed('emmett.stream.append')
          .hasAttributes({
            'test.workflow.append.option': 'kept',
            [EmmettAttributes.stream.operation]: 'append',
            [EmmettAttributes.stream.name]: streamName,
            [EmmettAttributes.stream.append.batchSize]: 3,
            [EmmettAttributes.stream.append.status]: 'success',
            [EmmettAttributes.stream.version.after]: 3,
            [MessagingAttributes.operation.type]: 'send',
            [MessagingAttributes.batch.messageCount]: 3,
            [MessagingAttributes.destination.name]: streamName,
            [MessagingAttributes.system.name]: MessagingSystemName,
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

    await ObservabilitySpec.for({ naming })((observability) => ({
      store: WrapEventStore(getInMemoryEventStore({ observability }), {
        behaviours: [conflicts],
      }),
      handle: WorkflowHandler({ ...workflowOptions, observability }),
    }))
      .when(({ handle, store }) => {
        conflicts.times(1);
        return handle(store, command, {
          retry: { retries: 1, minTimeout: 0, factor: 1 },
        });
      })
      .then(({ spans }) => {
        const workflowSpan = spans
          .hasSingleSpanNamed('emmett.workflow.handle InitiateGroupCheckout')
          .hasAttributes({
            [EmmettAttributes.scope.type]: 'workflow',
            [EmmettAttributes.scope.main]: true,
            [EmmettAttributes.workflow.id]: groupCheckoutId,
            [EmmettAttributes.workflow.type]: 'GroupCheckoutWorkflow',
            [EmmettAttributes.workflow.input.type]: 'InitiateGroupCheckout',
            [MessagingAttributes.system.name]: MessagingSystemName,
          });

        spans
          .haveSpansNamed('emmett.stream.aggregate')
          .hasCount(2)
          .haveParentSpanNamed('emmett.workflow.handle InitiateGroupCheckout')
          .haveAttributes({
            [EmmettAttributes.scope.main]: undefined,
            [EmmettAttributes.stream.operation]: 'aggregate',
            [EmmettAttributes.stream.name]: streamName,
            [EmmettAttributes.stream.aggregate.status]: 'success',
            [EmmettAttributes.stream.version.after]: 0,
            [MessagingAttributes.operation.type]: 'process',
            [MessagingAttributes.destination.name]: streamName,
            [MessagingAttributes.system.name]: MessagingSystemName,
          });

        workflowSpan.hasChildNamed('emmett.stream.append').hasAttributes({
          [EmmettAttributes.scope.main]: undefined,
          [EmmettAttributes.stream.operation]: 'append',
          [EmmettAttributes.stream.name]: streamName,
          [EmmettAttributes.stream.append.batchSize]: 3,
          [EmmettAttributes.stream.append.status]: 'success',
          [EmmettAttributes.stream.version.after]: 3,
          [MessagingAttributes.operation.type]: 'send',
          [MessagingAttributes.batch.messageCount]: 3,
          [MessagingAttributes.destination.name]: streamName,
          [MessagingAttributes.system.name]: MessagingSystemName,
        });
      });
  });
});
