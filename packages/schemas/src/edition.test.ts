import { describe, expect, test } from 'bun:test';
import { DEFAULT_EDITION } from './edition';
import { hokoEditionEnv } from './hoko-edition';

describe('HOKO_EDITION env: unset / empty string falls back to the seam default', () => {
  const schema = hokoEditionEnv();
  // Asserts "falls back to the seam's default" rather than hardcoding cloud:
  // this file is exported with the open-source edition, where edition.ts has
  // been overwritten by .oss.ts and the default is oss, so the same check
  // holds on both sides
  test('unset, empty string, whitespace only → seam default (cloud in the private repo, oss in the open-source edition)', () => {
    expect(schema.parse(undefined)).toBe(DEFAULT_EDITION);
    expect(schema.parse('')).toBe(DEFAULT_EDITION);
    expect(schema.parse('  ')).toBe(DEFAULT_EDITION);
  });
  test('explicit oss / cloud takes effect; any other value refuses to start', () => {
    expect(schema.parse('oss')).toBe('oss');
    expect(schema.parse('cloud')).toBe('cloud');
    expect(schema.safeParse('enterprise').success).toBe(false);
  });
});
