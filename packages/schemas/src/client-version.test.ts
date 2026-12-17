import { describe, expect, test } from 'bun:test';
import {
  compareVersions,
  normalizeVersion,
  parseVersion,
  versionGate,
} from './client-version';

describe('parseVersion', () => {
  test('x.y.z and shorter forms', () => {
    expect(parseVersion('1.2.3')).toEqual([1, 2, 3]);
    expect(parseVersion('v1.2.3')).toEqual([1, 2, 3]);
    expect(parseVersion(' 1.2 ')).toEqual([1, 2, 0]);
    expect(parseVersion('7')).toEqual([7, 0, 0]);
  });

  test('pre-release / build suffix is dropped', () => {
    expect(parseVersion('1.2.3-beta.1')).toEqual([1, 2, 3]);
    expect(parseVersion('1.2.3+456')).toEqual([1, 2, 3]);
  });

  test('anything else is null', () => {
    for (const bad of [
      '',
      'latest',
      '1.x',
      '1..2',
      '1.2.3.4',
      '.1',
      '-1.0.0',
      '1.2.3 beta',
      null,
      undefined,
    ]) {
      expect(parseVersion(bad)).toBeNull();
    }
  });
});

describe('compareVersions', () => {
  const c = (a: string, b: string) =>
    Math.sign(
      compareVersions(
        parseVersion(a) as [number, number, number],
        parseVersion(b) as [number, number, number],
      ),
    );

  test('numeric per component, not lexical', () => {
    expect(c('1.10.0', '1.9.0')).toBe(1);
    expect(c('1.2.10', '1.2.9')).toBe(1);
    expect(c('2.0.0', '10.0.0')).toBe(-1);
  });

  test('missing components count as 0', () => {
    expect(c('1.2', '1.2.0')).toBe(0);
    expect(c('1', '1.0.1')).toBe(-1);
  });
});

test('normalizeVersion canonicalizes or returns null', () => {
  expect(normalizeVersion('v1.2')).toBe('1.2.0');
  expect(normalizeVersion('1.2.3-rc.1')).toBe('1.2.3');
  expect(normalizeVersion('nope')).toBeNull();
  expect(normalizeVersion('')).toBeNull();
});

describe('versionGate', () => {
  test('nothing configured → ok', () => {
    expect(versionGate({ current: '1.0.0', min: null, latest: null })).toBe(
      'ok',
    );
    expect(versionGate({ current: '1.0.0', min: '', latest: '' })).toBe('ok');
  });

  test('below min → blocked (takes precedence over latest)', () => {
    expect(
      versionGate({ current: '1.0.0', min: '1.1.0', latest: '1.2.0' }),
    ).toBe('blocked');
  });

  test('at min is allowed', () => {
    expect(versionGate({ current: '1.1.0', min: '1.1.0', latest: null })).toBe(
      'ok',
    );
  });

  test('below latest only → outdated', () => {
    expect(
      versionGate({ current: '1.1.0', min: '1.0.0', latest: '1.2.0' }),
    ).toBe('outdated');
  });

  test('up to date or ahead → ok', () => {
    expect(
      versionGate({ current: '1.2.0', min: '1.0.0', latest: '1.2.0' }),
    ).toBe('ok');
    expect(
      versionGate({ current: '1.3.0', min: '1.0.0', latest: '1.2.0' }),
    ).toBe('ok');
  });

  test('unknown shell version never blocks', () => {
    for (const current of [null, undefined, '', 'dev', 'garbage']) {
      expect(versionGate({ current, min: '99.0.0', latest: '99.0.0' })).toBe(
        'ok',
      );
    }
  });

  test('malformed min / latest are treated as unset', () => {
    expect(versionGate({ current: '1.0.0', min: '2.0', latest: null })).toBe(
      'blocked',
    );
    expect(versionGate({ current: '1.0.0', min: '2,0', latest: 'x' })).toBe(
      'ok',
    );
    expect(versionGate({ current: '1.0.0', min: 'two', latest: '1.1.0' })).toBe(
      'outdated',
    );
  });
});
