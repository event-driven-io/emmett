import { randomUUID } from 'node:crypto';
import {
  collectingTracer,
  ObservabilitySpec,
  testObservabilityContextGenerator,
} from '@event-driven-io/almanac';
import { EmmettTelemetryNaming } from '../observability';
import { describe, it } from 'vitest';
import { EmmettError } from '../errors';
import { getInMemoryEventStore } from '../eventStore';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertMatches,
  assertOk,
  assertThatArray,
  EventStoreBehaviours,
  WrapEventStore,
} from '../testing';
import type {
  AnyRecordedMessageMetadata,
  Event,
  RecordedMessage,
} from '../typing';
import { isString } from '../validation';
import {
  defaultProcessingMessageProcessingScope,
  type MessageProcessingScope,
} from '../processors';
import { WorkflowHandler, workflowStreamName } from './handleWorkflow';
import {
  workflowOptions,
  type CheckOut,
  type GroupCheckout,
  type GroupCheckoutInput,
  type GroupCheckoutOutput,
  type GuestCheckedOut,
  type InitiateGroupCheckout,
} from './workflow.testHelpers';
import {
  getWorkflowId,
  workflowOutputHandler,
  workflowProcessor,
  type WorkflowProcessorContext,
} from './workflowProcessor';
import { Clock, Scheduler } from '../utils';

const handleWorkflow = WorkflowHandler(workflowOptions);

const recorded = <T extends GroupCheckoutInput>(
  message: T,
): RecordedMessage<T> =>
  ({
    ...message,
    kind: message.kind ?? 'Event',
    metadata: {
      streamName: `test-${randomUUID()}`,
      streamPosition: 1n,
      messageId: randomUUID(),
    },
  }) as unknown as RecordedMessage<T>;

void describe('Workflow Processor', () => {
  void describe('getWorkflowId', () => {
    void it('should generate consistent processor ID from workflow name', () => {
      // When
      const id1 = getWorkflowId({ workflowName: 'TestWorkflow' });
      const id2 = getWorkflowId({ workflowName: 'TestWorkflow' });

      // Then
      assertEqual('emt:processor:workflow:TestWorkflow', id1);
      assertEqual(id1, id2);
    });

    void it('should generate different IDs for different workflow names', () => {
      // When
      const id1 = getWorkflowId({ workflowName: 'WorkflowA' });
      const id2 = getWorkflowId({ workflowName: 'WorkflowB' });

      // Then
      assertEqual('emt:processor:workflow:WorkflowA', id1);
      assertEqual('emt:processor:workflow:WorkflowB', id2);
    });
  });

  void describe('workflowProcessor', () => {
    void it('should create workflow processor with default options', () => {
      // When
      const processor = workflowProcessor(workflowOptions);

      // Then
      assertMatches(
        {
          id: 'emt:processor:workflow:GroupCheckoutWorkflow',
          type: 'projector',
        },
        processor,
      );
      assertOk(isString(processor.instanceId));
    });

    void it('should use custom processorId when provided', () => {
      // When
      const customId = 'custom-processor-id';
      const processor = workflowProcessor({
        ...workflowOptions,
        processorId: customId,
      });

      // Then
      assertEqual(customId, processor.id);
    });

    void it('should have canHandle with only input types when separateInputInboxFromProcessing is false', () => {
      // When
      const processor = workflowProcessor({
        ...workflowOptions,
        separateInputInboxFromProcessing: false,
      });

      // Then
      assertOk(processor.canHandle);
      assertThatArray(processor.canHandle).hasSize(4);
      assertThatArray(processor.canHandle).containsExactlyInAnyOrder([
        'InitiateGroupCheckout',
        'TimeoutGroupCheckout',
        'GuestCheckedOut',
        'GuestCheckoutFailed',
      ]);
    });

    void it('should have canHandle with input types only when separateInputInboxFromProcessing is undefined', () => {
      // When
      const processor = workflowProcessor(workflowOptions);

      // Then
      assertOk(processor.canHandle);
      assertThatArray(processor.canHandle).hasSize(4);
      assertThatArray(processor.canHandle).containsExactlyInAnyOrder([
        'InitiateGroupCheckout',
        'TimeoutGroupCheckout',
        'GuestCheckedOut',
        'GuestCheckoutFailed',
      ]);
    });

    void it('should have canHandle with both input types and prefixed types when separateInputInboxFromProcessing is true', () => {
      // When
      const processor = workflowProcessor({
        ...workflowOptions,
        separateInputInboxFromProcessing: true,
      });

      // Then
      assertOk(processor.canHandle);
      assertThatArray(processor.canHandle).hasSize(8);
      assertThatArray(processor.canHandle).containsExactlyInAnyOrder([
        'InitiateGroupCheckout',
        'TimeoutGroupCheckout',
        'GuestCheckedOut',
        'GuestCheckoutFailed',
        'GroupCheckoutWorkflow:InitiateGroupCheckout',
        'GroupCheckoutWorkflow:TimeoutGroupCheckout',
        'GroupCheckoutWorkflow:GuestCheckedOut',
        'GroupCheckoutWorkflow:GuestCheckoutFailed',
      ]);
    });

    void it('should handle workflow messages and store them in event store', async () => {
      // Given
      await using eventStore = getInMemoryEventStore();
      const groupCheckoutId = randomUUID();
      const guestStayAccountIds = [randomUUID()];
      const now = Clock.nowDate();

      const processor = workflowProcessor(workflowOptions);

      const message = recorded<InitiateGroupCheckout>({
        type: 'InitiateGroupCheckout',
        kind: 'Command',
        data: {
          groupCheckoutId,
          clerkId: 'clerk-1',
          guestStayAccountIds,
          now,
        },
      });

      await processor.start({
        session: { messageStore: eventStore },
      });

      // When
      await processor.handle([message], {
        session: { messageStore: eventStore },
      });

      // Then
      const { events } = await eventStore.readStream(
        workflowStreamName({
          workflowName: 'GroupCheckoutWorkflow',
          workflowId: groupCheckoutId,
        }),
      );
      assertThatArray(events).isNotEmpty();
      assertEqual(
        'GroupCheckoutWorkflow:InitiateGroupCheckout',
        events[0]!.type,
      );
      assertEqual('GroupCheckoutInitiated', events[1]!.type);
    });

    void it('does not retry an error that is not transient by default', async () => {
      // Given
      await using eventStore = getInMemoryEventStore();
      let attempts = 0;

      const processor = workflowProcessor({
        ...workflowOptions,
        workflow: {
          ...workflowOptions.workflow,
          decide: () => {
            attempts++;
            throw new EmmettError('decision failed');
          },
        },
      });

      await processor.start({ session: { messageStore: eventStore } });

      // When
      const result = await processor.handle(
        [
          recorded<InitiateGroupCheckout>({
            type: 'InitiateGroupCheckout',
            data: {
              groupCheckoutId: randomUUID(),
              clerkId: 'clerk-1',
              guestStayAccountIds: [randomUUID()],
              now: Clock.nowDate(),
            },
          }),
        ],
        { session: { messageStore: eventStore } },
      );

      // Then
      assertMatches({ type: 'STOP' }, result);
      assertEqual(1, attempts);
    });

    void it('leaves retrying a conflict to the processor, running the workflow once per attempt', async () => {
      // Given
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [conflicts],
      });
      let attempts = 0;

      const processor = workflowProcessor({
        ...workflowOptions,
        workflow: {
          ...workflowOptions.workflow,
          decide: (input, state) => {
            attempts++;
            return workflowOptions.workflow.decide(input, state);
          },
        },
        retry: { retries: 0 },
      });

      await processor.start({ session: { messageStore: eventStore } });
      conflicts.times(1);

      // When
      const result = await processor.handle(
        [
          recorded<InitiateGroupCheckout>({
            type: 'InitiateGroupCheckout',
            data: {
              groupCheckoutId: randomUUID(),
              clerkId: 'clerk-1',
              guestStayAccountIds: [randomUUID()],
              now: Clock.nowDate(),
            },
          }),
        ],
        { session: { messageStore: eventStore } },
      );

      // Then
      assertMatches({ type: 'STOP' }, result);
      assertEqual(1, attempts);
    });

    void it('retries a failing workflow in a new processing scope', async () => {
      // Given
      await using eventStore = getInMemoryEventStore();
      let scopes = 0;
      const scopesOfAttempts: number[] = [];
      const scheduler = Scheduler.fixed();
      const countingScope: MessageProcessingScope<WorkflowProcessorContext> = (
        handler,
        partialContext,
      ) => {
        scopes++;
        return defaultProcessingMessageProcessingScope(handler, partialContext);
      };

      const processor = workflowProcessor({
        ...workflowOptions,
        workflow: {
          ...workflowOptions.workflow,
          decide: (input, state) => {
            scopesOfAttempts.push(scopes);
            if (scopesOfAttempts.length === 1)
              throw new EmmettError('decision failed');
            return workflowOptions.workflow.decide(input, state);
          },
        },
        processingScope: countingScope,
        retry: { retries: 2, minTimeout: 1 },
        scheduler,
      });

      await processor.start({ session: { messageStore: eventStore } });

      // When
      const result = await scheduler.advanceUntil(
        processor.handle(
          [
            recorded<InitiateGroupCheckout>({
              type: 'InitiateGroupCheckout',
              data: {
                groupCheckoutId: randomUUID(),
                clerkId: 'clerk-1',
                guestStayAccountIds: [randomUUID()],
                now: Clock.nowDate(),
              },
            }),
          ],
          { session: { messageStore: eventStore } },
        ),
      );

      // Then
      assertEqual(undefined, result);
      assertEqual(2, scopesOfAttempts.length);
      assertEqual(2, new Set(scopesOfAttempts).size);
    });

    void it('should handle prefixed messages in separated inbox mode', async () => {
      // Given
      await using eventStore = getInMemoryEventStore();
      const groupCheckoutId = randomUUID();
      const guestStayAccountIds = [randomUUID()];
      const now = Clock.nowDate();

      const processor = workflowProcessor({
        ...workflowOptions,
        separateInputInboxFromProcessing: true,
      });

      // When
      // First: store the unprefixed input
      const externalMessage = recorded<InitiateGroupCheckout>({
        type: 'InitiateGroupCheckout',
        kind: 'Command',
        data: {
          groupCheckoutId,
          clerkId: 'clerk-1',
          guestStayAccountIds,
          now,
        },
      });

      await processor.start({
        session: { messageStore: eventStore },
      });

      await processor.handle([externalMessage], {
        session: { messageStore: eventStore },
      });

      // Next, process the prefixed input: simulates what the consumer delivers
      // back from the workflow stream. It carries input: true in metadata,
      // which is what the processor uses to dispatch it to the handler.
      const prefixedMessage = {
        type: 'GroupCheckoutWorkflow:InitiateGroupCheckout',
        data: { groupCheckoutId, clerkId: 'clerk-1', guestStayAccountIds, now },
        kind: 'Command',
        metadata: {
          streamName: workflowStreamName({
            workflowName: 'GroupCheckoutWorkflow',
            workflowId: groupCheckoutId,
          }),
          streamPosition: 1n,
          messageId: randomUUID(),
          input: true,
          action: 'InitiatedBy',
        },
      } as unknown as RecordedMessage<InitiateGroupCheckout>;

      await processor.handle([prefixedMessage], {
        session: { messageStore: eventStore },
      });

      // Then
      const { events } = await eventStore.readStream(
        workflowStreamName({
          workflowName: 'GroupCheckoutWorkflow',
          workflowId: groupCheckoutId,
        }),
      );
      assertThatArray(events).hasSize(3); // 1 stored input + 2 outputs
    });

    void it('should skip messages when getWorkflowId returns null', async () => {
      // Given
      await using eventStore = getInMemoryEventStore();
      const groupCheckoutId = randomUUID();
      const guestStayAccountIds = [randomUUID()];
      const now = Clock.nowDate();

      const processor = workflowProcessor({
        ...workflowOptions,
        getWorkflowId: () => null,
      });

      const message = recorded<InitiateGroupCheckout>({
        type: 'InitiateGroupCheckout',
        kind: 'Command',
        data: {
          groupCheckoutId,
          clerkId: 'clerk-1',
          guestStayAccountIds,
          now,
        },
      });

      await processor.start({
        session: { messageStore: eventStore },
      });

      // When
      await processor.handle([message], {
        session: { messageStore: eventStore },
      });

      // Then - no workflow stream should be created
      assertFalse(
        await eventStore.streamExists(
          workflowStreamName({
            workflowName: 'GroupCheckoutWorkflow',
            workflowId: groupCheckoutId,
          }),
        ),
      );
    });

    void it('should call onStart hook on start', async () => {
      // Given
      await using eventStore = getInMemoryEventStore();
      let onStartCalled = false;

      const processor = workflowProcessor({
        ...workflowOptions,
        hooks: {
          onStart: () => {
            onStartCalled = true;
            return Promise.resolve();
          },
        },
      });

      // When
      await processor.start({
        session: { messageStore: eventStore },
      });

      // Then
      assertEqual(true, onStartCalled);
    });

    void it('should call onClose hook on close', async () => {
      // Given
      await using eventStore = getInMemoryEventStore();
      let onCloseCalled = false;

      const processor = workflowProcessor({
        ...workflowOptions,
        hooks: {
          onClose: () => {
            onCloseCalled = true;
            return Promise.resolve();
          },
        },
      });

      await processor.start({
        session: { messageStore: eventStore },
      });

      // When
      await processor.close({
        session: { messageStore: eventStore },
      });

      // Then
      assertEqual(true, onCloseCalled);
    });

    void it('should set isActive to false when close is called', async () => {
      // Given
      await using eventStore = getInMemoryEventStore();
      const processor = workflowProcessor(workflowOptions);

      // When
      await processor.start({
        session: { messageStore: eventStore },
      });
      assertEqual(true, processor.isActive);

      await processor.close({
        session: { messageStore: eventStore },
      });

      // Then
      assertEqual(false, processor.isActive);
    });

    void it('should automatically close on SIGTERM', async () => {
      // Given
      await using eventStore = getInMemoryEventStore();
      let closeCalled = false;

      const processor = workflowProcessor({
        ...workflowOptions,
        hooks: {
          onClose: () => {
            closeCalled = true;
            return Promise.resolve();
          },
        },
      });

      await processor.start({
        session: { messageStore: eventStore },
      });
      assertEqual(true, processor.isActive);

      // When - emit SIGTERM
      process.emit('SIGTERM');
      await Promise.resolve();

      // Then
      assertEqual(false, processor.isActive);
      assertEqual(true, closeCalled);
    });

    void it('should automatically close on SIGINT', async () => {
      // Given
      await using eventStore = getInMemoryEventStore();
      const processor = workflowProcessor(workflowOptions);

      await processor.start({
        session: { messageStore: eventStore },
      });
      assertEqual(true, processor.isActive);

      // When
      process.emit('SIGINT');
      await Promise.resolve();

      // Then
      assertEqual(false, processor.isActive);
    });

    void it('should not process messages not in canHandle list', async () => {
      // Given
      await using eventStore = getInMemoryEventStore();
      const processor = workflowProcessor(workflowOptions);

      const unknownMessage = recorded({
        type: 'UnknownMessageType',
        data: { someData: 'value' },
      } as unknown as InitiateGroupCheckout);

      await processor.start({
        session: { messageStore: eventStore },
      });

      // When
      await processor.handle([unknownMessage], {
        session: { messageStore: eventStore },
      });
      // Then - reactor filtered the message before eachMessage; no assertion needed beyond no crash
    });

    void it('should process only matching messages in a mixed batch', async () => {
      // Given
      await using eventStore = getInMemoryEventStore();
      const groupCheckoutId = randomUUID();
      const guestStayAccountIds = [randomUUID()];
      const now = Clock.nowDate();

      const processor = workflowProcessor(workflowOptions);

      const matchingMessage = recorded<InitiateGroupCheckout>({
        type: 'InitiateGroupCheckout',
        kind: 'Command',
        data: {
          groupCheckoutId,
          clerkId: 'clerk-1',
          guestStayAccountIds,
          now,
        },
      });

      const nonMatchingMessage = recorded({
        type: 'SomeOtherMessageType',
        data: { value: 'test' },
      } as unknown as InitiateGroupCheckout);

      await processor.start({
        session: { messageStore: eventStore },
      });

      // When
      await processor.handle([nonMatchingMessage, matchingMessage], {
        session: { messageStore: eventStore },
      });

      // Then - only the matching message should be processed
      const { events } = await eventStore.readStream(
        workflowStreamName({
          workflowName: 'GroupCheckoutWorkflow',
          workflowId: groupCheckoutId,
        }),
      );
      assertThatArray(events).isNotEmpty();
      assertEqual(
        'GroupCheckoutWorkflow:InitiateGroupCheckout',
        events[0]!.type,
      );
    });
  });

  void describe('router', () => {
    // Simulate what the consumer delivers back from the workflow stream:
    // an output message stamped with action metadata but no input flag.
    // Cast to RecordedMessage<GroupCheckoutInput> to satisfy the processor's
    // public handle() signature: the runtime value is an output type.
    const recordedOutput = <T extends GroupCheckoutOutput>(
      message: T,
      wfStreamName: string,
    ): RecordedMessage<GroupCheckoutInput> =>
      ({
        ...message,
        kind: message.kind ?? 'Event',
        metadata: {
          streamName: wfStreamName,
          streamPosition: 2n,
          messageId: randomUUID(),
          action: 'Published',
          // intentionally no `input: true`: this is an output
        },
      }) as unknown as RecordedMessage<GroupCheckoutInput>;

    void it('should call router for output messages (dispatched by metadata, not type name)', async () => {
      // Given
      await using eventStore = getInMemoryEventStore();
      const groupCheckoutId = randomUUID();
      const streamName = workflowStreamName({
        workflowName: 'GroupCheckoutWorkflow',
        workflowId: groupCheckoutId,
      });

      let routerCalledWith: RecordedMessage<CheckOut> | CheckOut | undefined;

      const processor = workflowProcessor({
        ...workflowOptions,
        outputHandler: workflowOutputHandler<
          GroupCheckoutInput,
          GroupCheckoutOutput,
          CheckOut
        >({
          canHandle: ['CheckOut'],
          eachMessage: (msg) => {
            routerCalledWith = msg;
            return [];
          },
        }),
      });

      const outputMessage = recordedOutput<CheckOut>(
        {
          type: 'CheckOut',
          kind: 'Command',
          data: { guestStayAccountId: randomUUID(), groupCheckoutId },
        },
        streamName,
      );

      await processor.start({ session: { messageStore: eventStore } });

      // When
      // TODO: Fix this when combined message metadata doesn't return `now` and other metadata

      await processor.handle([outputMessage], {
        session: { messageStore: eventStore },
      });

      // Then
      assertOk(routerCalledWith);
      assertEqual('CheckOut', routerCalledWith.type);
      // data is fully typed as CheckOut's data: no cast needed
      assertOk(routerCalledWith.data.guestStayAccountId);
    });

    void it('should NOT call router for input-flagged messages even if type is in canHandle', async () => {
      // Given
      await using eventStore = getInMemoryEventStore();
      const groupCheckoutId = randomUUID();
      const guestStayAccountId = randomUUID();
      const streamName = workflowStreamName({
        workflowName: 'GroupCheckoutWorkflow',
        workflowId: groupCheckoutId,
      });

      let routerCalled = false;

      const processor = workflowProcessor({
        ...workflowOptions,
        outputHandler: {
          // GroupCheckoutFailed is an output type: but we send it as an input
          canHandle: ['GroupCheckoutFailed'],
          eachMessage: () => {
            routerCalled = true;
            return [];
          },
        },
      });

      // Seed the stream so GuestCheckedOut has a workflow state to update
      await handleWorkflow(eventStore, {
        type: 'InitiateGroupCheckout',
        kind: 'Command',
        data: {
          groupCheckoutId,
          clerkId: 'clerk',
          guestStayAccountIds: [guestStayAccountId],
          now: Clock.nowDate(),
        },
      });

      // An input-flagged GuestCheckedOut arriving in the workflow stream
      const inputMessage = {
        type: 'GuestCheckedOut',
        data: {
          guestStayAccountId,
          checkedOutAt: Clock.nowDate(),
          groupCheckoutId,
        },
        kind: 'Event',
        metadata: {
          streamName,
          streamPosition: 3n,
          messageId: randomUUID(),
          input: true, // ← key: this is an input, not an output
          action: 'Received',
        },
      } as unknown as RecordedMessage<GroupCheckoutInput>;

      await processor.start({ session: { messageStore: eventStore } });

      // When
      // TODO: Fix this when combined message metadata doesn't return `now` and other metadata
      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
      await processor.handle([inputMessage as any], {
        session: { messageStore: eventStore },
      });

      // Then
      // Router must not have been called: metadata.input===true routes to handler
      assertFalse(routerCalled);
    });

    void it('router returning an Input message appends it to the workflow stream', async () => {
      // Given
      await using eventStore = getInMemoryEventStore();
      const groupCheckoutId = randomUUID();
      const guestStayAccountId = randomUUID();
      const streamName = workflowStreamName({
        workflowName: 'GroupCheckoutWorkflow',
        workflowId: groupCheckoutId,
      });

      const responseEvent: GuestCheckedOut = {
        type: 'GuestCheckedOut',
        data: {
          guestStayAccountId,
          checkedOutAt: Clock.nowDate(),
          groupCheckoutId,
        },
      };

      const processor = workflowProcessor({
        ...workflowOptions,
        outputHandler: workflowOutputHandler<
          GroupCheckoutInput,
          GroupCheckoutOutput,
          CheckOut
        >({
          canHandle: ['CheckOut'],
          eachMessage: (msg) => {
            return {
              ...responseEvent,
              data: {
                ...responseEvent.data,
                guestStayAccountId: msg.data.guestStayAccountId,
              },
            };
          },
        }),
      });

      const outputMessage = recordedOutput<CheckOut>(
        {
          type: 'CheckOut',
          kind: 'Command',
          data: { guestStayAccountId, groupCheckoutId },
        },
        streamName,
      );

      await processor.start({ session: { messageStore: eventStore } });

      // When
      // TODO: Fix this when combined message metadata doesn't return `now` and other metadata

      await processor.handle([outputMessage], {
        session: { messageStore: eventStore },
      });

      // Then - the response is appended to the workflow stream
      const { events } = await eventStore.readStream(streamName);
      assertThatArray(events).isNotEmpty();
      assertEqual('GuestCheckedOut', events[events.length - 1]!.type);
    });

    void it('router appends returned input with output message context', async () => {
      // Given
      const contextGenerator = testObservabilityContextGenerator({
        traceIds: ['processor-trace', 'message-trace', 'append-trace'],
        spanIds: [
          'processor-span',
          'message-span',
          'append-span',
          'create-span',
        ],
        messageIds: 'appended-message',
        correlationIds: 'unused-correlation',
      });
      const tracer = collectingTracer({ contextGenerator });
      await using eventStore = getInMemoryEventStore({
        observability: { tracer, contextGenerator },
      });
      const groupCheckoutId = randomUUID();
      const guestStayAccountId = randomUUID();
      const streamName = workflowStreamName({
        workflowName: 'GroupCheckoutWorkflow',
        workflowId: groupCheckoutId,
      });
      const responseEvent: GuestCheckedOut = {
        type: 'GuestCheckedOut',
        data: {
          guestStayAccountId,
          checkedOutAt: Clock.nowDate(),
          groupCheckoutId,
        },
      };
      const processor = workflowProcessor({
        ...workflowOptions,
        observability: { tracer, contextGenerator },
        outputHandler: workflowOutputHandler<
          GroupCheckoutInput,
          GroupCheckoutOutput,
          CheckOut
        >({
          canHandle: ['CheckOut'],
          eachMessage: () => responseEvent,
        }),
      });
      const outputMessage = {
        type: 'CheckOut',
        data: { guestStayAccountId, groupCheckoutId },
        kind: 'Command',
        metadata: {
          streamName,
          streamPosition: 2n,
          messageId: 'checkout-message',
          correlationId: 'checkout-correlation',
          action: 'Sent',
        },
      } as unknown as RecordedMessage<GroupCheckoutInput>;

      await processor.start({ session: { messageStore: eventStore } });

      // When
      await processor.handle([outputMessage], {
        session: { messageStore: eventStore },
      });

      // Then
      const { events } = await eventStore.readStream(streamName);

      // trace/span come from the message's create span, not the output message scope
      assertMatches(
        {
          messageId: 'appended-message',
          correlationId: 'checkout-correlation',
          causationId: 'checkout-message',
          traceId: 'append-trace',
          spanId: 'create-span',
        },
        events.at(-1)?.metadata,
      );
    });

    void it('router returning [] is a no-op', async () => {
      // Given
      await using eventStore = getInMemoryEventStore();
      const groupCheckoutId = randomUUID();
      const streamName = workflowStreamName({
        workflowName: 'GroupCheckoutWorkflow',
        workflowId: groupCheckoutId,
      });

      const processor = workflowProcessor({
        ...workflowOptions,
        outputHandler: { canHandle: ['CheckOut'], eachMessage: () => [] },
      });

      const outputMessage = recordedOutput<CheckOut>(
        {
          type: 'CheckOut',
          kind: 'Command',
          data: { guestStayAccountId: randomUUID(), groupCheckoutId },
        },
        streamName,
      );

      await processor.start({ session: { messageStore: eventStore } });

      // When
      // TODO: Fix this when combined message metadata doesn't return `now` and other metadata
      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
      await processor.handle([outputMessage as any], {
        session: { messageStore: eventStore },
      });

      // Then
      // Stream must not have been created
      assertFalse(await eventStore.streamExists(streamName));
    });

    void it('router returning EmmettError stops processing', async () => {
      // Given
      await using eventStore = getInMemoryEventStore();
      const groupCheckoutId = randomUUID();
      const streamName = workflowStreamName({
        workflowName: 'GroupCheckoutWorkflow',
        workflowId: groupCheckoutId,
      });

      const processor = workflowProcessor({
        ...workflowOptions,
        outputHandler: {
          canHandle: ['CheckOut'],
          eachMessage: () => new EmmettError('routing failed'),
        },
      });

      const outputMessage = recordedOutput<CheckOut>(
        {
          type: 'CheckOut',
          kind: 'Command',
          data: { guestStayAccountId: randomUUID(), groupCheckoutId },
        },
        streamName,
      );

      await processor.start({ session: { messageStore: eventStore } });

      // When
      // TODO: Fix this when combined message metadata doesn't return `now` and other metadata
      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
      const result = await processor.handle([outputMessage as any], {
        session: { messageStore: eventStore },
      });

      // Then
      assertMatches({ type: 'STOP' }, result);
    });

    const checkOutAnsweredByOutputHandler = async (
      separateInputInboxFromProcessing: boolean,
    ) => {
      const eventStore = getInMemoryEventStore();
      const groupCheckoutId = randomUUID();
      const guestStayAccountId = randomUUID();
      const now = Clock.nowDate();
      const streamName = workflowStreamName({
        workflowName: 'GroupCheckoutWorkflow',
        workflowId: groupCheckoutId,
      });

      const processor = workflowProcessor({
        ...workflowOptions,
        separateInputInboxFromProcessing,
        outputHandler: workflowOutputHandler<
          GroupCheckoutInput,
          GroupCheckoutOutput,
          CheckOut
        >({
          canHandle: ['CheckOut'],
          eachMessage: (msg): GuestCheckedOut => ({
            type: 'GuestCheckedOut',
            data: {
              guestStayAccountId: msg.data.guestStayAccountId,
              checkedOutAt: now,
              groupCheckoutId,
            },
          }),
        }),
      });

      await handleWorkflow(eventStore, {
        type: 'InitiateGroupCheckout',
        kind: 'Command',
        data: {
          groupCheckoutId,
          clerkId: 'clerk-1',
          guestStayAccountIds: [guestStayAccountId],
          now,
        },
      });

      await processor.start({ session: { messageStore: eventStore } });

      await processor.handle(
        [
          recordedOutput<CheckOut>(
            {
              type: 'CheckOut',
              kind: 'Command',
              data: { guestStayAccountId, groupCheckoutId },
            },
            streamName,
          ),
        ],
        { session: { messageStore: eventStore } },
      );

      const { events } = await eventStore.readStream<GuestCheckedOut>(
        streamName,
        { from: 4n },
      );
      const answer = events[0]!;

      return {
        deliverAnswer: () =>
          processor.handle([answer], {
            session: { messageStore: eventStore },
          }),
        storedTypes: async () =>
          (await eventStore.readStream(streamName)).events.map((e) => e.type),
      };
    };

    void it.each([true, false])(
      'stores the output handler answer once and decides on it when it is delivered, with separateInputInboxFromProcessing: %s',
      async (separateInputInboxFromProcessing) => {
        // Given
        const { deliverAnswer, storedTypes } =
          await checkOutAnsweredByOutputHandler(
            separateInputInboxFromProcessing,
          );

        // When
        await deliverAnswer();

        // Then
        assertDeepEqual(
          [
            'GroupCheckoutWorkflow:InitiateGroupCheckout',
            'GroupCheckoutInitiated',
            'CheckOut',
            'GuestCheckedOut',
            'GroupCheckoutCompleted',
          ],
          await storedTypes(),
        );
      },
    );

    void it.each([true, false])(
      'decides on a redelivered output handler answer only once, with separateInputInboxFromProcessing: %s',
      async (separateInputInboxFromProcessing) => {
        // Given
        const { deliverAnswer, storedTypes } =
          await checkOutAnsweredByOutputHandler(
            separateInputInboxFromProcessing,
          );
        await deliverAnswer();

        // When
        await deliverAnswer();

        // Then
        assertDeepEqual(
          [
            'GroupCheckoutWorkflow:InitiateGroupCheckout',
            'GroupCheckoutInitiated',
            'CheckOut',
            'GuestCheckedOut',
            'GroupCheckoutCompleted',
          ],
          await storedTypes(),
        );
      },
    );

    void it('copies an input marked as input in another stream into its inbox with the prefix, in separated inbox mode', async () => {
      // Given
      await using eventStore = getInMemoryEventStore();
      const groupCheckoutId = randomUUID();
      const otherStreamName = `other-workflow-${randomUUID()}`;
      await eventStore.appendToStream<
        Event<'GuestCheckedOut', GuestCheckedOut['data'], { input: boolean }>
      >(otherStreamName, [
        {
          type: 'GuestCheckedOut',
          data: {
            guestStayAccountId: randomUUID(),
            checkedOutAt: Clock.nowDate(),
            groupCheckoutId,
          },
          metadata: { input: true },
        },
      ]);
      const {
        events: [inputFromOtherStream],
      } = await eventStore.readStream<GuestCheckedOut>(otherStreamName);

      const processor = workflowProcessor<
        GroupCheckoutInput,
        GroupCheckout,
        GroupCheckoutOutput,
        AnyRecordedMessageMetadata
      >({
        ...workflowOptions,
        separateInputInboxFromProcessing: true,
      });
      await processor.start({ session: { messageStore: eventStore } });

      // When
      await processor.handle([inputFromOtherStream!], {
        session: { messageStore: eventStore },
      });

      // Then
      const { events } = await eventStore.readStream(
        workflowStreamName({
          workflowName: 'GroupCheckoutWorkflow',
          workflowId: groupCheckoutId,
        }),
      );
      assertDeepEqual(
        ['GroupCheckoutWorkflow:GuestCheckedOut'],
        events.map((e) => e.type),
      );
    });

    void it('router response is appended to the workflow stream, derived from getWorkflowId', async () => {
      // Given: the output message's metadata.streamName is intentionally a
      // different value: the processor must derive the target stream from
      // getWorkflowId, not from message.metadata.streamName
      await using eventStore = getInMemoryEventStore();
      const groupCheckoutId = randomUUID();
      const guestStayAccountId = randomUUID();
      const correctStream = workflowStreamName({
        workflowName: 'GroupCheckoutWorkflow',
        workflowId: groupCheckoutId,
      });
      const wrongStream = `some-other-stream-${randomUUID()}`;

      const responseEvent: GuestCheckedOut = {
        type: 'GuestCheckedOut',
        data: {
          guestStayAccountId,
          checkedOutAt: Clock.nowDate(),
          groupCheckoutId,
        },
      };

      const processor = workflowProcessor({
        ...workflowOptions,
        outputHandler: {
          canHandle: ['CheckOut'],
          eachMessage: () => responseEvent,
        },
      });

      // Output message carries wrongStream as metadata.streamName
      const outputMessage = recordedOutput<CheckOut>(
        {
          type: 'CheckOut',
          kind: 'Command',
          data: { guestStayAccountId, groupCheckoutId },
        },
        wrongStream,
      );

      await processor.start({ session: { messageStore: eventStore } });

      // When
      // TODO: Fix this when combined message metadata doesn't return `now` and other metadata
      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
      await processor.handle([outputMessage as any], {
        session: { messageStore: eventStore },
      });

      // Then
      // Response must land on the workflow stream, not the wrong stream
      const { events } = await eventStore.readStream(correctStream);
      assertThatArray(events).isNotEmpty();
      assertEqual('GuestCheckedOut', events[events.length - 1]!.type);

      assertFalse(await eventStore.streamExists(wrongStream));
    });
  });

  void it('logs a failing workflow once, on the processor message span', async () => {
    const groupCheckoutId = randomUUID();
    const input = recorded<InitiateGroupCheckout>({
      type: 'InitiateGroupCheckout',
      kind: 'Command',
      data: {
        groupCheckoutId,
        clerkId: 'clerk-1',
        guestStayAccountIds: ['guest-1'],
        now: Clock.nowDate(),
      },
    });

    await ObservabilitySpec.for({ naming: EmmettTelemetryNaming })(
      (observability) => ({
        eventStore: getInMemoryEventStore({ observability }),
        processor: workflowProcessor({
          ...workflowOptions,
          processorId: 'group-checkout',
          workflow: {
            ...workflowOptions.workflow,
            decide: () => {
              throw new EmmettError('boom');
            },
          },
          observability,
        }),
      }),
    )
      .when(async ({ eventStore, processor }) => {
        await processor.start({ session: { messageStore: eventStore } });
        await processor.handle([input], {
          session: { messageStore: eventStore },
        });
      })
      .then(({ spans }) =>
        spans
          .loggedCount(1, 'error')
          .logged('error', 'emmett.processor.message.handle.exception'),
      );
  });
});
