import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setVersion, versionedFiles } from './setVersion.ts';

const repositoryRoot = resolve(import.meta.dirname, '..');
const copyRoot = mkdtempSync(join(tmpdir(), 'set-version-int-'));
const version = '9.9.9-test.1';

type Manifest = {
  version: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

const read = (root: string, file: string) =>
  readFileSync(join(root, file), 'utf8');

const readManifest = (root: string, file: string) =>
  JSON.parse(read(root, file)) as Manifest;

const pins = (manifest: Manifest) => ({
  ...manifest.dependencies,
  ...manifest.devDependencies,
  ...manifest.peerDependencies,
});

const files = versionedFiles(repositoryRoot);
const localPackageNames = files.workspaces.map(
  (file) => (JSON.parse(read(repositoryRoot, file)) as { name: string }).name,
);

beforeAll(() => {
  for (const file of [
    ...files.workspaces,
    files.root,
    files.docsSnippet,
    files.instrumentation,
  ]) {
    mkdirSync(dirname(join(copyRoot, file)), { recursive: true });
    cpSync(join(repositoryRoot, file), join(copyRoot, file));
  }

  setVersion(copyRoot, version);
});

afterAll(() => rmSync(copyRoot, { recursive: true, force: true }));

describe('set version on a copy of the repository', () => {
  it.each([files.root, ...files.workspaces])(
    'sets the version of %s',
    (file) => {
      expect(readManifest(copyRoot, file).version).toBe(version);
    },
  );

  it.each([...files.workspaces, files.docsSnippet])(
    'pins local packages to the version in %s and keeps other pins',
    (file) => {
      const before = pins(readManifest(repositoryRoot, file));
      const expected = Object.fromEntries(
        Object.entries(before).map(([name, pinned]) => [
          name,
          localPackageNames.includes(name) ? version : pinned,
        ]),
      );

      expect(pins(readManifest(copyRoot, file))).toEqual(expected);
    },
  );

  it('sets the instrumentation version', () => {
    expect(read(copyRoot, files.instrumentation)).toContain(
      `const EMMETT_INSTRUMENTATION_VERSION = '${version}';`,
    );
  });

  it.each([
    files.root,
    ...files.workspaces,
    files.docsSnippet,
    files.instrumentation,
  ])('changes only version strings in %s', (file) => {
    const linesBefore = read(repositoryRoot, file).split('\n');
    const linesAfter = read(copyRoot, file).split('\n');

    expect(linesAfter).toHaveLength(linesBefore.length);
    linesAfter.forEach((line, index) => {
      const lineBefore = linesBefore[index]!;
      const versionBefore = /\d+\.\d+\.\d+[^"']*/.exec(lineBefore)?.[0];

      expect(versionBefore ? line.replace(version, versionBefore) : line).toBe(
        lineBefore,
      );
    });
  });
});
