/* global describe, expect, it */

const { parseOtaPlatform, getOtaPlatformConfig } = require('../src/lib/ota/config');
const { compareSemver, isNewerVersion, parseSemver } = require('../src/lib/ota/semver');
const { isSafeAssetName, pickLatestRelease } = require('../src/lib/ota/github');

describe('ota semver', () => {
  it('compares numeric segments', () => {
    expect(compareSemver('1.2.3', '1.2.2')).toBeGreaterThan(0);
    expect(compareSemver('v1.2.3', '1.2.10')).toBeLessThan(0);
    expect(compareSemver('2.0.0', '2.0.0')).toBe(0);
  });

  it('treats prerelease as older than stable release', () => {
    expect(compareSemver('1.0.0', '1.0.0-beta.1')).toBeGreaterThan(0);
    expect(compareSemver('1.0.0-beta.2', '1.0.0-beta.10')).toBeLessThan(0);
  });

  it('flags updates only when latest is newer than current', () => {
    expect(isNewerVersion('1.1.0', '1.0.0')).toBe(true);
    expect(isNewerVersion('1.0.0', '1.0.0')).toBe(false);
    expect(isNewerVersion('1.0.0', '1.1.0')).toBe(false);
    expect(isNewerVersion('1.1.0', '')).toBe(false);
  });

  it('rejects malformed versions', () => {
    expect(parseSemver('not-a-version')).toBeNull();
  });

  it('supports V/T platform prefixes and legacy v prefix', () => {
    expect(parseSemver('V1.3.2')).toMatchObject({ major: 1, minor: 3, patch: 2 });
    expect(parseSemver('T1.3.1')).toMatchObject({ major: 1, minor: 3, patch: 1 });
    expect(compareSemver('V1.3.2', 'V1.3.1')).toBeGreaterThan(0);
    expect(compareSemver('T1.4.0', 'T1.3.9')).toBeGreaterThan(0);
    expect(compareSemver('T1.3.1', 'v1.3.0')).toBeGreaterThan(0);
    expect(compareSemver('V1.3.2', 't1.3.2')).toBe(0);
    expect(isNewerVersion('V1.3.2', 'V1.3.1')).toBe(true);
    expect(isNewerVersion('T1.3.1', 'T1.3.0')).toBe(true);
    expect(isNewerVersion('V1.3.2', 'V1.3.2')).toBe(false);
  });
});

describe('ota platform config', () => {
  it('normalizes platform aliases', () => {
    expect(parseOtaPlatform('mobile')).toBe('mobile');
    expect(parseOtaPlatform('Phone')).toBe('mobile');
    expect(parseOtaPlatform('android-tv')).toBe('tv');
    expect(parseOtaPlatform('tv')).toBe('tv');
    expect(parseOtaPlatform('watch')).toBeNull();
  });

  it('defaults to the GYTV repositories', () => {
    const mobile = getOtaPlatformConfig('mobile');
    const tv = getOtaPlatformConfig('tv');
    expect(mobile.repo).toBe('GYTV-Mobile');
    expect(tv.repo).toBe('GYTV-TV');
    expect(mobile.owner).toBe('1240882294');
  });
});

describe('ota release selection', () => {
  const release = (tag, extra = {}) => ({
    tag,
    version: tag.replace(/^v/, ''),
    name: tag,
    notes: '',
    publishedAt: '2026-01-01T00:00:00Z',
    prerelease: false,
    draft: false,
    htmlUrl: '',
    assets: [],
    ...extra,
  });

  it('picks the highest non-prerelease version by default', () => {
    const picked = pickLatestRelease(
      [release('v1.0.0'), release('v1.10.0'), release('v2.0.0-beta.1', { prerelease: true })],
      false,
    );
    expect(picked.tag).toBe('v1.10.0');
  });

  it('allows prerelease when requested', () => {
    const picked = pickLatestRelease(
      [release('v1.0.0'), release('v2.0.0-beta.1', { prerelease: true })],
      true,
    );
    expect(picked.tag).toBe('v2.0.0-beta.1');
  });

  it('ignores draft releases', () => {
    const picked = pickLatestRelease([release('v1.0.0'), release('v9.0.0', { draft: true })], true);
    expect(picked.tag).toBe('v1.0.0');
  });

  it('picks latest across V/T and legacy tags', () => {
    const pickedTv = pickLatestRelease(
      [{ ...release('v1.3.0'), version: 'v1.3.0' }, { ...release('T1.3.1'), version: 'T1.3.1' }],
      false,
    );
    expect(pickedTv.tag).toBe('T1.3.1');
    const pickedMobile = pickLatestRelease(
      [{ ...release('v1.3.1'), version: 'v1.3.1' }, { ...release('V1.3.2'), version: 'V1.3.2' }],
      false,
    );
    expect(pickedMobile.tag).toBe('V1.3.2');
  });

  it('rejects path traversal asset names', () => {
    expect(isSafeAssetName('gytv-tv-1.0.0.apk')).toBe(true);
    expect(isSafeAssetName('../secret')).toBe(false);
    expect(isSafeAssetName('a/b.apk')).toBe(false);
  });
});
