import { noopLogger, type Logger } from '../loggers/logger';
import { systemClock, type Clock } from '../meters/clock';
import { noopSpan, type ActiveSpan, type StartSpanOptions } from './span';

export type TracePropagation = 'links' | 'propagate';

export type Tracer = Clock & {
  log: Logger;
  startSpan<T>(
    name: string,
    fn: (span: ActiveSpan) => Promise<T>,
    options?: StartSpanOptions,
  ): Promise<T>;
};

const noTracing: Tracer = {
  now: () => systemClock.now(),
  log: noopLogger,
  startSpan: async (_name, fn, _options?) => fn(noopSpan),
};

export const noopTracer = (): Tracer => noTracing;
