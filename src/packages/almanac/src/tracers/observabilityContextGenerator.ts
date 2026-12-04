export type TraceContext = {
  traceId?: string;
  spanId?: string;
};

export type MessageIdGenerationContext = {
  streamName: string;
  message: {
    type: string;
    data: unknown;
    metadata?: Record<string, unknown>;
    kind?: string;
    schemaVersion?: number;
  };
};

export type ObservabilityContextGenerator = {
  generateTraceId(): string;
  generateSpanId(): string;
  generateMessageId(context?: MessageIdGenerationContext): string;
  generateCorrelationId(): string;
  generateCausationId(): string;
};

const randomHex = (bytes: number): string => {
  const arr = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
};

export const defaultObservabilityContextGenerator: ObservabilityContextGenerator =
  {
    // OTel-compatible IDs: 128-bit trace (32 hex), 64-bit span (16 hex)
    generateTraceId: () => randomHex(16),
    generateSpanId: () => randomHex(8),
    generateMessageId: () => randomHex(16),
    generateCorrelationId: () => randomHex(16),
    generateCausationId: () => randomHex(16),
  };
