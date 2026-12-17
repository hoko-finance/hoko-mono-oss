import {
  type ClientPlatform,
  type ClientVersionPolicy,
  type ClientVersions,
  clientVersions,
  normalizeVersion,
} from '@hoko/schemas';
import { createRoute, OpenAPIHono } from '@hono/zod-openapi';
import { env } from '../lib/env';
import { publicRateLimit } from '../middleware/rate-limit';

/**
 * Native app version policy (#2332, Discussion #2327): per platform, the
 * lowest shell version still allowed, the newest released, and where to get
 * it. The web app inside the iOS / Android / desktop shell checks this at
 * startup and when it comes back to the foreground.
 *
 * - Public and account-free: the shell must be able to tell a user to update
 *   before (and regardless of whether) they can sign in.
 * - Values come from the root `.env` (`CLIENT_MIN_VERSION_*`,
 *   `CLIENT_LATEST_VERSION_*`, `CLIENT_DOWNLOAD_URL_*`). Unset = no
 *   restriction.
 * - A value that doesn't parse is served as null (= unset), not as-is and not
 *   as a startup failure: the blocking page has no way out but the store, so
 *   a typo in `.env` must never lock users out — nor take the api down.
 *   Likewise a download URL that isn't http(s) is dropped.
 */

type VersionEnv = Pick<
  typeof env,
  | 'CLIENT_MIN_VERSION_IOS'
  | 'CLIENT_MIN_VERSION_ANDROID'
  | 'CLIENT_MIN_VERSION_DESKTOP'
  | 'CLIENT_LATEST_VERSION_IOS'
  | 'CLIENT_LATEST_VERSION_ANDROID'
  | 'CLIENT_LATEST_VERSION_DESKTOP'
  | 'CLIENT_DOWNLOAD_URL_IOS'
  | 'CLIENT_DOWNLOAD_URL_ANDROID'
  | 'CLIENT_DOWNLOAD_URL_DESKTOP'
>;

const SUFFIX = {
  ios: 'IOS',
  android: 'ANDROID',
  desktop: 'DESKTOP',
} as const satisfies Record<ClientPlatform, string>;

/** http(s) URL or null; the app opens it in the system browser / store */
export function normalizeDownloadUrl(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' || url.protocol === 'http:'
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

function policyFor(e: VersionEnv, p: ClientPlatform): ClientVersionPolicy {
  const s = SUFFIX[p];
  return {
    min: normalizeVersion(e[`CLIENT_MIN_VERSION_${s}`]),
    latest: normalizeVersion(e[`CLIENT_LATEST_VERSION_${s}`]),
    url: normalizeDownloadUrl(e[`CLIENT_DOWNLOAD_URL_${s}`]),
  };
}

export function buildClientVersions(e: VersionEnv): ClientVersions {
  return {
    ios: policyFor(e, 'ios'),
    android: policyFor(e, 'android'),
    desktop: policyFor(e, 'desktop'),
  };
}

/** 60/min/IP: a shell asks once at startup and on foreground (throttled) */
const versionRateLimit = publicRateLimit({ windowMs: 60_000, max: 60 });

const clientVersionRoute = createRoute({
  method: 'get',
  path: '/client-version',
  middleware: [versionRateLimit] as const,
  responses: {
    200: {
      description:
        '原生 App 各平台的版本策略：低于 min 阻断、低于 latest 提示、url 为下载地址；null = 不限制',
      content: { 'application/json': { schema: clientVersions } },
    },
    429: { description: '按 IP 限速' },
  },
});

export function createClientVersionRoutes(e: VersionEnv = env) {
  // Read once: .env only changes with a restart
  const body = buildClientVersions(e);
  return new OpenAPIHono().openapi(clientVersionRoute, (c) => {
    // A raised `min` should reach shells on their next check, not after some
    // intermediary's cache expires
    c.header('Cache-Control', 'no-store');
    return c.json(body, 200);
  });
}

export const clientVersionRoutes = createClientVersionRoutes();
