import { describe, expect, test } from 'bun:test';
import {
  markMirrorPatched,
  patchedSince,
  resetMirrorWatermark,
} from './snapshot-watermark';

describe('mirror patch watermark', () => {
  test('never patched: every read is allowed', () => {
    resetMirrorWatermark('a');
    expect(patchedSince('tpsl', 'a', 0)).toBe(false);
    expect(patchedSince('plan', 'a', Date.now())).toBe(false);
  });

  test('after a patch: reads strictly earlier than the watermark are blocked, same millisecond and later allowed; the two parts are tracked separately', () => {
    resetMirrorWatermark('a');
    const before = Date.now() - 10;
    markMirrorPatched('tpsl', 'a');
    const at = Date.now();
    expect(patchedSince('tpsl', 'a', before)).toBe(true);
    expect(patchedSince('tpsl', 'a', at + 1)).toBe(false);
    // The plan part wasn't patched
    expect(patchedSince('plan', 'a', before)).toBe(false);
    // Other accounts are unaffected
    expect(patchedSince('tpsl', 'b', before)).toBe(false);
  });

  test('the four parts are tracked separately; one reset clears them all', () => {
    resetMirrorWatermark('c');
    const before = Date.now() - 10;
    for (const part of ['tpsl', 'plan', 'orders', 'positions'] as const) {
      markMirrorPatched(part, 'c');
      expect(patchedSince(part, 'c', before)).toBe(true);
    }
    resetMirrorWatermark('c');
    for (const part of ['tpsl', 'plan', 'orders', 'positions'] as const) {
      expect(patchedSince(part, 'c', before)).toBe(false);
    }
  });
});
