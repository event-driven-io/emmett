import {
  LogEvent,
  startStopwatch,
  type ObservabilityScope,
  type ObservableGauge,
  type SpanLink,
  type TelemetryName,
} from '@event-driven-io/almanac';
import { v7 as uuid } from 'uuid';
import { EmmettError } from '../errors';
import { asyncRetry, type AsyncRetryOptions } from '../resiliency';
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
import {
  EmmettAttributes,
  EmmettSpans,
  mergeObservability,
} from '../observability';
import type { Clock } from '../utils/clock';
import { Scheduler, whileBusy } from '../utils/scheduler';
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
import { asyncAwaiter, asyncDisposable, type AsyncAwaiter } from '../utils';
import { onShutdown } from '../utils/lifecycle';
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
  isRunning: boolean;
  init: () => Promise<void>;
  /**
   * Starts consuming messages. Resolves when the consumer stops. With
   * `until` set to stop when no messages are left or when caught up, the
   * consumer stops on its own, and on `Scheduler.fixed` the wait moves the
   * scheduler's clock until it does.
   */
  start: () => Promise<void>;
  stop: () => Promise<void>;
  close: () => Promise<void>;
  /**
   * Resolves once the consumer started. On `Scheduler.fixed` the wait moves
   * the scheduler's clock until it does.
   */
  whenStarted: () => Promise<void>;
  /**
   * Resolves once every processor has processed up to the given position,
   * typically an append result's `lastEventGlobalPosition`. Resolves
   * immediately when that point was already processed, so a test can append
   * and then wait without racing the poller. Rejects on
   * {@link WaitOptions.timeout}. On `Scheduler.fixed` the wait moves the
   * scheduler's clock until it settles.
   */
  whenProcessed: (
    position: ProcessorCheckpoint,
    options?: WaitOptions,
  ) => Promise<void>;
  /**
   * Resolves once every processor has processed up to the store's last
   * committed checkpoint as of the call. The everyday test wait: start, append,
   * `whenCaughtUp`, assert. Rejects on {@link WaitOptions.timeout}. On
   * `Scheduler.fixed` the wait moves the scheduler's clock until it settles.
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
   * Called when the consumer closes, after it stops reading and closes its
   * source, and before it closes the pool or client it created.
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
  const scheduler = options.scheduler ?? Scheduler.system;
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

  let isRunning = false;
  let isInitialized = false;
  let abortController: AbortController | null = null;
  let start: Promise<void>;
  let closing: Promise<void> | undefined;
  let stopListeningForShutdown = () => {};

  const startedAwaiter: AsyncAwaiter<void> = asyncAwaiter<void>();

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

  // A processor that fails to initialise is closed there and then, so the
  // teardown that follows the failed start must not close it a second time and
  // run its onClose hook twice.
  const closedDuringInit = new Set<string>();

  const stopProcessors = (observabilityScope: ObservabilityScope) =>
    withObservabilityScope(observabilityScope)(async (context) => {
      const toClose = processors.filter((p) => !closedDuringInit.has(p.id));
      closedDuringInit.clear();

      await Promise.all(toClose.map((p) => p.close(context)));
    });

  let failedProcessorId: string | undefined;

  const init = (observabilityScope?: ObservabilityScope): Promise<void> =>
    (observabilityScope ? withObservabilityScope(observabilityScope) : scope)(
      async (context) => {
        if (isInitialized) return;

        if (hooks?.onInit) await hooks.onInit();

        for (const processor of processors) {
          try {
            await processor.init(context);
            closedDuringInit.delete(processor.id);
          } catch (error) {
            failedProcessorId = processor.id;
            closedDuringInit.add(processor.id);
            await processor.close(context).catch((closeError: unknown) => {
              context.observabilityScope?.log(
                LogEvent.warn(
                  `${EmmettSpans.processor.close.operation}.exception`,
                  {
                    body: 'Processor cleanup after failed init failed',
                    error: closeError,
                    attributes: {
                      [EmmettAttributes.processor.id]: processor.id,
                    },
                  },
                ),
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

  const retryLog = (
    event: TelemetryName,
    body: string,
    error: unknown,
    attempt: number,
  ) =>
    LogEvent.warn(event, {
      body,
      error,
      attributes: {
        [EmmettAttributes.consumer.id]: consumerId,
        [EmmettAttributes.consumer.retry.attempt]: attempt,
      },
    });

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

  const stop = async () => {
    if (!isRunning) return;
    isRunning = false;

    abortController?.abort();

    // a failed run was already logged as "Consumer stopped"
    await start.catch(() => {});

    abortController = null;
  };

  const close = (): Promise<void> => {
    stopListeningForShutdown();
    return (closing ??= collector.lifecycleScope(
      EmmettSpans.consumer.close,
      lifecycleContext(),
      async (closeScope) => {
        await stop();

        if (source.close) {
          await closeScope.scope(EmmettSpans.consumer.source.close, () =>
            Promise.resolve(source.close?.()),
          );
        }

        const onClose = hooks?.onClose;
        if (onClose) {
          await closeScope.scope(EmmettSpans.consumer.hooks.onClose, () =>
            Promise.resolve(onClose()),
          );
        }
      },
    ));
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
    get isRunning() {
      return isRunning;
    },
    processors,
    whenStarted: (): Promise<void> => scheduler.waitFor(startedAwaiter.wait),
    whenProcessed: (position, waitOptions): Promise<void> =>
      scheduler.waitFor(
        Promise.all(
          processors.map((p) => p.whenProcessed(position, waitOptions)),
        ).then(() => undefined),
      ),
    whenCaughtUp: (waitOptions): Promise<void> =>
      scheduler.waitFor(whenCaughtUp(waitOptions)),
    init: () => init(),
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
    start: () => {
      if (isRunning) {
        void collector.lifecycleScope(
          EmmettSpans.consumer.start,
          lifecycleContext(),
          (startScope) => {
            startScope.setAttributes(
              {
                [EmmettAttributes.consumer.id]: consumerId,
                [EmmettAttributes.consumer.start.result]: 'already_running',
              },
              { target: 'currentSpan' },
            );
            return Promise.resolve();
          },
        );
        return start;
      }

      startedAwaiter.reset();

      if (processors.length === 0) {
        const error = new EmmettError(
          'Cannot start consumer without at least a single processor',
        );
        startedAwaiter.reject(error);
        return Promise.reject(error);
      }

      stopListeningForShutdown();
      stopListeningForShutdown = onShutdown(close);

      isRunning = true;
      const controller = new AbortController();
      abortController = controller;

      failedProcessorId = undefined;

      start = (async () => {
        let lagGauges: ObservableGauge[] = [];
        let startLink: SpanLink | undefined;
        let failure: unknown;
        try {
          const startPositions = await collector.lifecycleScope(
            EmmettSpans.consumer.start,
            lifecycleContext(),
            async (startScope) => {
              startLink = {
                traceId: startScope.context.traceId,
                spanId: startScope.context.spanId,
              };

              const retryOptions =
                options.resilience?.retryOptions ??
                DefaultConsumerReadRetryOptions;

              const positions = await asyncRetry(
                async () => {
                  if (!isInitialized) await init(startScope);

                  return ConsumerStartPositions.resolve({
                    processors,
                    handlerContext: {},
                    scope: withObservabilityScope(startScope),
                    readLastMessageCheckpoint: () =>
                      source.readLastMessageCheckpoint(),
                  });
                },
                {
                  ...retryOptions,
                  onRetry: (error, attempt) => {
                    retryOptions.onRetry?.(error, attempt);
                    startScope.log(
                      retryLog(
                        `${EmmettSpans.consumer.start.operation}.retry`,
                        'Consumer retrying: start failed',
                        error,
                        attempt,
                      ),
                    );
                  },
                },
                {
                  signal: controller.signal,
                  clock: options.clock,
                  scheduler: options.scheduler,
                },
              );

              const consumerIds = {
                [EmmettAttributes.consumer.id]: consumerId,
              };
              startScope.setAttributes(
                {
                  ...consumerIds,
                  [EmmettAttributes.consumer.start.result]: 'started',
                },
                { target: 'currentSpan' },
              );
              startScope.log(
                LogEvent.info(
                  `${EmmettSpans.consumer.start.operation}.completed`,
                  { body: 'Consumer started', attributes: consumerIds },
                ),
              );
              return positions;
            },
          );

          const handleBatch = (
            messages: RecordedMessage<
              ConsumerMessageType,
              MessageMetadataType
            >[],
            waitInSeconds: number,
          ) =>
            scope(async (context) => {
              const active = processors.filter((p) => p.isActive);
              if (active.length === 0) return 'STOP' as const;

              const results = await Promise.allSettled(
                active.map((p) =>
                  collector.traceDelivery(
                    { processorId: p.id, waitInSeconds },
                    async () =>
                      p.handle(
                        startPositions.afterStartPosition(p.id, messages),
                        messageSource ? { ...context, messageSource } : context,
                      ),
                  ),
                ),
              );

              const failedIndex = results.findIndex(
                (r) => r.status === 'rejected',
              );
              const failure = results[failedIndex];

              if (failure?.status === 'rejected') {
                failedProcessorId = active[failedIndex]!.id;
                throw EmmettError.mapFrom(
                  failure.reason as Error | { message?: string },
                );
              }

              const allSucceeded = results.some(
                (r) => r.status === 'fulfilled' && r.value?.type !== 'STOP',
              );

              return allSucceeded ? 'CONTINUE' : 'STOP';
            });

          lagGauges = observeLag();
          startedAwaiter.resolve();

          let readTrace: ConsumerReadTrace | undefined;
          const batches = FusionStreams.from(
            readWithRetry(source, {
              from: startPositions.earliestPosition,
              batchSize,
              signal: controller.signal,
              retryOptions: options.resilience?.retryOptions,
              clock: options.clock,
              scheduler: options.scheduler,
              tracePoll: (fetch) =>
                collector.tracePoll(
                  {
                    consumerId,
                    messageSource,
                    processorCount: () =>
                      processors.filter((p) => p.isActive).length,
                  },
                  () => whileBusy(scheduler, fetch),
                ),
              onReadStarted: ({ from }) => {
                readTrace = collector.traceRead(lifecycleContext(), {
                  [EmmettAttributes.consumer.read.from]: positionOf(from),
                });
              },
              onReadEnded: ({ end, messages, error }) =>
                readTrace?.end({ end, messages, error }),
              onRetry: (error, attempt) =>
                void collector.lifecycleScope(
                  EmmettSpans.consumer.readRetry,
                  lifecycleContext(),
                  (retryScope) => {
                    retryScope.log(
                      retryLog(
                        `${EmmettSpans.consumer.read.operation}.retry`,
                        'Consumer retrying: read failed',
                        error,
                        attempt,
                      ),
                    );
                    return Promise.resolve();
                  },
                ),
            }),
            { signal: controller.signal },
          ).chunk({
            size: batchSize ?? DefaultConsumerBatchSize,
            deadlineInMs: batchDeadlineInMs ?? DefaultConsumerBatchDeadlineInMs,
            scheduler: options.scheduler,
          });

          let waitingForBatch = startStopwatch(options.clock);
          for await (const batch of batches) {
            const { messages, caughtUp } = splitControlMessages(batch);

            const result =
              messages.length > 0
                ? await handleBatch(messages, waitingForBatch.elapsedSeconds())
                : processors.some((p) => p.isActive)
                  ? 'CONTINUE'
                  : 'STOP';

            if (result === 'STOP') {
              controller.abort();
              break;
            }

            if (caughtUp && stopsOnItsOwn) {
              controller.abort();
              break;
            }

            waitingForBatch = startStopwatch(options.clock);
          }
        } catch (error) {
          failure = error;
          startedAwaiter.reject(error);
          throw error;
        } finally {
          isRunning = false;
          for (const gauge of lagGauges) gauge.remove();
          await collector.lifecycleScope(
            EmmettSpans.consumer.stop,
            lifecycleContext(),
            async (stopScope) => {
              await stopProcessors(stopScope);

              stopScope.log(
                LogEvent(
                  `${EmmettSpans.consumer.stop.operation}.completed`,
                  {
                    body: 'Consumer stopped',
                    ...(failure !== undefined ? { error: failure } : {}),
                    attributes: {
                      [EmmettAttributes.consumer.id]: consumerId,
                      ...(failure !== undefined &&
                      failedProcessorId !== undefined
                        ? { [EmmettAttributes.processor.id]: failedProcessorId }
                        : {}),
                    },
                  },
                  { level: failure !== undefined ? 'error' : 'info' },
                ),
              );
            },
            startLink ? { links: [startLink] } : undefined,
          );
        }
      })();

      return stopsOnItsOwn ? scheduler.waitFor(start) : start;
    },
    stop,
    close,
  });
};
