import { describe, expect, it } from 'vitest';
import { rateLimitsFromEnv } from '../../../apps/onengo/server/src/http/rate-limits.js';

describe('performance-test rate limit overrides', () => {
  it('changes nothing when no variable is set or the values are blank', () => {
    expect(rateLimitsFromEnv({})).toBeUndefined();
    expect(rateLimitsFromEnv({ PERF_RATE_LIMIT_API: '', PERF_RATE_LIMIT_AUTH: '   ' })).toBeUndefined();
  });

  it('overrides only the limits that are set', () => {
    expect(rateLimitsFromEnv({ PERF_RATE_LIMIT_API: '6000' })).toEqual({ api: 6000 });
    expect(rateLimitsFromEnv({ PERF_RATE_LIMIT_API: '6000', PERF_RATE_LIMIT_AUTH: ' 600 ', PERF_RATE_LIMIT_WEBHOOKS: '1' })).toEqual({
      api: 6000,
      auth: 600,
      webhooks: 1,
    });
  });

  it.each(['0', '-5', '1.5', '1e3', 'abc', '1000001', '0x10', '10 000'])('rejects %s instead of leaving a limit on', (value) => {
    expect(() => rateLimitsFromEnv({ PERF_RATE_LIMIT_AUTH: value })).toThrow(/PERF_RATE_LIMIT_AUTH/);
  });

  it('accepts the largest allowed value', () => {
    expect(rateLimitsFromEnv({ PERF_RATE_LIMIT_WEBHOOKS: '1000000' })).toEqual({ webhooks: 1_000_000 });
  });
});
