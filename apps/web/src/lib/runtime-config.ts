/**
 * Values the deployment injects at container start rather than at build time
 * (#2104, epic #2103).
 *
 * Why: the source-available edition ships prebuilt images, and a value baked
 * in by Vite at build time is the same for everyone who pulls the image. The
 * gateway image writes `/config.js` from its environment when it starts;
 * index.html loads it with a plain `<script src>` before any module runs, so
 * the value is already there when `lib/auth.ts` decides AUTH_ENABLED at
 * module evaluation. Only public values belong here: the file is served to
 * every visitor.
 *
 * Builds that don't write it (the hosted site, dev) ship the placeholder in
 * public/config.js, which sets nothing, so they keep reading the build-time
 * `import.meta.env` value.
 *
 * The file must never be cached by the Service Worker (vite.config.ts
 * globIgnores) or by HTTP caches: a changed Privy App ID would otherwise keep
 * the old one in installed PWAs.
 */
export interface HokoRuntimeConfig {
  /**
   * Privy App ID. Present (even as an empty string) = it wins over the
   * build-time value; an empty string turns login off.
   */
  privyAppId?: string;
  /**
   * Brandfetch Logo API client ID (lib/symbol-logo.ts, #2323): public by
   * design (it rides in every logo URL). Same rule as `privyAppId`: present
   * wins, an empty string = no Brandfetch logos
   */
  brandfetchClientId?: string;
  /**
   * Which backends this self-hosted deployment started (#2375, epic #2346):
   * only paper, only live, or both. Written by the self-hosted gateway from
   * its own start-up setting; the hosted site never writes it, and an
   * absent or unknown value means "not declared" (`resolveServices`), which
   * keeps the hostname rules in lib/paper-mode.ts exactly as they were
   */
  services?: DeclaredServices;
}

/** The values `services` may declare; see `HokoRuntimeConfig.services` */
export type DeclaredServices = 'paper' | 'live' | 'both';

const SERVICE_VALUES: readonly DeclaredServices[] = ['paper', 'live', 'both'];

/**
 * The declared services, or undefined when none (or anything unrecognised)
 * is declared. Unknown values must not guess: "paper" read as "live" would
 * send a practice page's orders to a page that thinks it's trading for
 * real, so they fall back to the undeclared behaviour, the same as a build
 * that ships the placeholder config.js. Case and surrounding spaces are
 * forgiven: the value comes from an operator's environment variable
 */
export function resolveServices(
  runtime: HokoRuntimeConfig | undefined = globalThis.__HOKO_CONFIG__,
): DeclaredServices | undefined {
  // Typed, but read as untrusted: it is whatever the file says
  const raw: unknown = runtime?.services;
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  return SERVICE_VALUES.find((s) => s === v);
}

declare global {
  var __HOKO_CONFIG__: HokoRuntimeConfig | undefined;
}

/**
 * Resolves the Privy App ID: runtime config first, then the build-time value.
 * Arguments exist for tests; callers use the defaults.
 */
/**
 * Resolves the Brandfetch client ID the same way: the paper edition's docker
 * gateway writes it at start (`HOKO_BRANDFETCH_CLIENT_ID`), since its image
 * is built without one; other builds read `VITE_BRANDFETCH_CLIENT_ID`.
 * '' = none (logos fall back to our own)
 */
export function resolveBrandfetchClientId(
  runtime: HokoRuntimeConfig | undefined = globalThis.__HOKO_CONFIG__,
  buildTime: string | undefined = import.meta.env?.VITE_BRANDFETCH_CLIENT_ID as
    | string
    | undefined,
): string {
  if (runtime && typeof runtime.brandfetchClientId === 'string') {
    return runtime.brandfetchClientId.trim();
  }
  return (buildTime ?? '').trim();
}

export function resolvePrivyAppId(
  runtime: HokoRuntimeConfig | undefined = globalThis.__HOKO_CONFIG__,
  buildTime: string | undefined = import.meta.env.VITE_PRIVY_APP_ID as
    | string
    | undefined,
): string | undefined {
  if (runtime && typeof runtime.privyAppId === 'string') {
    return runtime.privyAppId.trim() || undefined;
  }
  return buildTime || undefined;
}
