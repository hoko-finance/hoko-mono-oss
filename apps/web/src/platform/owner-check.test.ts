import { describe, expect, test } from 'bun:test';
import { biometryKind, verifyRejection } from './owner-check';

describe('biometric plugin answers (#2341)', () => {
  test('biometry type → the label’s sensor', () => {
    expect(biometryKind(2)).toBe('face');
    expect(biometryKind(1)).toBe('touch');
    expect(biometryKind(3)).toBe('fingerprint');
    expect(biometryKind(0)).toBe('none');
    expect(biometryKind(undefined)).toBe('none');
  });

  test('dismissals are cancels, no passcode is unavailable, the rest fail', () => {
    for (const c of ['16', '15', '11', 16]) {
      expect(verifyRejection(c)).toBe('cancel');
    }
    expect(verifyRejection('14')).toBe('unavailable');
    for (const c of ['10', '2', '4', undefined, null, 'x']) {
      expect(verifyRejection(c)).toBe('fail');
    }
  });
});
