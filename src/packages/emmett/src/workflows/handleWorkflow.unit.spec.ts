import { EmmettTelemetryNaming } from '../observability/attributes';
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
import { NoRetries } from '../resiliency';
import { Clock, Scheduler } from '../utils';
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
    // Given
    await using eventStore = getInMemoryEventStore();
    const handle = WorkflowHandler({
      ...workflowOptions,
      getWorkflowId: () => null,
      mapWorkflowId: (workflowId) => {
        if (!workflowId) throw new Error('The workflow id is empty');
        return `workflow-${workflowId}`;
      },
    });

    // When
    const result = await handle(eventStore, input);

    // Then
    expect(result.newMessages).toEqual([]);
  });

  it('reports a conflict on the version it read as transient, as handling the input again on fresh state can pass', async () => {
    // Given
    const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
    await using store = WrapEventStore(getInMemoryEventStore(), {
      behaviours: [conflicts],
    });
    conflicts.times(1);
    const handle = WorkflowHandler(workflowOptions);

    // When / Then
    await assertThrowsAsync(
      () => handle(store, input, { retry: NoRetries }),
      (error) =>
        isExpectedVersionConflictError(error) &&
        isTransientError(error) &&
        error.current === 0n &&
        error.expected === STREAM_DOES_NOT_EXIST,
    );
  });

  it('reports a conflict on an explicit expectedStreamVersion as not transient, as it fails the same way on every attempt', async () => {
    // Given
    const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
    await using store = WrapEventStore(getInMemoryEventStore(), {
      behaviours: [conflicts],
    });
    conflicts.times(1);
    const handle = WorkflowHandler(workflowOptions);

    // When / Then
    await assertThrowsAsync(
      () =>
        handle(store, input, { expectedStreamVersion: STREAM_DOES_NOT_EXIST }),
      (error) =>
        isExpectedVersionConflictError(error) && !isTransientError(error),
    );
  });

  describe('retries', () => {
    const scheduler = Scheduler.fixed();

    const countingDecisions = () => {
      const decisions = { count: 0 };
      const handle = WorkflowHandler({
        ...workflowOptions,
        scheduler,
        workflow: {
          ...workflowOptions.workflow,
          decide: (message, state) => {
            decisions.count++;
            return workflowOptions.workflow.decide(message, state);
          },
        },
      });
      return { handle, decisions };
    };

    it('retries a conflict on the version it read by default, deciding again on fresh state', async () => {
      // Given
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      await using store = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [conflicts],
      });
      conflicts.times(1);
      const { handle, decisions } = countingDecisions();

      // When
      const result = await scheduler.advanceUntil(handle(store, input));

      // Then
      expect(decisions.count).toBe(2);
      expect(result.newMessages.map(({ type }) => type)).toEqual([
        'GroupCheckoutInitiated',
        'CheckOut',
      ]);
    });

    it('retries a transient failure of the store by default', async () => {
      // Given
      const failures = EventStoreBehaviours.failsOnTheNextCalls();
      await using store = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [failures],
      });
      failures.times(1);
      const handle = WorkflowHandler({ ...workflowOptions, scheduler });

      // When
      const result = await scheduler.advanceUntil(handle(store, input));

      // Then
      expect(result.newMessages.map(({ type }) => type)).toEqual([
        'GroupCheckoutInitiated',
        'CheckOut',
      ]);
    });

    it('waits between conflict retries on the handler scheduler', async () => {
      // Given
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      await using store = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [conflicts],
      });
      conflicts.times(2);
      const clock = Clock.fixed(0);
      const scheduler = Scheduler.fixed(clock);
      const decidedAt: number[] = [];
      const handle = WorkflowHandler({
        ...workflowOptions,
        workflow: {
          ...workflowOptions.workflow,
          decide: (message, state) => {
            decidedAt.push(clock.now());
            return workflowOptions.workflow.decide(message, state);
          },
        },
        retry: { retries: 2, minTimeout: 100, factor: 2, randomize: false },
        clock,
        scheduler,
      });

      // When
      await scheduler.advanceUntil(handle(store, input));

      // Then
      expect(decidedAt).toEqual([0, 100, 300]);
    });

    it('does not retry a conflict on an explicit expectedStreamVersion by default', async () => {
      // Given
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      await using store = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [conflicts],
      });
      conflicts.times(1);
      const { handle, decisions } = countingDecisions();

      // When / Then
      await assertThrowsAsync(
        () =>
          handle(store, input, {
            expectedStreamVersion: STREAM_DOES_NOT_EXIST,
          }),
        (error) =>
          isExpectedVersionConflictError(error) && !isTransientError(error),
      );

      expect(decisions.count).toBe(1);
    });
  });

  it('runs no invocation hooks for a message without a workflow id', async () => {
    // Given
    await using eventStore = getInMemoryEventStore();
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

    // When
    await handle(eventStore, input);

    // Then
    expect(hooksRun).toBe(0);
  });

  it('opens no workflow span for a message without a workflow id', async () => {
    await ObservabilitySpec.for({ naming: EmmettTelemetryNaming })(
      (observability) =>
        WorkflowHandler({
          ...workflowOptions,
          getWorkflowId: () => null,
          observability,
        }),
    )
      .when((handle) => handle(getInMemoryEventStore(), input))
      .then(({ spans }) => spans.haveNoSpans());
  });

  it('throws and appends nothing when decide returns a message of an input type', async () => {
    // Given
    type PaymentCommand = Command<string, { paymentId: string }>;
    type TimeOutPayment = Command<'TimeOutPayment', { paymentId: string }>;

    await using eventStore = getInMemoryEventStore();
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

    // When
    const result = handle(eventStore, {
      type: 'TimeOutPayment',
      data: { paymentId: 'payment-1' },
    });

    // Then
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
      // Given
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

      await using eventStore = getInMemoryEventStore();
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

      // When
      const result = await handle(eventStore, events[0]!);

      // Then
      expect(result.newMessages.map(({ type }) => type)).toEqual([
        'PaymentFailed',
      ]);
    },
  );
});
