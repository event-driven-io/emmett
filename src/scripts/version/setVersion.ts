import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runSetVersion, type VersionLines } from './versioning.ts';

export const rootDirectory = resolve(import.meta.dirname, '../..');

const { workspaces } = JSON.parse(
  readFileSync(resolve(rootDirectory, 'package.json'), 'utf8'),
) as { workspaces: string[] };

export const versionLines = {
  emmett: {
    manifests: [
      'package.json',
      ...workspaces.map((workspace) => `${workspace}/package.json`),
    ],
    pinnedIn: ['docs/snippets/quickStart/package.json'],
    sources: [
      {
        file: 'packages/emmett/src/observability/otel/emmettInstrumentation.ts',
        before: "const EMMETT_INSTRUMENTATION_VERSION = '",
        after: "'",
      },
    ],
  },
} satisfies VersionLines;

if (import.meta.main)
  runSetVersion(rootDirectory, versionLines, process.argv.slice(2));
