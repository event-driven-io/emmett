import { defineConfig } from 'vitest/config';

export const localMaxWorkers = process.env.CI ? {} : { maxWorkers: '50%' };

const sourceResolve = {
  resolve: {
    tsconfigPaths: true,
  },
};

export const openTelemetry = {
  experimental: {
    openTelemetry: {
      enabled: process.env.OTEL_EXPORTER_OTLP_ENDPOINT !== undefined,
      sdkPath: new URL('./vitest.otel.ts', import.meta.url).pathname,
    },
  },
};

export default defineConfig({
  ...sourceResolve,
  test: {
    environment: 'node',
    include: ['**/*.spec.ts'],
    exclude: [
      '**/*.browser.spec.ts',
      '**/src/storage/durableObject/**/*.int.spec.ts',
      '**/src/storage/durableObject/**/*.e2e.spec.ts',
      '**/node_modules/**',
      '**/dist/**',
      '**/lib/**',
    ],
    ...openTelemetry,
    hookTimeout: 30_000,
    testTimeout: 30_000,
    ...localMaxWorkers,
  },
});

/** Shared limits for projects whose hooks start Testcontainers. */
export const containersShared = defineConfig({
  ...sourceResolve,
  test: {
    environment: 'node',
    include: ['**/*.spec.ts'],
    exclude: [
      '**/*.browser.spec.ts',
      '**/src/storage/durableObject/**/*.int.spec.ts',
      '**/src/storage/durableObject/**/*.e2e.spec.ts',
      '**/node_modules/**',
      '**/dist/**',
      '**/lib/**',
    ],
    ...openTelemetry,
    hookTimeout: 300_000,
    testTimeout: 30_000,
    ...localMaxWorkers,
  },
});
