import type { NativePush, NativeShell } from '@/platform/types';

/**
 * A do-nothing iOS / Android shell for component and seam tests: each test
 * overrides the parts it drives, so a new `NativeShell` method doesn't mean
 * editing every fake in the tree
 */
export function stubNativeShell(
  overrides: Partial<NativeShell> = {},
): NativeShell {
  return {
    version: '0.1.0',
    openExternal: async () => {},
    setStatusBarDark: async () => {},
    hideLaunchScreen: async () => {},
    haptic: async () => {},
    watchNetwork: async () => () => {},
    biometry: async () => ({ kind: 'face', available: true }),
    verifyOwner: async () => 'ok',
    setPrivacyScreen: async () => {},
    watchAppActive: async () => () => {},
    bundleId: 'finance.hoko.terminal',
    push: stubNativePush(),
    ...overrides,
  };
}

/** A native push side that never registers anything; tests override parts */
export function stubNativePush(
  overrides: Partial<NativePush> = {},
): NativePush {
  return {
    permission: async () => 'prompt',
    requestPermission: async () => 'denied',
    register: async () => 'ab'.repeat(32),
    environment: async () => 'sandbox',
    onReceived: async () => () => {},
    onTapped: async () => () => {},
    openSettings: async () => {},
    ...overrides,
  };
}
