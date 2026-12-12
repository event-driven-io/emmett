import { errorType, type MetricAttributes } from '@event-driven-io/almanac';
import {
  ConcurrencyError,
  IllegalStateError,
  NotFoundError,
  ValidationError,
} from '../errors';

const isExpectedFailure = (error: unknown): boolean =>
  error instanceof ConcurrencyError ||
  error instanceof ValidationError ||
  error instanceof IllegalStateError ||
  error instanceof NotFoundError;

export const exceptionLogLevel = (error: unknown): 'debug' | 'error' =>
  isExpectedFailure(error) ? 'debug' : 'error';

const emptyAttributes: MetricAttributes = {};

export const failureAttributes = (
  failure: { error: unknown } | undefined,
): MetricAttributes =>
  failure ? { 'error.type': errorType(failure.error) } : emptyAttributes;

export const returnedFailure = (
  result: unknown,
): { error: unknown } | undefined =>
  typeof result === 'object' &&
  result !== null &&
  'error' in result &&
  result.error !== undefined
    ? { error: result.error }
    : undefined;
