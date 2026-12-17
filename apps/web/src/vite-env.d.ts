/**
 * Build-time constants injected by `define` in `vite.config.ts` (see the
 * comment on posthogDefines there). define rather than
 * `import.meta.env.VITE_*`, so PostHog config doesn't get a separate set of
 * `VITE_`-prefixed synonym keys — the server reads the two unprefixed ones.
 */
declare const __POSTHOG_TOKEN__: string;
declare const __POSTHOG_HOST__: string;
declare const __TELEMETRY_DISABLED__: string;
