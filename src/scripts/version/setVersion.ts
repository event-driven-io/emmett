import { resolve } from 'node:path';
import { runSetVersion, type VersionConfig } from './versioning.ts';

export const rootDirectory = resolve(import.meta.dirname, '../..');

export const versionConfig = {
  lines: {
    emmett: {
      sources: [
        {
          file: 'packages/emmett/src/observability/otel/emmettInstrumentation.ts',
          before: "const EMMETT_INSTRUMENTATION_VERSION = '",
          after: "'",
        },
      ],
    },
  },
  pinnedIn: ['docs/snippets/quickStart/package.json'],
} satisfies VersionConfig;

if (import.meta.main)
  runSetVersion(rootDirectory, versionConfig, process.argv.slice(2));
