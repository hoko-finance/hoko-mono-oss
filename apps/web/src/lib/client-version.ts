import {
  type ClientPlatform,
  type ClientVersionPolicy,
  type ClientVersions,
  type VersionGate,
  versionGate,
} from '@hoko/schemas';
import type { Platform } from '@/platform';

/**
 * Native app version check (#2332, Discussion #2327): which policy applies
 * to this shell, and what it says about the shell's version. The fetching
 * and the UI live in components/client-version-gate.tsx; everything here is
 * pure so the decisions can be tested without a DOM.
 */

/**
 * How long a fetched policy counts as fresh. The check runs at startup and
 * again when the app returns to the foreground, but at most this often:
 * people flip between apps constantly on a phone, and a raised `min` is
 * not so urgent that a few minutes matter.
 */
export const VERSION_CHECK_INTERVAL_MS = 10 * 60_000;

/** The policy key for a shell; the browser has none and never checks */
export function clientPlatformOf(platform: Platform): ClientPlatform | null {
  switch (platform) {
    case 'ios':
    case 'android':
      return platform;
    case 'electron':
      return 'desktop';
    case 'web':
      return null;
  }
}

export interface VersionVerdict {
  gate: VersionGate;
  policy: ClientVersionPolicy;
  /** The shell version compared (as reported) */
  current: string;
}

/**
 * The verdict for this shell, or null when there is nothing to act on: the
 * browser, no policy yet (still loading, or the request failed — failing
 * open on purpose: an unreachable api must not lock the app), or a shell
 * that reports no version.
 */
export function versionVerdict(input: {
  platform: Platform;
  shell: string | null;
  versions: ClientVersions | undefined;
}): VersionVerdict | null {
  const key = clientPlatformOf(input.platform);
  if (!key || !input.versions || !input.shell) return null;
  const policy = input.versions[key];
  const gate = versionGate({
    current: input.shell,
    min: policy.min,
    latest: policy.latest,
  });
  return { gate, policy, current: input.shell };
}

const DISMISS_KEY = 'hoko-app-update-dismissed';

/**
 * The `latest` the user dismissed the hint for. Keyed by that version, so
 * the hint stays quiet across launches until a newer release is announced.
 */
export function readDismissedLatest(): string | null {
  try {
    return localStorage.getItem(DISMISS_KEY);
  } catch {
    // Storage blocked: the hint simply shows again next launch
    return null;
  }
}

export function writeDismissedLatest(latest: string): void {
  try {
    localStorage.setItem(DISMISS_KEY, latest);
  } catch {
    // Same as above
  }
}
