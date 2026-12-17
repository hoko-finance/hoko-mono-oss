/**
 * apps/web's build-time constants (`define` in vite.config.ts), declared once
 * more here.
 *
 * Why it's needed: tests/ import apps/web source directly (see
 * web-exception-scrub.test.ts), which pulls lib/telemetry.ts into this
 * compilation, and the three constants it references are declared in
 * apps/web/src/vite-env.d.ts — outside the tests include. At runtime the tests
 * put the values on globalThis themselves.
 */
declare const __POSTHOG_TOKEN__: string;
declare const __POSTHOG_HOST__: string;
declare const __TELEMETRY_DISABLED__: string;
