/**
 * Per-address request limits for the HTTP server, per minute.
 *
 * The defaults in `server.ts` (300 API, 30 sign-in, 600 webhooks) protect a real deployment.
 * A load test sends every virtual user from one address, so it hits them within seconds.
 * `PERF_RATE_LIMIT_API`, `PERF_RATE_LIMIT_AUTH` and `PERF_RATE_LIMIT_WEBHOOKS` raise a limit for
 * a performance-test deployment only. Leave them unset everywhere else.
 *
 * A value that is not a whole number from 1 to 1,000,000 stops the server at start-up. Ignoring
 * a typo would leave the limit on when the person running the test believes it is off.
 */
export interface RateLimitOverrides {
  api?: number;
  auth?: number;
  webhooks?: number;
}

const VARIABLES = {
  api: 'PERF_RATE_LIMIT_API',
  auth: 'PERF_RATE_LIMIT_AUTH',
  webhooks: 'PERF_RATE_LIMIT_WEBHOOKS',
} as const;

const MAX_PER_MINUTE = 1_000_000;

/** Overrides taken from the environment, or `undefined` when none is set. */
export function rateLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): RateLimitOverrides | undefined {
  const overrides: RateLimitOverrides = {};
  for (const [key, name] of Object.entries(VARIABLES) as [keyof RateLimitOverrides, string][]) {
    const raw = env[name]?.trim();
    if (!raw) continue;
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > MAX_PER_MINUTE) {
      throw new Error(`${name} must be a whole number from 1 to ${MAX_PER_MINUTE}, got "${raw}".`);
    }
    overrides[key] = value;
  }
  return Object.keys(overrides).length > 0 ? overrides : undefined;
}
