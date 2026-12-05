import { EmmettError, emmettTypeId, hasTypeId } from '@event-driven-io/emmett';

export type InlineProjectionLockNotAcquiredDetails = {
  projectionName: string;
  version: number;
  partition: string;
};

export type InlineProjectionLockNotAcquiredError = EmmettError & {
  details: InlineProjectionLockNotAcquiredDetails;
};

const typeId = emmettTypeId('InlineProjectionLockNotAcquiredError');

export const InlineProjectionLockNotAcquiredError = (
  details: InlineProjectionLockNotAcquiredDetails,
): InlineProjectionLockNotAcquiredError => {
  const error = Object.assign(
    new EmmettError({
      status: EmmettError.Codes.ServiceUnavailable,
      code: 'EMT_ERR_INLINE_PROJECTION_LOCK_NOT_ACQUIRED',
      message: `Could not acquire lock for inline projection '${details.projectionName}'`,
      details,
    }),
    { name: 'InlineProjectionLockNotAcquiredError', details },
  );
  Object.defineProperty(error, typeId, { value: true });
  return error;
};

export const isInlineProjectionLockNotAcquiredError = (
  error: unknown,
): error is InlineProjectionLockNotAcquiredError => hasTypeId(error, typeId);
