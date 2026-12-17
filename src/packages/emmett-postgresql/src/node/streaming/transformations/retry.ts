import {
  type AsyncRetryOptions,
  asyncRetry,
  type Clock,
  type Scheduler,
} from '@event-driven-io/emmett';
import {
  type ReadableStream,
  type ReadableStreamReadResult,
  TransformStream,
  type TransformStreamDefaultController,
} from 'node:stream/web';

export const retryStream = <
  Source = unknown,
  Transformed = Source,
  StreamType = Source,
>(
  createSourceStream: () => ReadableStream<StreamType>,
  handleChunk: (
    readResult: ReadableStreamReadResult<StreamType>,
    controller: TransformStreamDefaultController<Transformed>,
  ) => Promise<void> | void,
  retryOptions: AsyncRetryOptions = { forever: true, minTimeout: 25 },
  options?: { clock?: Clock; scheduler?: Scheduler },
): TransformStream<Source, Transformed> =>
  new TransformStream<Source, Transformed>({
    start(controller) {
      asyncRetry(
        () => onRestream(createSourceStream, handleChunk, controller),
        retryOptions,
        { clock: options?.clock, scheduler: options?.scheduler },
      ).catch((error) => {
        controller.error(error);
      });
    },
  });

const onRestream = async <StreamType, Source, Transformed = Source>(
  createSourceStream: () => ReadableStream<StreamType>,
  handleChunk: (
    readResult: ReadableStreamReadResult<StreamType>,
    controller: TransformStreamDefaultController<Transformed>,
  ) => Promise<void> | void,
  controller: TransformStreamDefaultController<Transformed>,
): Promise<void> => {
  const sourceStream = createSourceStream();
  const reader = sourceStream.getReader();

  try {
    let done: boolean;

    do {
      const result = await reader.read();
      done = result.done;

      await handleChunk(result, controller);

      if (done) {
        controller.terminate();
      }
    } while (!done);
  } finally {
    reader.releaseLock();
  }
};
