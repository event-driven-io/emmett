import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rootDirectory, versionConfig } from './setVersion.ts';
import { setVersions } from './versioning.ts';

const version = '9.9.9-test.1';
const copyRoot = mkdtempSync(join(tmpdir(), 'set-version-'));

type Manifest = Record<string, unknown> & { name: string };

const read = (root: string, file: string) =>
  readFileSync(join(root, file), 'utf8');
const readManifest = (root: string, file: string) =>
  JSON.parse(read(root, file)) as Manifest;

const workspaceManifests = (
  JSON.parse(read(rootDirectory, 'package.json')) as { workspaces: string[] }
).workspaces.map((workspace) => `${workspace}/package.json`);
const { pinnedIn } = versionConfig;
const { sources } = versionConfig.lines.emmett;
const files = [
  'package.json',
  'package-lock.json',
  ...workspaceManifests,
  ...pinnedIn,
  ...sources.map(({ file }) => file),
];
const localPackages = workspaceManifests.map(
  (file) => readManifest(rootDirectory, file).name,
);
const dependencyTypes = ['dependencies', 'devDependencies', 'peerDependencies'];

const dependencies = (manifest: Manifest, type: string) =>
  Object.entries((manifest[type] ?? {}) as Record<string, string>);

const withAllDependencyTypes = (manifest: Manifest) => ({
  ...manifest,
  ...Object.fromEntries(
    dependencyTypes.map((type) => [
      type,
      Object.fromEntries(dependencies(manifest, type)),
    ]),
  ),
});

const expectedManifest = (manifest: Manifest, ownVersion?: string) => ({
  ...manifest,
  ...(ownVersion && { version: ownVersion }),
  ...Object.fromEntries(
    dependencyTypes.map((type) => [
      type,
      Object.fromEntries(
        dependencies(manifest, type).map(([name, pin]) => [
          name,
          localPackages.includes(name) ? version : pin,
        ]),
      ),
    ]),
  ),
});

const originals = files.map((file) => [file, read(rootDirectory, file)]);

beforeAll(() => {
  for (const file of files)
    cpSync(join(rootDirectory, file), join(copyRoot, file), {
      recursive: true,
    });

  setVersions(copyRoot, versionConfig, { emmett: version });
}, 60_000);

afterAll(() => rmSync(copyRoot, { recursive: true, force: true }));

describe('setVersions on a copy of the repository', () => {
  it.each(['package.json', ...workspaceManifests])(
    'sets the version and the local pins in %s and keeps the rest',
    (file) => {
      expect(withAllDependencyTypes(readManifest(copyRoot, file))).toEqual(
        expectedManifest(readManifest(rootDirectory, file), version),
      );
    },
  );

  it.each(pinnedIn)('sets only the local pins in %s', (file) => {
    expect(withAllDependencyTypes(readManifest(copyRoot, file))).toEqual(
      expectedManifest(readManifest(rootDirectory, file)),
    );
  });

  it.each(sources)('sets the version in $file', ({ file, before, after }) => {
    const original = read(rootDirectory, file);
    const start = original.indexOf(before) + before.length;
    const end = original.indexOf(after, start);

    expect(read(copyRoot, file)).toBe(
      original.slice(0, start) + version + original.slice(end),
    );
  });

  it.each(originals)('leaves the real %s unchanged', (file, original) => {
    expect(read(rootDirectory, file)).toBe(original);
  });

  it('fails before changing anything when a file does not contain the version text', () => {
    const before = read(copyRoot, 'package.json');

    expect(() =>
      setVersions(
        copyRoot,
        {
          lines: {
            emmett: {
              sources: [
                { file: 'package.json', before: 'MISSING = ', after: ';' },
              ],
            },
          },
        },
        { emmett: '8.8.8-test.1' },
      ),
    ).toThrow('"MISSING = " not found in package.json');
    expect(read(copyRoot, 'package.json')).toBe(before);
  });
});
