import { describe, expect, test } from 'bun:test';
import type { ClientVersions } from '@hoko/schemas';
import { clientPlatformOf, versionVerdict } from './client-version';

const NONE = { min: null, latest: null, url: null };
const versions: ClientVersions = {
  ios: { min: '1.2.0', latest: '1.4.0', url: 'https://apps.apple.com/x' },
  android: { min: '2.0.0', latest: null, url: null },
  desktop: NONE,
};

test('clientPlatformOf: web has no policy, electron is desktop', () => {
  expect(clientPlatformOf('web')).toBeNull();
  expect(clientPlatformOf('electron')).toBe('desktop');
  expect(clientPlatformOf('ios')).toBe('ios');
  expect(clientPlatformOf('android')).toBe('android');
});

describe('versionVerdict', () => {
  test('web never checks', () => {
    expect(
      versionVerdict({ platform: 'web', shell: '0.0.1', versions }),
    ).toBeNull();
  });

  test('no policy yet / request failed → nothing to act on', () => {
    expect(
      versionVerdict({ platform: 'ios', shell: '1.0.0', versions: undefined }),
    ).toBeNull();
  });

  test('shell without a version → nothing to act on', () => {
    expect(
      versionVerdict({ platform: 'ios', shell: null, versions }),
    ).toBeNull();
  });

  test('below min → blocked, with the platform policy', () => {
    const v = versionVerdict({ platform: 'ios', shell: '1.1.9', versions });
    expect(v?.gate).toBe('blocked');
    expect(v?.policy).toEqual(versions.ios);
    expect(v?.current).toBe('1.1.9');
  });

  test('below latest only → outdated', () => {
    expect(
      versionVerdict({ platform: 'ios', shell: '1.3.0', versions })?.gate,
    ).toBe('outdated');
  });

  test('each platform reads its own policy', () => {
    expect(
      versionVerdict({ platform: 'android', shell: '1.3.0', versions })?.gate,
    ).toBe('blocked');
    expect(
      versionVerdict({ platform: 'electron', shell: '0.1.0', versions })?.gate,
    ).toBe('ok');
  });
});
