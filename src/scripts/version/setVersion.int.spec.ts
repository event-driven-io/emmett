import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rootDirectory, versionLines } from './setVersion.ts';
import { setVersions } from './versioning.ts';

const copyRoot = mkdtempSync(join(tmpdir(), 'set-version-'));
const version = '9.9.9-test.1';
const { manifests, pinnedIn, sources } = versionLines.emmett;

type Manifest = Record<string, unknown> & { name: string; version: string };

const read = (root: string, file: string) =>
  readFileSync(join(root, file), 'utf8');
const readManifest = (root: string, file: string) =>
  JSON.parse(read(root, file)) as Manifest;

const localPackages = manifests.map(
  (file) => readManifest(rootDirectory, file).name,
);

const withLocalPins = (manifest: Manifest) =>
  Object.fromEntries(
    Object.entries(manifest).map(([field, value]) => [
      field,
      ['dependencies', 'devDependencies', 'peerDependencies'].includes(field)
        ? Object.fromEntries(
            Object.entries(value as Record<string, string>).map(
              ([name, pin]) => [
                name,
                localPackages.includes(name) ? version : pin,
              ],
            ),
          )
        : value,
    ]),
  );

beforeAll(() => {
  for (const file of [...manifests, ...pinnedIn, ...sources.map((s) => s.file)])
    cpSync(join(rootDirectory, file), join(copyRoot, file), {
      recursive: true,
    });

  setVersions(copyRoot, versionLines, { emmett: version });
});

afterAll(() => rmSync(copyRoot, { recursive: true, force: true }));

describe('setVersions on a copy of the repository', () => {
  it.each(manifests)(
    'sets the version and the local pins in %s and keeps the rest',
    (file) => {
      expect(readManifest(copyRoot, file)).toEqual({
        ...withLocalPins(readManifest(rootDirectory, file)),
        version,
      });
    },
  );

  it.each(pinnedIn)('sets only the local pins in %s', (file) => {
    expect(readManifest(copyRoot, file)).toEqual(
      withLocalPins(readManifest(rootDirectory, file)),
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

  it('fails when a file does not contain the version text', () => {
    expect(() =>
      setVersions(
        copyRoot,
        {
          emmett: {
            manifests: [],
            sources: [
              { file: 'package.json', before: 'MISSING = ', after: ';' },
            ],
          },
        },
        { emmett: version },
      ),
    ).toThrow('"MISSING = " not found in package.json');
  });
});
