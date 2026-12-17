/**
 * Error-reporting config.
 *
 * Reads `process.env` entirely **lazily**: this package is used by three
 * hosts (api / engine / jobs), and the root `.env` is loaded into
 * `process.env` by each host's own `lib/env.ts` at module load. Reading at
 * this package's module top level would race the host's load order — under
 * some import orders it reads empty values, showing up as "token configured
 * but nothing reported", reproducible only from some entry points (same
 * reasoning as @hoko/notifications).
 */

/**
 * Host identifier: PostHog dashboards are split per service by it. The
 * `-paper` ones are the paper-trading deployment (epic #1904): same code,
 * fake money — its errors must not land in the live service's charts
 */
export type TelemetryService =
  | 'api'
  | 'engine'
  | 'jobs'
  | 'api-paper'
  | 'engine-paper';

export interface TelemetryConfig {
  /** Empty = the whole reporting pipeline is a no-op */
  projectToken: string;
  apiHost: string;
  /**
   * NODE_ENV, reported as the event property `environment` to separate local
   * noise from production
   */
  environment: string;
  enabled: boolean;
}

let cached: TelemetryConfig | null = null;

function trimmed(key: string): string {
  return (process.env[key] ?? '').trim();
}

function truthy(key: string): boolean {
  const v = trimmed(key).toLowerCase();
  return v === '1' || v === 'true';
}

export function telemetryConfig(): TelemetryConfig {
  if (cached) return cached;
  const projectToken = trimmed('POSTHOG_PROJECT_TOKEN');
  const environment = trimmed('NODE_ENV') || 'development';
  cached = {
    projectToken,
    apiHost: trimmed('POSTHOG_API_HOST') || 'https://us.i.posthog.com',
    environment,
    // Three disable conditions:
    // - no token: must run fine locally without config, never erroring or
    //   blocking startup because of it;
    // - TELEMETRY_DISABLED=1: explicit off switch (for noisy local debugging);
    // - NODE_ENV=test: `bun test` exercises lots of **expected** error paths
    //   (auth failures, rate-limit hits, exchange rejections…); in the
    //   production project these would only drown the real signal.
    //   bun sets NODE_ENV=test automatically under `bun test`, no extra
    //   config needed.
    enabled:
      Boolean(projectToken) &&
      !truthy('TELEMETRY_DISABLED') &&
      environment !== 'test',
  };
  return cached;
}

/** Test-only: clear the cache so the next telemetryConfig() rereads env */
export function resetTelemetryConfig(): void {
  cached = null;
}
