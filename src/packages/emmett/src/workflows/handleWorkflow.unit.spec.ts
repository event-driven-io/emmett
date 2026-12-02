import { randomUUID } from 'node:crypto';
import { ObservabilitySpec } from '@event-driven-io/almanac';
import { describe, expect, it } from 'vitest';
import {
  getInMemoryEventStore,
  isExpectedVersionConflictError,
  STREAM_DOES_NOT_EXIST,
} from '../eventStore';
import { EmmettError, isTransientError } from '../errors';
import {
  assertThrowsAsync,
  EventStoreBehaviours,
  WrapEventStore,
} from '../testing';
import type { Command, Event } from '../typing';
import { WorkflowHandler, workflowStreamName } from './handleWorkflow';
import {
  workflowOptions,
  type InitiateGroupCheckout,
} from './workflow.testHelpers';

const input: InitiateGroupCheckout = {
  type: 'InitiateGroupCheckout',
  data: {
    groupCheckoutId: 'group-checkout-1',
    clerkId: 'clerk-1',
    guestStayAccountIds: ['guest-stay-1'],
    now: new Date('2026-01-01T10:00:00Z'),
  },
};

describe('WorkflowHandler', () => {
  it('skips a message without a workflow id and does not map an empty id to a stream', async () => {
    const eventStore = getInMemoryEventStore();
    const handle = WorkflowHandler({
      ...workflowOptions,
      getWorkflowId: () => null,
      mapWorkflowId: (workflowId) => {
        if (!workflowId) throw new Error('The workflow id is empty');
        return `workflow-${workflowId}`;
      },
    });

    const result = await handle(eventStore, input);

    expect(result.newMessages).toEqual([]);
  });

  it('reports a conflict on the version it read as transient, as handling the input again on fresh state can pass', async () => {
    const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
    const store = WrapEventStore(getInMemoryEventStore(), {
      behaviours: [conflicts],
    });
    conflicts.times(1);
    const handle = WorkflowHandler(workflowOptions);

    await assertThrowsAsync(
      () => handle(store, input),
      (error) =>
        isExpectedVersionConflictError(error) &&
        isTransientError(error) &&
        error.current === 0n &&
        error.expected === STREAM_DOES_NOT_EXIST,
    );
  });

  it('reports a conflict on an explicit expectedStreamVersion as not transient, as it fails the same way on every attempt', async () => {
    const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
    const store = WrapEventStore(getInMemoryEventStore(), {
      behaviours: [conflicts],
    });
    conflicts.times(1);
    const handle = WorkflowHandler(workflowOptions);

    await assertThrowsAsync(
      () =>
        handle(store, input, { expectedStreamVersion: STREAM_DOES_NOT_EXIST }),
      (error) =>
        isExpectedVersionConflictError(error) && !isTransientError(error),
    );
  });

  it('runs no invocation hooks for a message without a workflow id', async () => {
    const eventStore = getInMemoryEventStore();
    let hooksRun = 0;
    const handle = WorkflowHandler({
      ...workflowOptions,
      getWorkflowId: () => null,
      middleware: {
        beforeAll: () => {
          hooksRun++;
        },
        afterAll: () => {
          hooksRun++;
        },
      },
    });

    await handle(eventStore, input);

    expect(hooksRun).toBe(0);
  });

  it('opens no workflow span for a message without a workflow id', async () => {
    await ObservabilitySpec.for()((observability) =>
      WorkflowHandler({
        ...workflowOptions,
        getWorkflowId: () => null,
        observability,
      }),
    )
      .when((handle, { tracer }) =>
        handle(getInMemoryEventStore(), input).then(() => tracer.spans.length),
      )
      .then(({ result }) => expect(result).toBe(0));
  });

  it('throws and appends nothing when decide returns a message of an input type', async () => {
    type PaymentCommand = Command<string, { paymentId: string }>;
    type TimeOutPayment = Command<'TimeOutPayment', { paymentId: string }>;

    const eventStore = getInMemoryEventStore();
    const handle = WorkflowHandler<PaymentCommand, object, TimeOutPayment>({
      workflow: {
        name: 'PaymentTimeout',
        initialState: () => ({}),
        evolve: (state) => state,
        decide: ({ data }) => [{ type: 'TimeOutPayment', data }],
      },
      getWorkflowId: ({ data }) => data.paymentId,
      inputs: { commands: ['TimeOutPayment'], events: [] },
      outputs: { commands: ['TimeOutPayment'], events: [] },
    });

    const result = handle(eventStore, {
      type: 'TimeOutPayment',
      data: { paymentId: 'payment-1' },
    });

    await expect(result).rejects.toBeInstanceOf(EmmettError);
    await expect(result).rejects.toThrow(
      "Workflow 'PaymentTimeout' cannot output 'TimeOutPayment', because it is also one of its inputs.",
    );
    expect(
      await eventStore.streamExists(
        workflowStreamName({
          workflowName: 'PaymentTimeout',
          workflowId: 'payment-1',
        }),
      ),
    ).toBe(false);
  });

  it.each([true, false])(
    'counts an output handler answer once in a stream that also holds its prefixed copy, with separateInputInboxFromProcessing: %s',
    async (separateInputInboxFromProcessing) => {
      type CaptureRefused = Event<'CaptureRefused', { paymentId: string }>;
      type RetryCapture = Command<'RetryCapture', { paymentId: string }>;
      type PaymentFailed = Event<'PaymentFailed', { paymentId: string }>;
      type StoredByEarlierVersion =
        | Event<'CaptureRefused', { paymentId: string }, { input: boolean }>
        | Event<
            'payments:CaptureRefused',
            { paymentId: string },
            { input: boolean; originalMessageId: string; action: string }
          >
        | Event<'RetryCapture', { paymentId: string }, { action: string }>;

      const eventStore = getInMemoryEventStore();
      const paymentId = randomUUID();
      const streamName = workflowStreamName({
        workflowName: 'payments',
        workflowId: paymentId,
      });
      const handle = WorkflowHandler<
        CaptureRefused,
        { refusals: number },
        RetryCapture | PaymentFailed
      >({
        workflow: {
          name: 'payments',
          initialState: () => ({ refusals: 0 }),
          evolve: (state, { type }) =>
            type === 'CaptureRefused'
              ? { refusals: state.refusals + 1 }
              : state,
          decide: ({ data }, { refusals }) =>
            refusals === 0
              ? [{ type: 'RetryCapture', data }]
              : refusals === 1
                ? [{ type: 'PaymentFailed', data }]
                : [],
        },
        getWorkflowId: ({ data }) => data.paymentId,
        inputs: { commands: [], events: ['CaptureRefused'] },
        outputs: { commands: ['RetryCapture'], events: ['PaymentFailed'] },
        separateInputInboxFromProcessing,
      });

      await eventStore.appendToStream<StoredByEarlierVersion>(streamName, [
        {
          type: 'CaptureRefused',
          data: { paymentId },
          metadata: { input: true },
        },
      ]);
      const {
        events: [firstRefusal],
      } = await eventStore.readStream(streamName);
      await eventStore.appendToStream<StoredByEarlierVersion>(streamName, [
        {
          type: 'payments:CaptureRefused',
          data: { paymentId },
          metadata: {
            input: true,
            originalMessageId: firstRefusal!.metadata.messageId,
            action: 'Received',
          },
        },
        {
          type: 'RetryCapture',
          data: { paymentId },
          metadata: { action: 'Sent' },
        },
        {
          type: 'CaptureRefused',
          data: { paymentId },
          metadata: { input: true },
        },
      ]);
      const { events } = await eventStore.readStream<CaptureRefused>(
        streamName,
        { from: 4n },
      );

      const result = await handle(eventStore, events[0]!);

      expect(result.newMessages.map(({ type }) => type)).toEqual([
        'PaymentFailed',
      ]);
    },
  );
});
