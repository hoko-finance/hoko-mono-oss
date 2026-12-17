import { z } from 'zod';

/**
 * Minimum-version switch for the native apps (#2332, epic #2345,
 * Discussion #2327).
 *
 * A store build lingers on phones for weeks, and the api's public surface
 * only grows by addition — but when an old shell really can't work any more
 * there has to be a last-resort lever. The api hands out, per platform, the
 * lowest shell version still allowed (`min`), the newest one released
 * (`latest`) and where to get it (`url`); the web app inside the native
 * shell compares its shell version against them.
 *
 * The browser build never checks: it is always the latest bundle.
 */

/** Native shells the policy is keyed by (Electron is `desktop` here) */
export const clientPlatform = z.enum(['ios', 'android', 'desktop']);
export type ClientPlatform = z.infer<typeof clientPlatform>;

/**
 * One platform's policy. Every field null = no restriction: an unset or
 * unusable value must never turn into a block.
 */
export const clientVersionPolicy = z.object({
  /** Below this the app shows a blocking "please update" page */
  min: z.string().nullable(),
  /** Below this the app shows a dismissible hint */
  latest: z.string().nullable(),
  /** App Store / Play / desktop download page */
  url: z.string().nullable(),
});
export type ClientVersionPolicy = z.infer<typeof clientVersionPolicy>;

/** GET /platform/client-version. Public, same answer for every caller */
export const clientVersions = z.object({
  ios: clientVersionPolicy,
  android: clientVersionPolicy,
  desktop: clientVersionPolicy,
});
export type ClientVersions = z.infer<typeof clientVersions>;

export const NO_VERSION_POLICY: ClientVersionPolicy = {
  min: null,
  latest: null,
  url: null,
};

/** [major, minor, patch] */
export type VersionTriple = readonly [number, number, number];

const VERSION_RE = /^v?(\d{1,9})(?:\.(\d{1,9}))?(?:\.(\d{1,9}))?(?:[-+].*)?$/;

/**
 * Parse `1.2.3` (also `v1.2.3`, `1.2`, `1`, and `1.2.3-beta.1` / `+build`).
 *
 * A pre-release / build suffix is dropped rather than ordered below the
 * release: store builds carry plain versions, and the only effect of the
 * shortcut is that `1.2.0-beta` counts as `1.2.0` — it errs toward letting
 * a user in, never toward locking one out. Anything else is null.
 */
export function parseVersion(
  input: string | null | undefined,
): VersionTriple | null {
  if (typeof input !== 'string') return null;
  const m = VERSION_RE.exec(input.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
}

/** Negative / 0 / positive like a sort comparator */
export function compareVersions(a: VersionTriple, b: VersionTriple): number {
  for (let i = 0; i < 3; i++) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d;
  }
  return 0;
}

/** Canonical `x.y.z`, or null when unparsable */
export function normalizeVersion(
  input: string | null | undefined,
): string | null {
  const v = parseVersion(input);
  return v ? v.join('.') : null;
}

/**
 * - `blocked`: shell is below `min` — the app must be updated to continue
 * - `outdated`: below `latest` only — hint, don't block
 * - `ok`: up to date, or nothing to compare
 *
 * Every unknown resolves to `ok`: a shell that reports no (or a garbled)
 * version, and a `min` / `latest` that doesn't parse, are all treated as
 * "no restriction". The blocking page has no way out but the store, so a
 * typo in the server config or an odd version string from a shell must not
 * be able to lock every user out of the app.
 */
export type VersionGate = 'blocked' | 'outdated' | 'ok';

export function versionGate(input: {
  current: string | null | undefined;
  min: string | null | undefined;
  latest: string | null | undefined;
}): VersionGate {
  const current = parseVersion(input.current);
  if (!current) return 'ok';
  const min = parseVersion(input.min);
  if (min && compareVersions(current, min) < 0) return 'blocked';
  const latest = parseVersion(input.latest);
  if (latest && compareVersions(current, latest) < 0) return 'outdated';
  return 'ok';
}
