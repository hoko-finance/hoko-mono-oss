import type { Biometry, VerifyOwnerResult } from './types';

/**
 * Pure mappings for the biometric plugin's answers (#2341), apart from
 * capacitor.ts so they can be tested without the Capacitor runtime. The
 * numbers are `@capgo/capacitor-native-biometric`'s `BiometryType` and
 * `BiometricAuthError` enums (dist/esm/definitions.d.ts), which the plugin
 * sends over the bridge as plain numbers / numeric strings.
 */

/** `BiometryType` → the sensor the setting's label names */
export function biometryKind(type: number | undefined): Biometry['kind'] {
  switch (type) {
    case 2: // FACE_ID (the plugin also reports Optic ID as this)
      return 'face';
    case 1: // TOUCH_ID
      return 'touch';
    case 3: // FINGERPRINT (Android)
      return 'fingerprint';
    default:
      return 'none';
  }
}

/**
 * A rejected `verifyIdentity` → how the check ended. Only the dismissals
 * are told apart: the lock shows no error for them, the user just taps
 * 「解锁」 again. Anything else — not recognised, locked out, an unknown
 * code — is a failure, and the lock stays up either way.
 */
export function verifyRejection(code: unknown): VerifyOwnerResult {
  switch (String(code)) {
    case '16': // USER_CANCEL
    case '15': // SYSTEM_CANCEL (another app / a call came forward)
    case '11': // APP_CANCEL
      return 'cancel';
    case '14': // PASSCODE_NOT_SET
      return 'unavailable';
    default:
      return 'fail';
  }
}
