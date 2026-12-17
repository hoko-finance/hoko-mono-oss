// Relative paths, not `@/`: lib/api.ts imports this, and the repo-root tests
// import that file directly
import { getPlatform, type Platform } from '../platform';
import { LIVE_ORIGIN } from './paper-mode';

/**
 * Where the api is, seen from this page (#2339).
 *
 * In a browser (and in the desktop app, which loads the hosted site) the page
 * and the api share an origin: the api is `/api` and its WebSocket `/api/ws`,
 * relative, exactly as before. The iOS / Android shells bundle the frontend
 * and serve it from their own local origin (`capacitor://localhost`), where
 * nothing answers `/api` — so those builds call the api of a remote origin:
 * `VITE_APP_ORIGIN` (the origin that serves the web app and its `/api`), or
 * the live terminal when the build doesn't name one.
 *
 * Decided by the build's platform only, never by the variable alone: a
 * `VITE_APP_ORIGIN` left in the `.env` a browser build reads must not turn
 * that build's same-origin calls into cross-origin ones.
 */
export function remoteApiOrigin(
  platform: Platform = getPlatform(),
  configured: string | undefined = import.meta.env?.VITE_APP_ORIGIN as
    | string
    | undefined,
): string | null {
  if (platform !== 'ios' && platform !== 'android') return null;
  return httpOrigin(configured) ?? LIVE_ORIGIN;
}

/** `scheme://host[:port]` of an http(s) URL; null for anything else */
function httpOrigin(value: string | undefined): string | null {
  const raw = value?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' || url.protocol === 'http:'
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

/** Base URL of the REST api: `/api`, or `<origin>/api` in a native build */
export function apiBaseUrl(origin = remoteApiOrigin()): string {
  return `${origin ?? ''}/api`;
}

/** URL of one api path, e.g. `apiUrl('/notifications/preferences')` */
export function apiUrl(path: string, origin = remoteApiOrigin()): string {
  return `${apiBaseUrl(origin)}${path}`;
}

/**
 * The api's WebSocket (`/api/ws`): on this page's host, or on the remote
 * origin's in a native build. `wss` whenever the origin is https. `path`
 * is `/api-paper/ws?…` for a live-host page switched to paper
 * (lib/api-routing.ts `marketWsPath`, #2349)
 */
export function apiWebSocketUrl(
  page: Pick<Location, 'protocol' | 'host'> = location,
  origin = remoteApiOrigin(),
  path = '/api/ws',
): string {
  const { protocol, host } = origin ? new URL(origin) : page;
  return `${protocol === 'https:' ? 'wss' : 'ws'}://${host}${path}`;
}

/**
 * The origin users see for links that point at the web app (an invite
 * link): this page's own origin in a browser, the remote origin in a native
 * build — `capacitor://localhost` means nothing outside the app.
 */
export function publicWebOrigin(
  page: Pick<Location, 'origin'> = location,
  origin = remoteApiOrigin(),
): string {
  return origin ?? page.origin;
}
