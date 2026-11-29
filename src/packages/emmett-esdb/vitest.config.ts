import { defineConfig } from 'vitest/config';
import { openTelemetry } from '../../vitest.shared.ts';

export default defineConfig({
  test: {
    ...openTelemetry,
    projects: ['./vitest.unit.config.ts', './vitest.eventstoredb.config.ts'],
  },
});
