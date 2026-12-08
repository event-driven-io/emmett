import { scopeAttributes, type TelemetryAttributes } from '../attributes';

export const errorType = (error: unknown): string =>
  (error instanceof Error && error.constructor.name) || '_OTHER';

const errorCode = (error: unknown): string | undefined => {
  const code: unknown = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && code !== '' ? code : undefined;
};

export const errorAttributes = (
  error: unknown,
  attributePrefix?: string,
): TelemetryAttributes => {
  const code = errorCode(error);
  return {
    'error.type': errorType(error),
    ...(code !== undefined
      ? { [scopeAttributes(attributePrefix).error.code]: code }
      : {}),
  };
};
