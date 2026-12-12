import { describe, expect, it } from 'vitest';
import {
  isVersion,
  withInstrumentationVersion,
  withPackageVersion,
  withPinnedVersions,
} from './setVersion.ts';

const manifest = `{
  "name": "@event-driven-io/emmett-postgresql",
  "version": "0.43.0-rc.3",
  "devDependencies": {
    "@event-driven-io/emmett-testcontainers": "0.43.0-rc.3"
  },
  "peerDependencies": {
    "@event-driven-io/dumbo": "0.13.0-rc.3",
    "@event-driven-io/emmett": "0.43.0-rc.3",
    "@event-driven-io/pongo": "0.17.0-rc.3"
  }
}
`;

describe('set version', () => {
  it.each(['1.0.0', '1.0.0-rc.1', '0.43.0-beta.54', '10.20.30'])(
    'accepts %j as a version',
    (version) => {
      expect(isVersion(version)).toBe(true);
    },
  );

  it.each(['', '1.0', 'v1.0.0', '1.0.0-', 'rc', '1.0.0 '])(
    'does not accept %j as a version',
    (version) => {
      expect(isVersion(version)).toBe(false);
    },
  );

  it('changes the package version and keeps the rest of the manifest', () => {
    expect(withPackageVersion(manifest, '1.0.0-rc.1')).toBe(
      manifest.replace('"version": "0.43.0-rc.3"', '"version": "1.0.0-rc.1"'),
    );
  });

  it('fails when the manifest has no package version', () => {
    expect(() =>
      withPackageVersion('{ "name": "no-version" }', '1.0.0-rc.1'),
    ).toThrow('No "version" field found');
  });

  it('pins the given packages to the version in every dependency list and leaves other pins unchanged', () => {
    expect(
      withPinnedVersions(
        manifest,
        [
          '@event-driven-io/emmett',
          '@event-driven-io/emmett-postgresql',
          '@event-driven-io/emmett-testcontainers',
        ],
        '1.0.0-rc.1',
      ),
    ).toBe(`{
  "name": "@event-driven-io/emmett-postgresql",
  "version": "0.43.0-rc.3",
  "devDependencies": {
    "@event-driven-io/emmett-testcontainers": "1.0.0-rc.1"
  },
  "peerDependencies": {
    "@event-driven-io/dumbo": "0.13.0-rc.3",
    "@event-driven-io/emmett": "1.0.0-rc.1",
    "@event-driven-io/pongo": "0.17.0-rc.3"
  }
}
`);
  });

  it('changes the instrumentation version', () => {
    expect(
      withInstrumentationVersion(
        `const EMMETT_INSTRUMENTATION_VERSION = '0.43.0-rc.3';\n`,
        '1.0.0-rc.1',
      ),
    ).toBe(`const EMMETT_INSTRUMENTATION_VERSION = '1.0.0-rc.1';\n`);
  });

  it('fails when the instrumentation version constant is missing', () => {
    expect(() =>
      withInstrumentationVersion(`const OTHER = '0.43.0';\n`, '1.0.0-rc.1'),
    ).toThrow('EMMETT_INSTRUMENTATION_VERSION');
  });
});
