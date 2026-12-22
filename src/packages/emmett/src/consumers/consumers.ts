import {
  startStopwatch,
  type ObservabilityScope,
  type ObservableGauge,
  type SpanLink,
} from '@event-driven-io/almanac';
import { v7 as uuid } from 'uuid';
import { EmmettError } from '../errors';
import { asyncRetryResult, type AsyncRetryOptions } from '../resiliency';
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
import { Abort } from '../taskProcessing/abort';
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
  DefaultConsumerReadRetryOptions,
  readWithRetry,
  type MessageConsumerResilienceOptions,
} from './consumerReadRetry';
import {
  consumerCollector,
  consumerObservability,
  type ConsumerObservabilityConfig,
  type ConsumerReadTrace,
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
   * or `start()` of the same consumer inside this hook. To retry a failed
   * start with back-off, configure `resilience` instead of restarting here.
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
  let stopListeningForShutdown = () => {};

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

  const stoppedDuringInit = new Set<string>();

  const stopProcessors = async (
    observabilityScope: ObservabilityScope,
    toStop: typeof processors = processors.filter(
      (p) => !stoppedDuringInit.has(p.id),
    ),
  ): Promise<void> => {
    stoppedDuringInit.clear();
    if (toStop.length === 0) return;

    const results = await withObservabilityScope(observabilityScope)(
      (context) => Promise.allSettled(toStop.map((p) => p.stop(context))),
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

  const run = {
    startPositions: undefined as ConsumerStartPositions | undefined,
    startLink: undefined as SpanLink | undefined,
    failure: undefined as unknown,
    failedProcessorId: undefined as string | undefined,
    reset() {
      this.startPositions = undefined;
      this.startLink = undefined;
      this.failure = undefined;
      this.failedProcessorId = undefined;
    },
  };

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
            stoppedDuringInit.delete(processor.id);
          } catch (error) {
            run.failedProcessorId = processor.id;
            stoppedDuringInit.add(processor.id);
            await processor.stop(context).catch((stopError: unknown) => {
              collector.logInitStopFailure(
                context.observabilityScope,
                processor.id,
                stopError,
              );
            });
            throw error;
          }
        }

        isInitialized = true;
      },
    );

  const positionOf = (from: CurrentMessageProcessorPosition): string =>
    typeof from === 'string' ? from : from.lastCheckpoint;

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
    run.reset();
    stopListeningForShutdown();
    stopListeningForShutdown = onShutdown(close);

    return collector.lifecycle.start(
      lifecycleContext(),
      async ({ scope: startScope, link, logRetry }) => {
        run.startLink = link;

        const retryOptions =
          options.resilience?.retryOptions ?? DefaultConsumerReadRetryOptions;

        const outcome = await asyncRetryResult(
          async (attempt) => {
            if (attempt > 1 && isInitialized) {
              await stopProcessors(startScope, processors).catch(() => {});
            }

            if (!isInitialized) await initConsumer(startScope);

            const attemptAbort = Abort.scope({ signal });
            try {
              return await ConsumerStartPositions.resolve({
                processors,
                handlerContext: {},
                scope: (handler) =>
                  withObservabilityScope(startScope)((context) =>
                    handler({ ...context, signal: attemptAbort.signal }),
                  ),
                readLastMessageCheckpoint: () =>
                  source.readLastMessageCheckpoint(),
              });
            } catch (error) {
              attemptAbort.abort(error);
              throw error;
            } finally {
              attemptAbort.dispose();
            }
          },
          {
            ...retryOptions,
            onRetry: (error, attempt) => {
              retryOptions.onRetry?.(error, attempt);
              logRetry(error, attempt);
            },
          },
          {
            signal,
            clock: options.clock,
            scheduler: options.scheduler,
          },
        );

        if (outcome.stopReason === 'aborted' || signal.aborted) {
          return undefined;
        }

        if (!outcome.ok) {
          run.failure = outcome.error;
          throw outcome.error as Error;
        }

        run.startPositions = outcome.result;
        return outcome.result;
      },
    );
  };

  const handleBatch = (
    startPositions: ConsumerStartPositions,
    messages: RecordedMessage<ConsumerMessageType, MessageMetadataType>[],
    waitInSeconds: number,
    signal: AbortSignal,
  ) =>
    scope(async (context) => {
      const active = processors.filter((p) => p.isActive);
      if (active.length === 0) return 'STOP' as const;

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

      const failedIndex = results.findIndex((r) => r.status === 'rejected');
      const failure = results[failedIndex];

      if (failure?.status === 'rejected') {
        run.failedProcessorId = active[failedIndex]!.id;
        throw EmmettError.mapFrom(
          failure.reason as Error | { message?: string },
        );
      }

      const allSucceeded = results.some(
        (r) => r.status === 'fulfilled' && r.value?.type !== 'STOP',
      );

      return allSucceeded ? 'CONTINUE' : 'STOP';
    });

  const readBatches = (
    from: CurrentMessageProcessorPosition,
    signal: AbortSignal,
  ) => {
    let readTrace: ConsumerReadTrace | undefined;

    return FusionStreams.from(
      readWithRetry(source, {
        from,
        batchSize,
        signal,
        retryOptions: options.resilience?.retryOptions,
        clock: options.clock,
        scheduler: options.scheduler,
        tracePoll: (fetch) =>
          collector.tracePoll(
            {
              consumerId,
              messageSource,
              processorCount: () => processors.filter((p) => p.isActive).length,
            },
            fetch,
          ),
        onReadStarted: ({ from: readFrom }) => {
          readTrace = collector.traceRead(
            lifecycleContext(),
            positionOf(readFrom),
          );
        },
        onReadEnded: ({ end, messages, error }) =>
          readTrace?.end({ end, messages, error }),
        onRetry: (error, attempt) =>
          collector.logReadRetry(lifecycleContext(), error, attempt),
      }),
      { signal },
    ).chunk({
      size: batchSize ?? DefaultConsumerBatchSize,
      deadlineInMs: batchDeadlineInMs ?? DefaultConsumerBatchDeadlineInMs,
      scheduler: options.scheduler,
    });
  };

  const consumeBatches = async (runningSignal: AbortSignal): Promise<void> => {
    const positions = run.startPositions!;
    const loopAbort = Abort.scope({ signal: runningSignal });

    try {
      let waitingForBatch = startStopwatch(options.clock);

      for await (const batch of readBatches(
        positions.earliestPosition,
        loopAbort.signal,
      )) {
        const { messages, caughtUp } = splitControlMessages(batch);

        const result =
          messages.length > 0
            ? await handleBatch(
                positions,
                messages,
                waitingForBatch.elapsedSeconds(),
                loopAbort.signal,
              )
            : processors.some((p) => p.isActive)
              ? 'CONTINUE'
              : 'STOP';

        if (result === 'STOP' || (caughtUp && stopsOnItsOwn)) {
          loopAbort.abort();
          break;
        }

        waitingForBatch = startStopwatch(options.clock);
      }
    } catch (error) {
      run.failure = error;
      throw error;
    } finally {
      loopAbort.dispose();
    }
  };

  const stopConsumer = (): Promise<void> =>
    collector.lifecycle.stop(
      lifecycleContext(),
      (stopScope) => stopProcessors(stopScope),
      {
        startLink: run.startLink,
        failure: run.failure,
        failedProcessorId: run.failedProcessorId,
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

  const close = (): Promise<void> => {
    stopListeningForShutdown();
    return lifecycle.close();
  };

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
    close,
  });
};

const consumerLifecycle = (options: {
  canStart: () => Error | undefined;
  start: (signal: AbortSignal) => Promise<ConsumerStartPositions | undefined>;
  run: (signal: AbortSignal) => Promise<void>;
  onRunning: () => () => void;
  stop: () => Promise<void>;
  onStopped: () => Promise<void>;
  close: () => Promise<void>;
  onAlreadyRunning: () => void;
  onCancelledBeforeStart: () => void;
}) => {
  let started = asyncAwaiter<void>();
  let running: Promise<void> | undefined;
  let activeLoop: Promise<void> | undefined;
  let startAttempt = 0;

  const machine = stateMachine<ConsumerStatus, 'start' | 'stop' | 'close'>({
    initial: 'stopped',
    states: {
      stopped: {
        run: () => options.onStopped(),
        on: { start: 'starting', stop: 'stopped', close: 'closing' },
      },
      starting: {
        run: (_payload, signal) => {
          startAttempt++;
          return options.start(signal);
        },
        then: 'running',
        catch: 'stopping',
        on: { stop: 'stopping', close: ['stopping', 'closing'] },
      },
      running: {
        onEnter: (signal) => {
          const cleanup = options.onRunning();
          started.resolve();
          activeLoop = options.run(signal);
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
          await options.stop();
        },
        then: 'stopped',
        catch: 'stopped',
      },
      closing: {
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

  const finishLoop = async (): Promise<void> => {
    try {
      await activeLoop;
    } catch (loopError) {
      if (machine.status !== 'running') {
        await whenStopped();
        throw loopError;
      }
      const stopError = await machine.send('stop').then(
        () => undefined,
        (error: unknown) => error,
      );
      throw combineErrors(
        stopError !== undefined ? [loopError, stopError] : [loopError],
        'Consumer stopped with errors',
      ) as Error;
    }

    await (machine.status === 'running' ? machine.send('stop') : whenStopped());
  };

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
    stop: (): Promise<void> => {
      running = undefined;
      return machine.send('stop');
    },
    close: (): Promise<void> => {
      running = undefined;
      return machine.send('close');
    },
  };
};
