import { describe, expect, it } from 'vitest';
import { before, rejectOn } from '../commandHandling';
import {
  ExpectedVersionConflictError,
  getInMemoryEventStore,
} from '../eventStore';
import { EventStoreBehaviours, WrapEventStore } from '../testing';
import { Scheduler } from '../utils';
import { WorkflowHandler, workflowStreamName } from './handleWorkflow';
import {
  workflowOptions,
  type GroupCheckoutOutput,
  type InitiateGroupCheckout,
} from './workflow.testHelpers';

const initiateGroupCheckout = (
  groupCheckoutId: string,
  guestStayAccountIds = ['guest-stay-1', 'guest-stay-2'],
): InitiateGroupCheckout => ({
  type: 'InitiateGroupCheckout',
  kind: 'Command',
  data: {
    groupCheckoutId,
    clerkId: 'clerk-1',
    guestStayAccountIds,
    now: new Date('2026-01-01T10:00:00Z'),
  },
});

describe('WorkflowHandler middleware', () => {
  it('returns rejected workflow outputs while retaining the durable input', async () => {
    await using eventStore = getInMemoryEventStore();
    const input = initiateGroupCheckout('group-checkout-1', []);
    // #region workflow-output-rejection
    const handle = WorkflowHandler({
      ...workflowOptions,
      middleware: [
        rejectOn(
          (message: GroupCheckoutOutput) =>
            message.type === 'GroupCheckoutRejected',
        ),
      ],
    });

    const result = await handle(eventStore, input);
    // #endregion workflow-output-rejection

    expect(result.messages.map((message) => message.type)).toEqual([
      'GroupCheckoutRejected',
    ]);
    expect(result.appendedMessages).toEqual([]);

    const streamName = workflowStreamName({
      workflowName: workflowOptions.workflow.name,
      workflowId: input.data.groupCheckoutId,
    });
    expect(
      (await eventStore.readStream(streamName)).events.map(
        (event) => event.type,
      ),
    ).toEqual(['GroupCheckoutWorkflow:InitiateGroupCheckout']);
  });

  it('runs invocation hooks once and decision middleware for every retry', async () => {
    const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
    await using eventStore = WrapEventStore(getInMemoryEventStore(), {
      behaviours: [conflicts],
    });
    const input = initiateGroupCheckout('group-checkout-retry');
    let authorizationChecks = 0;
    let measuredDecisions = 0;
    let measuredInvocations = 0;
    const scheduler = Scheduler.fixed();
    const handle = WorkflowHandler({
      ...workflowOptions,
      scheduler,
      middleware: {
        beforeAll: () => {
          authorizationChecks++;
        },
        afterAll: () => {
          measuredInvocations++;
        },
        decision: [
          before(() => {
            measuredDecisions++;
          }),
        ],
      },
      retry: {
        retries: 1,
        minTimeout: 1,
        factor: 1,
        shouldRetryError: (error) =>
          error instanceof ExpectedVersionConflictError,
      },
    });

    conflicts.times(1);
    const result = await scheduler.advanceUntil(handle(eventStore, input));

    expect(authorizationChecks).toBe(1);
    expect(measuredDecisions).toBe(2);
    expect(measuredInvocations).toBe(1);
    expect(result.messages).toEqual(result.appendedMessages);
  });
});
