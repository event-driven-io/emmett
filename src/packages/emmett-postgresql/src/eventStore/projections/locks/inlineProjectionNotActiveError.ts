import { EmmettError, emmettTypeId, hasTypeId } from '@event-driven-io/emmett';

export type InlineProjectionNotActiveDetails = {
  projectionName: string;
  version: number;
  partition: string;
};

export type InlineProjectionNotActiveError = EmmettError & {
  details: InlineProjectionNotActiveDetails;
};

const typeId = emmettTypeId('InlineProjectionNotActiveError');

export const InlineProjectionNotActiveError = (
  details: InlineProjectionNotActiveDetails,
): InlineProjectionNotActiveError => {
  const error = Object.assign(
    new EmmettError({
      status: EmmettError.Codes.InternalServerError,
      code: 'EMT_ERR_INLINE_PROJECTION_NOT_ACTIVE',
      message: `Inline projection '${details.projectionName}' is not active`,
      details,
    }),
    { name: 'InlineProjectionNotActiveError', details },
  );
  Object.defineProperty(error, typeId, { value: true });
  return error;
};

export const isInlineProjectionNotActiveError = (
  error: unknown,
): error is InlineProjectionNotActiveError => hasTypeId(error, typeId);
