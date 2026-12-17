import { env } from './env';

/**
 * Origins of the native app shells' bundled pages (#2339).
 *
 * An iOS app built on Capacitor serves its bundled web frontend from this
 * origin (the framework's default scheme and host) and calls the api
 * cross-origin from there — the REST calls need CORS, the WebSocket's
 * Origin check (ws/hub.ts) has to let the handshake through. Always allowed,
 * not left to `CORS_ORIGINS`: a deployment that sets that variable for its
 * web origins would otherwise lock the app out with no error on the server.
 *
 * Safe to allow everywhere: the api authenticates with bearer tokens, never
 * cookies, so an allowed origin gains nothing without the user's token —
 * which another app's WebView (sharing this origin string) cannot read from
 * ours. CORS only restrains browsers; any native client can call the api
 * regardless.
 */
export const NATIVE_APP_ORIGINS = ['capacitor://localhost'] as const;

/**
 * Every origin a browser page may call the api from: `CORS_ORIGINS` (comma
 * separated; local web dev by default) plus the native shells'. One list for
 * the REST CORS allowlist (app.ts) and the WebSocket Origin check.
 */
export function allowedBrowserOrigins(
  corsOrigins: string = env.CORS_ORIGINS,
): string[] {
  const list = corsOrigins
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set([...list, ...NATIVE_APP_ORIGINS])];
}
