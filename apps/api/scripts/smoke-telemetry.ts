/**
 * Smoke test: confirm the error-reporting pipeline actually delivers
 * `$exception` to PostHog.
 * Usage: bun run apps/api/scripts/smoke-telemetry.ts
 *
 * Writes a few `source=smoke` test events into the configured PostHog project
 * (including one that deliberately carries a key-shaped string, to verify
 * redaction). Filter by `source = smoke` in PostHog's Error tracking to see
 * them.
 *
 * The five cover: console.error without an Error object / console.error with
 * an Error / explicit captureError / same-fingerprint dedupe / redaction
 * fallback.
 */
import {
  captureError,
  flushErrorTelemetry,
  installErrorTelemetry,
} from '@hoko/telemetry';
// Load the api env first: it loads the repo-root .env into process.env
import '../src/lib/env';

installErrorTelemetry({ service: 'api', processHandlers: false });

console.error('[smoke] 冒烟：console.error 无 Error 对象');
console.error('[smoke] 冒烟：带 Error 对象', new Error('smoke-with-error'));
captureError(new Error('smoke-explicit'), {
  source: 'smoke',
  path: '/smoke',
  method: 'POST',
});
// Log the same message 5 times: throttling should let only the 1st through
for (let i = 0; i < 5; i++) console.error('[smoke] 重复错误 dedupe 检查');
// Redaction: this 32-char hex string must already be *** on PostHog
console.error(
  '[smoke] secret leak check apiKey=0123456789abcdef0123456789abcdef',
);

await flushErrorTelemetry(10_000);
console.log(
  '[smoke] flushed —— 去 PostHog Error tracking 按 source=smoke 查看',
);
