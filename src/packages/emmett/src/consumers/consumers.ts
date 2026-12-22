import {
  startStopwatch,
  type ObservabilityScope,
  type ObservableGauge,
  type SpanLink,
} from '@event-driven-io/almanac';
import { v7 as uuid } from 'uuid';
import { EmmettError } from '../errors';
import type { AsyncRetryOptions } from '../resiliency';
import { MessageSourceControlMessage } from '../eventStore/events';
import {
  type AnyMessageProcessorFactory,
  type ProcessorFactoryDefaults,
  ConsumerStartPositions,
  type CurrentMessageProcessorPosition,
  type MessageProcessor,
  ProcessorCheckpoint,
  type RegisterMessageProcessor,
  type WaitOptions,
  withMessageProcessorFactory,
} from '../processors';
import { mergeObservability } from '../observability';
import { stateMachine } from '../taskProcessing/stateMachine';
import type { Clock } from '../utils/clock';
import type { Scheduler } from '../utils/scheduler';
import { FusionStreams } from '../streaming';
import {
  withSourceBehaviours,
  type EventStoreBehaviour,
} from '../eventStore/eventStoreBehaviour';
import type {
  AnyEvent,
  AnyReadEventMetadata,
  Message,
  AnyMessageHandlerContext,
  PartialHandlerContext,
  RecordedMessage,
} from '../typing';
import { asyncAwaiter, asyncDisposable } from '../utils';
import { combineErrors, onShutdown, runSteps } from '../utils/lifecycle';
import type {
  MessageSource,
  MessageSourceMessage,
} from './messageSources/messageSource';
import {
  readWithRetry,
  type MessageConsumerResilienceOptions,
} from './consumerReadRetry';
import {
  consumerCollector,
  consumerObservability,
  type ConsumerObservabilityConfig,
} from './observability';

/**
 * Lifecycle status of a {@link MessageConsumer}, moving one step at a time:
 * `'stopped' -> 'starting' -> 'running' -> 'stopping' -> 'stopped'`, and
 * `'closing' -> 'closed'` on `close()`.
 */
export type ConsumerStatus =
  'stopped' | 'starting' | 'running' | 'stopping' | 'closing' | 'closed';

/**
 * Condition that makes a running consumer stop on its own. Either key stops it
 * as soon as the source reports it has nothing left to deliver, which is what
 * drains a live stream, e.g. a blue-green projection rebuild. A message
 * appended while the consumer runs may still be processed, since the source
 * delivers it before reporting that.
 */
export type MessageConsumerUntilCondition = {
  noMessagesLeft?: boolean;
  caughtUp?: boolean;
};

/**
 * What a store's user passes to get a consumer. The store adds the source and
 * the rest of the wiring itself, see {@link MessageConsumerSetup}.
 */
export type MessageConsumerOptions<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ConsumerMessageType extends Message = any,
> = {
  consumerId?: string;
  observability?: ConsumerObservabilityConfig;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  processors?: Array<MessageProcessor<ConsumerMessageType, any, any>>;
  until?: MessageConsumerUntilCondition;
  defaultTimeout?: number;
  processorDefaults?: { retry?: AsyncRetryOptions };
  behaviours?: EventStoreBehaviour[];
  resilience?: MessageConsumerResilienceOptions;
  clock?: Clock;
  scheduler?: Scheduler;
  hooks?: ConsumerHooks;
};

/**
 * Reads messages from a source and passes them to its processors. Close it with
 * `close()` or `await using`. A started consumer also closes on SIGTERM or
 * SIGINT in the `work` shutdown step.
 */
export type MessageConsumer<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ConsumerMessageType extends Message = any,
  ReactorFactory extends AnyMessageProcessorFactory<ConsumerMessageType> =
    never,
  ProjectorFactory extends AnyMessageProcessorFactory<ConsumerMessageType> =
    never,
  WorkflowProcessorFactory extends
    AnyMessageProcessorFactory<ConsumerMessageType> = never,
> = Readonly<{
  consumerId: string;
  /**
   * Current lifecycle status of the consumer.
   */
  status: ConsumerStatus;
  /**
   * `true` while `status` is `'starting'`, `'running'`, or `'stopping'`.
   */
  isRunning: boolean;
  init: () => Promise<void>;
  /**
   * Starts consuming messages. Resolves when the consumer stops. With
   * `until` set to stop when no messages are left or when caught up, the
   * consumer stops on its own.
   */
  start: () => Promise<void>;
  /**
   * Stops the current run: waits for any in-flight batch to finish, stops all
   * processors so they release their locks, and runs `hooks.onStop`. Keeps
   * connections open so the consumer can be started again. Idempotent when
   * already stopped or closed.
   */
  stop: () => Promise<void>;
  /**
   * Stops the consumer if running, then closes its processors, message source,
   * and runs `hooks.onClose`. Terminal: calling `start()` afterwards rejects
   * with {@link EmmettError}. Idempotent when already closed.
   */
  close: () => Promise<void>;
  /**
   * Resolves once the consumer started.
   */
  whenStarted: () => Promise<void>;
  /**
   * Resolves once every processor has processed up to the given position,
   * typically an append result's `lastEventGlobalPosition`. Resolves
   * immediately when that point was already processed, so a test can append
   * and then wait without racing the poller. Rejects on
   * {@link WaitOptions.timeout}.
   */
  whenProcessed: (
    position: ProcessorCheckpoint,
    options?: WaitOptions,
  ) => Promise<void>;
  /**
   * Resolves once every processor has processed up to the store's last
   * committed checkpoint as of the call. The everyday test wait: start, append,
   * `whenCaughtUp`, assert. Rejects on {@link WaitOptions.timeout}.
   */
  whenCaughtUp: (options?: WaitOptions) => Promise<void>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  processors: ReadonlyArray<MessageProcessor<ConsumerMessageType, any, any>>;

  reactor: ([ReactorFactory] extends [never] ? unknown : ReactorFactory) &
    RegisterMessageProcessor<ConsumerMessageType>;
  projector: ([ProjectorFactory] extends [never] ? unknown : ProjectorFactory) &
    RegisterMessageProcessor<ConsumerMessageType & AnyEvent>;
  workflowProcessor: ([WorkflowProcessorFactory] extends [never]
    ? unknown
    : WorkflowProcessorFactory) &
    RegisterMessageProcessor<ConsumerMessageType>;
}> &
  AsyncDisposable;

/**
 * Wraps everything the consumer does against the store, mirroring
 * {@link MessageProcessingScope} on the processor side. SQLite is the reason
 * this is a function rather than a static context object: it needs its work
 * wrapped in `pool.withConnection`.
 */
export type MessageConsumerScope<
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
> = <Result>(
  handler: (context: PartialHandlerContext<HandlerContext>) => Promise<Result>,
) => Promise<Result>;

export const DefaultConsumerBatchSize = 100;
export const DefaultConsumerBatchDeadlineInMs = 50;

/**
 * Hooks that every consumer takes.
 */
export type ConsumerHooks = {
  /**
   * Called when the consumer initialises, before its processors initialise.
   */
  onInit?: () => Promise<void>;
  /**
   * Called each time a run stops, once processors have stopped and released
   * their locks and `status` is `'stopped'`. Do not await `stop()`, `close()`,
   * or `start()` of the same consumer inside this hook.
   */
  onStop?: () => Promise<void>;
  /**
   * Called when the consumer closes, after it stops reading and closes its
   * source, and before it closes the pool or client it created. Do not await
   * `stop()`, `close()`, or `start()` of the same consumer inside this hook.
   */
  onClose?: () => Promise<void>;
};

/**
 * Everything {@link consumer} needs to wire a source to processors, which is
 * what a store fills in around the {@link MessageConsumerOptions} it was given.
 */
export type MessageConsumerSetup<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ConsumerMessageType extends Message = any,
  MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
  ReactorFactory extends AnyMessageProcessorFactory<ConsumerMessageType> =
    never,
  ProjectorFactory extends AnyMessageProcessorFactory<ConsumerMessageType> =
    never,
  WorkflowProcessorFactory extends
    AnyMessageProcessorFactory<ConsumerMessageType> = never,
> = MessageConsumerOptions<ConsumerMessageType> & {
  source: MessageSource<ConsumerMessageType, MessageMetadataType>;
  reactorFactory: ReactorFactory;
  projectorFactory: ProjectorFactory;
  workflowProcessorFactory: WorkflowProcessorFactory;
  scope?: MessageConsumerScope<HandlerContext>;
  batchSize?: number;
  /**
   * How long a partial batch may wait for more messages before the processors
   * get it anyway. Keeps a slow trickle of messages moving instead of holding
   * them until enough of them arrive to fill a batch.
   */
  batchDeadlineInMs?: number;
};

type SplitBatch<
  ConsumerMessageType extends Message,
  MessageMetadataType extends AnyReadEventMetadata,
> = {
  messages: RecordedMessage<ConsumerMessageType, MessageMetadataType>[];
  caughtUp: boolean;
};

const splitControlMessages = <
  ConsumerMessageType extends Message,
  MessageMetadataType extends AnyReadEventMetadata,
>(
  messages: MessageSourceMessage<ConsumerMessageType, MessageMetadataType>[],
): SplitBatch<ConsumerMessageType, MessageMetadataType> => {
  const result: RecordedMessage<ConsumerMessageType, MessageMetadataType>[] =
    [];
  let caughtUp = false;

  for (const message of messages) {
    if (MessageSourceControlMessage.is(message)) {
      caughtUp = true;
      continue;
    }
    result.push(message);
  }

  return { messages: result, caughtUp };
};

const rejectedReasons = (
  results: readonly PromiseSettledResult<unknown>[],
): unknown[] =>
  results
    .filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    )
    .map((result): unknown => result.reason);

/**
 * Creates a consumer from a message source and the processor factories a
 * driver gives. The driver consumers are built with it.
 *
 * @returns A consumer that is not started yet.
 */
export const consumer = <
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ConsumerMessageType extends Message = any,
  MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
  ReactorFactory extends AnyMessageProcessorFactory<ConsumerMessageType> =
    never,
  ProjectorFactory extends AnyMessageProcessorFactory<ConsumerMessageType> =
    never,
  WorkflowProcessorFactory extends
    AnyMessageProcessorFactory<ConsumerMessageType> = never,
>(
  options: MessageConsumerSetup<
    ConsumerMessageType,
    MessageMetadataType,
    HandlerContext,
    ReactorFactory,
    ProjectorFactory,
    WorkflowProcessorFactory
  >,
): MessageConsumer<
  ConsumerMessageType,
  ReactorFactory,
  ProjectorFactory,
  WorkflowProcessorFactory
> => {
  const { batchSize, batchDeadlineInMs, hooks, until } = options;
  const stopsOnItsOwn =
    until?.noMessagesLeft === true || until?.caughtUp === true;
  const source = withSourceBehaviours(options.source, options.behaviours);

  const processors: NonNullable<typeof options.processors> = [];

  const scope: MessageConsumerScope<HandlerContext> =
    options.scope ?? ((handler) => handler({}));

  const messageSource: Pick<MessageSource, 'name' | 'partition'> | undefined =
    source.name !== undefined || source.partition !== undefined
      ? { name: source.name, partition: source.partition }
      : undefined;

  const consumerId = options.consumerId ?? uuid();
  const collector = consumerCollector(consumerObservability(options));
  const lifecycleContext = () => ({
    consumerId,
    processorCount: processors.length,
  });

  const withObservabilityScope =
    (
      observabilityScope: ObservabilityScope,
    ): MessageConsumerScope<HandlerContext> =>
    (handler) =>
      scope((context) => handler({ ...context, observabilityScope }));

  let isInitialized = false;

  const register: RegisterMessageProcessor<ConsumerMessageType> = (
    processor,
  ) => {
    if (processors.includes(processor)) return processor;

    if (processors.some(({ id }) => id === processor.id))
      throw new EmmettError(
        `Processor with id '${processor.id}' is already registered in this consumer. Ensure that each processor has a unique id.`,
      );

    processors.push(processor);

    return processor;
  };

  for (const processor of options.processors ?? []) register(processor);

  const withProcessorDefaults = (
    processorOptions: ProcessorFactoryDefaults,
  ): ProcessorFactoryDefaults => ({
    ...processorOptions,
    observability: mergeObservability(
      options.observability,
      processorOptions.observability,
    ),
    retry: processorOptions.retry ?? options.processorDefaults?.retry,
    behaviours: processorOptions.behaviours ?? options.behaviours,
    clock: processorOptions.clock ?? options.clock,
    scheduler: processorOptions.scheduler ?? options.scheduler,
  });

  const stopProcessors = async (
    observabilityScope: ObservabilityScope,
  ): Promise<void> => {
    if (processors.length === 0) return;

    const results = await withObservabilityScope(observabilityScope)(
      (context) => Promise.allSettled(processors.map((p) => p.stop(context))),
    );
    const error = combineErrors(
      rejectedReasons(results),
      'Failed to stop processors',
    );
    if (error) throw error;
  };

  const closeProcessors = async (
    observabilityScope: ObservabilityScope,
  ): Promise<void> => {
    if (processors.length === 0) return;

    const results = await withObservabilityScope(observabilityScope)(
      (context) => Promise.allSettled(processors.map((p) => p.close(context))),
    );
    const error = combineErrors(
      rejectedReasons(results),
      'Failed to close processors',
    );
    if (error) throw error;
  };

  let startLink: SpanLink | undefined;
  let failedProcessorId: string | undefined;

  const initConsumer = (
    observabilityScope?: ObservabilityScope,
  ): Promise<void> =>
    (observabilityScope ? withObservabilityScope(observabilityScope) : scope)(
      async (context) => {
        if (isInitialized) return;

        if (hooks?.onInit) await hooks.onInit();

        for (const processor of processors) {
          try {
            await processor.init(context);
          } catch (error) {
            failedProcessorId = processor.id;
            throw error;
          }
        }

        isInitialized = true;
      },
    );

  const observeLag = (): ObservableGauge[] => {
    const { countMessagesBetween } = source;
    if (!countMessagesBetween) return [];

    return collector.observeLag(async () => {
      const handled = processors.map((processor) => ({
        processorId: processor.id,
        checkpoint: processor.lastHandledCheckpoint,
        lagDuration: processor.lastHandledMessageAge?.(),
      }));
      const lastCheckpoint = await source.readLastMessageCheckpoint();
      if (lastCheckpoint === null)
        return handled.map(({ processorId, lagDuration }) => ({
          processorId,
          lag: 0,
          lagDuration,
        }));

      const lagByCheckpoint = new Map<ProcessorCheckpoint | null, number>();
      const results: {
        processorId: string;
        lag: number;
        lagDuration: number | undefined;
      }[] = [];

      for (const { processorId, checkpoint, lagDuration } of handled) {
        let lag: number;
        if (
          checkpoint !== null &&
          ProcessorCheckpoint.compare(checkpoint, lastCheckpoint) >= 0
        ) {
          lag = 0;
        } else if (lagByCheckpoint.has(checkpoint)) {
          lag = lagByCheckpoint.get(checkpoint)!;
        } else {
          lag = await countMessagesBetween(checkpoint, lastCheckpoint);
          lagByCheckpoint.set(checkpoint, lag);
        }

        results.push({ processorId, lag, lagDuration });
      }

      return results;
    });
  };

  const startConsumer = (
    signal: AbortSignal,
  ): Promise<ConsumerStartPositions | undefined> => {
    startLink = undefined;
    failedProcessorId = undefined;

    return collector.lifecycle.start(
      lifecycleContext(),
      signal,
      async ({ scope: startScope, link }) => {
        startLink = link;

        if (!isInitialized) await initConsumer(startScope);

        return ConsumerStartPositions.resolve({
          processors,
          handlerContext: {},
          scope: (handler) =>
            withObservabilityScope(startScope)((context) =>
              handler({ ...context, signal }),
            ),
          readLastMessageCheckpoint: () => source.readLastMessageCheckpoint(),
        });
      },
    );
  };

  const handleBatch = (
    startPositions: ConsumerStartPositions,
    messages: RecordedMessage<ConsumerMessageType, MessageMetadataType>[],
    waitInSeconds: number,
    signal: AbortSignal,
  ): Promise<void> =>
    scope(async (context) => {
      const active = processors.filter((p) => p.isActive);
      if (active.length === 0) return;

      const handlerContext = messageSource
        ? { ...context, signal, messageSource }
        : { ...context, signal };

      const results = await Promise.allSettled(
        active.map((p) =>
          collector.traceDelivery(
            { processorId: p.id, waitInSeconds },
            async () =>
              p.handle(
                startPositions.afterStartPosition(p.id, messages),
                handlerContext,
              ),
          ),
        ),
      );

      const failures = results.flatMap((result, index) =>
        result.status === 'rejected'
          ? [
              {
                processorId: active[index]!.id,
                error: EmmettError.mapFrom(
                  result.reason as Error | { message?: string },
                ),
              },
            ]
          : [],
      );

      if (failures.length === 0) return;

      failedProcessorId = failures[0]!.processorId;
      throw combineErrors(
        failures.map((f) => f.error),
        'Failed to handle batch',
      )!;
    });

  const readBatches = async function* (
    from: CurrentMessageProcessorPosition,
    signal: AbortSignal,
  ): AsyncGenerator<
    RecordedMessage<ConsumerMessageType, MessageMetadataType>[]
  > {
    const batches = FusionStreams.from(
      readWithRetry(source, {
        from,
        batchSize,
        signal,
        retryOptions: options.resilience?.retryOptions,
        clock: options.clock,
        scheduler: options.scheduler,
        ...collector.readCallbacks({
          lifecycle: lifecycleContext,
          messageSource,
          processorCount: () => processors.filter((p) => p.isActive).length,
        }),
      }),
      { signal },
    ).chunk({
      size: batchSize ?? DefaultConsumerBatchSize,
      deadlineInMs: batchDeadlineInMs ?? DefaultConsumerBatchDeadlineInMs,
      scheduler: options.scheduler,
    });

    for await (const batch of batches) {
      const { messages, caughtUp } = splitControlMessages(batch);
      yield messages;
      if (caughtUp && stopsOnItsOwn) return;
    }
  };

  const consumeBatches = async (
    positions: ConsumerStartPositions,
    runningSignal: AbortSignal,
  ): Promise<void> => {
    let waitingForBatch = startStopwatch(options.clock);

    for await (const messages of readBatches(
      positions.earliestPosition,
      runningSignal,
    )) {
      if (messages.length > 0) {
        await handleBatch(
          positions,
          messages,
          waitingForBatch.elapsedSeconds(),
          runningSignal,
        );
      }

      if (!processors.some((p) => p.isActive)) break;

      waitingForBatch = startStopwatch(options.clock);
    }
  };

  const stopConsumer = (failure?: unknown): Promise<void> =>
    collector.lifecycle.stop(
      lifecycleContext(),
      (stopScope) => stopProcessors(stopScope),
      {
        startLink,
        failure,
        failedProcessorId,
      },
    );

  const onConsumerStopped = async (): Promise<void> => {
    if (hooks?.onStop) {
      await collector.lifecycle.onStop(lifecycleContext(), hooks.onStop);
    }
  };

  const closeConsumer = (): Promise<void> =>
    collector.lifecycle.close(
      lifecycleContext(),
      ({ scope: closeScope, sourceClose, onClose }) =>
        runSteps(
          [
            () => closeProcessors(closeScope),
            () =>
              source.close ? sourceClose(() => source.close()) : undefined,
            () => (hooks?.onClose ? onClose(hooks.onClose) : undefined),
          ],
          'Failed to close consumer',
        ),
    );

  const lifecycle = consumerLifecycle({
    canStart: () => {
      if (processors.length === 0) {
        return new EmmettError(
          'Cannot start consumer without at least a single processor',
        );
      }
      return undefined;
    },
    start: startConsumer,
    run: consumeBatches,
    onRunning: () => {
      const gauges = observeLag();
      return () => {
        for (const gauge of gauges) gauge.remove();
      };
    },
    stop: stopConsumer,
    onStopped: onConsumerStopped,
    close: closeConsumer,
    onAlreadyRunning: () =>
      collector.lifecycle.recordStartOutcome(
        lifecycleContext(),
        'already_running',
      ),
    onCancelledBeforeStart: () =>
      collector.lifecycle.recordStartOutcome(lifecycleContext(), 'cancelled'),
  });

  const whenCaughtUp = async (waitOptions?: WaitOptions): Promise<void> => {
    const lastCheckpoint = await source.readLastMessageCheckpoint();

    if (lastCheckpoint === null) return;

    await Promise.all(
      processors.map((p) => p.whenProcessed(lastCheckpoint, waitOptions)),
    );
  };

  return asyncDisposable({
    consumerId,
    get status() {
      return lifecycle.status;
    },
    get isRunning() {
      return lifecycle.isRunning;
    },
    processors,
    whenStarted: () => lifecycle.whenStarted(),
    whenProcessed: (position, waitOptions): Promise<void> =>
      Promise.all(
        processors.map((p) => p.whenProcessed(position, waitOptions)),
      ).then(() => undefined),
    whenCaughtUp,
    init: () => initConsumer(),
    reactor: withMessageProcessorFactory(
      register,
      options.reactorFactory,
      withProcessorDefaults,
    ),
    projector: withMessageProcessorFactory(
      register,
      options.projectorFactory,
      withProcessorDefaults,
    ),
    workflowProcessor: withMessageProcessorFactory(
      register,
      options.workflowProcessorFactory,
      withProcessorDefaults,
    ),
    start: () => lifecycle.start(),
    stop: () => lifecycle.stop(),
    close: () => lifecycle.close(),
  });
};

const consumerLifecycle = (options: {
  canStart: () => Error | undefined;
  start: (signal: AbortSignal) => Promise<ConsumerStartPositions | undefined>;
  run: (
    positions: ConsumerStartPositions,
    signal: AbortSignal,
  ) => Promise<void>;
  onRunning: () => () => void;
  stop: (failure?: unknown) => Promise<void>;
  onStopped: () => Promise<void>;
  close: () => Promise<void>;
  onAlreadyRunning: () => void;
  onCancelledBeforeStart: () => void;
}) => {
  let started = asyncAwaiter<void>();
  let running: Promise<void> | undefined;
  let activePositions: ConsumerStartPositions | undefined;
  let activeLoop: Promise<void> | undefined;
  let runFailure: unknown;
  let startAttempt = 0;
  let stopListeningForShutdown: (() => void) | undefined;

  const stop = (): Promise<void> => {
    running = undefined;
    return machine.send('stop');
  };

  const close = (): Promise<void> => {
    running = undefined;
    return machine.send('close');
  };

  const machine = stateMachine<ConsumerStatus, 'start' | 'stop' | 'close'>({
    initial: 'stopped',
    states: {
      stopped: {
        run: () => options.onStopped(),
        on: { start: 'starting', stop: 'stopped', close: 'closing' },
      },
      starting: {
        onEnter: () => {
          stopListeningForShutdown ??= onShutdown(close);
        },
        run: async (_payload, signal) => {
          startAttempt++;
          activePositions = undefined;
          runFailure = undefined;
          try {
            activePositions = await options.start(signal);
            return activePositions;
          } catch (error) {
            runFailure = error;
            throw error;
          }
        },
        then: 'running',
        catch: 'stopping',
        on: { stop: 'stopping', close: ['stopping', 'closing'] },
      },
      running: {
        onEnter: (signal) => {
          const cleanup = options.onRunning();
          started.resolve();
          activeLoop = options
            .run(activePositions!, signal)
            .catch((error: unknown) => {
              runFailure = error;
              throw error;
            });
          void activeLoop.catch(() => {});
          return cleanup;
        },
        on: {
          start: 'running',
          stop: 'stopping',
          close: ['stopping', 'closing'],
        },
      },
      stopping: {
        run: async () => {
          running = undefined;
          await activeLoop?.catch(() => {});
          await options.stop(runFailure);
        },
        then: 'stopped',
        catch: 'stopped',
      },
      closing: {
        onEnter: () => {
          stopListeningForShutdown?.();
          stopListeningForShutdown = undefined;
        },
        run: () => options.close(),
        then: 'closed',
        catch: 'closed',
      },
      closed: {
        on: { stop: 'closed', close: 'closed' },
      },
    },
  });

  const whenStopped = (): Promise<void> =>
    machine
      .when(
        (status) =>
          status === 'stopped' || status === 'closing' || status === 'closed',
      )
      .then(() => undefined);

  const finishLoop = (): Promise<void> =>
    runSteps(
      [
        () => activeLoop,
        () =>
          machine.status === 'running' ? machine.send('stop') : whenStopped(),
      ],
      'Consumer stopped with errors',
    );

  const start = (): Promise<void> => {
    if (running) {
      options.onAlreadyRunning();
      return running;
    }

    if (machine.status === 'closing' || machine.status === 'closed') {
      return machine.send('start');
    }

    const startError = options.canStart();
    if (startError) {
      started = asyncAwaiter<void>();
      started.reject(startError);
      return Promise.reject(startError);
    }

    const runStarted = asyncAwaiter<void>();
    started = runStarted;
    activeLoop = undefined;
    const attemptBeforeStart = startAttempt;

    const runPromise = machine
      .send<ConsumerStartPositions | undefined>('start')
      .then((positions) => {
        if (positions !== undefined) return finishLoop();

        const enteredStart = startAttempt !== attemptBeforeStart;
        if (!enteredStart) options.onCancelledBeforeStart();
        runStarted.reject(
          new EmmettError('Consumer was stopped before it started'),
        );
        return enteredStart ? whenStopped() : undefined;
      })
      .catch((error: unknown) => {
        runStarted.reject(error);
        throw error;
      })
      .finally(() => {
        if (running === runPromise) running = undefined;
      });

    running = runPromise;
    return runPromise;
  };

  return {
    get status(): ConsumerStatus {
      return machine.status;
    },
    get isRunning(): boolean {
      return (
        machine.status === 'starting' ||
        machine.status === 'running' ||
        machine.status === 'stopping'
      );
    },
    whenStarted: (): Promise<void> => started.wait,
    start,
    stop,
    close,
  };
};
