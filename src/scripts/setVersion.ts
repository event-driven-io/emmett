import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runSetVersion, type VersionConfig } from './versioning.ts';

const workspaceManifests = (rootDirectory: string) =>
  (
    JSON.parse(readFileSync(join(rootDirectory, 'package.json'), 'utf8')) as {
      workspaces: string[];
    }
  ).workspaces.map((workspace) => `${workspace}/package.json`);

export const versionConfig = (rootDirectory: string) =>
  ({
    lines: {
      emmett: {
        manifests: ['package.json', ...workspaceManifests(rootDirectory)],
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
  }) satisfies VersionConfig;

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  const rootDirectory = resolve(import.meta.dirname, '..');

  runSetVersion(
    rootDirectory,
    versionConfig(rootDirectory),
    process.argv.slice(2),
  );
}
