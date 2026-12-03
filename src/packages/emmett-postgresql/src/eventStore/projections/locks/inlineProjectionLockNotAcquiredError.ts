import { EmmettError } from '@event-driven-io/emmett';

export type InlineProjectionLockNotAcquiredDetails = {
  projectionName: string;
  version: number;
  partition: string;
  reason: 'lock_not_acquired' | 'projection_inactive';
};

export type InlineProjectionLockNotAcquiredError = EmmettError & {
  details: InlineProjectionLockNotAcquiredDetails;
};

const code = 'EMT_ERR_INLINE_PROJECTION_LOCK_NOT_ACQUIRED';

export const InlineProjectionLockNotAcquiredError = (
  details: InlineProjectionLockNotAcquiredDetails,
): InlineProjectionLockNotAcquiredError =>
  Object.assign(
    new EmmettError({
      status: EmmettError.Codes.ServiceUnavailable,
      code,
      message:
        details.reason === 'projection_inactive'
          ? `Inline projection '${details.projectionName}' is not active`
          : `Could not acquire lock for inline projection '${details.projectionName}'`,
      details,
    }),
    { name: 'InlineProjectionLockNotAcquiredError', details },
  );

export const isInlineProjectionLockNotAcquiredError = (
  error: unknown,
): error is InlineProjectionLockNotAcquiredError =>
  EmmettError.isInstanceOf<InlineProjectionLockNotAcquiredError>(error) &&
  error.code === code;
