import type { SpanContext } from '@event-driven-io/almanac';

export const traceContextOf = (message: {
  metadata?: unknown;
}): SpanContext | undefined => {
  const meta = message.metadata as Record<string, unknown> | undefined;
  return meta?.traceId && meta?.spanId
    ? { traceId: meta.traceId as string, spanId: meta.spanId as string }
    : undefined;
};
