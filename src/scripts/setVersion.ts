import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const isVersion = (text: string) =>
  /^\d+\.\d+\.\d+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$/.test(text);

const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const withPackageVersion = (manifest: string, version: string) => {
  const versionField = /("version":\s*")[^"]*(")/;

  if (!versionField.test(manifest))
    throw new Error('No "version" field found in the manifest');

  return manifest.replace(versionField, `$1${version}$2`);
};

export const withPinnedVersions = (
  manifest: string,
  packageNames: string[],
  version: string,
) =>
  packageNames.reduce(
    (content, name) =>
      content.replace(
        new RegExp(`("${escapeRegExp(name)}":\\s*")[^"]*(")`, 'g'),
        `$1${version}$2`,
      ),
    manifest,
  );

export const withInstrumentationVersion = (source: string, version: string) => {
  const constant = /(const EMMETT_INSTRUMENTATION_VERSION = ')[^']*(')/;

  if (!constant.test(source))
    throw new Error('No EMMETT_INSTRUMENTATION_VERSION constant found');

  return source.replace(constant, `$1${version}$2`);
};

export const versionedFiles = (rootDirectory: string) => {
  const { workspaces } = JSON.parse(
    readFileSync(join(rootDirectory, 'package.json'), 'utf8'),
  ) as { workspaces: string[] };

  return {
    root: 'package.json',
    workspaces: workspaces.map((workspace) => `${workspace}/package.json`),
    docsSnippet: 'docs/snippets/quickStart/package.json',
    instrumentation:
      'packages/emmett/src/observability/otel/emmettInstrumentation.ts',
  };
};

export const setVersion = (rootDirectory: string, version: string) => {
  if (!isVersion(version)) throw new Error(`"${version}" is not a version`);

  const files = versionedFiles(rootDirectory);
  const read = (file: string) =>
    readFileSync(join(rootDirectory, file), 'utf8');
  const write = (file: string, content: string) =>
    writeFileSync(join(rootDirectory, file), content);

  const localPackageNames = files.workspaces.map(
    (file) => (JSON.parse(read(file)) as { name: string }).name,
  );

  for (const file of [files.root, ...files.workspaces]) {
    write(
      file,
      withPinnedVersions(
        withPackageVersion(read(file), version),
        localPackageNames,
        version,
      ),
    );
  }

  write(
    files.docsSnippet,
    withPinnedVersions(read(files.docsSnippet), localPackageNames, version),
  );

  write(
    files.instrumentation,
    withInstrumentationVersion(read(files.instrumentation), version),
  );
};

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  const rootDirectory = resolve(import.meta.dirname, '..');
  const version = process.argv[2] ?? '';

  setVersion(rootDirectory, version);

  const install = spawnSync(
    'npm',
    ['install', '--package-lock-only', '--ignore-scripts'],
    { cwd: rootDirectory, stdio: 'inherit' },
  );
  process.exitCode = install.status ?? 1;
}
