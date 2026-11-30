import { describe, expect, it, vi } from 'vitest';
import { ALERT, MemoryLogger } from '@onengo/kernel/observability';
import { buildOperatorServer } from '../../../apps/onengo-console/server/src/http/server.js';

const ISSUER = 'https://id.example/';

function server(overrides: { store?: Record<string, unknown>; provider?: Record<string, unknown>; rateLimits?: { login?: number } } = {}) {
  const logger = new MemoryLogger();
  const app = buildOperatorServer({
    store: { saveLogin: vi.fn(), ...overrides.store } as never,
    provider: {
      config: { issuer: ISSUER },
      authorize: vi.fn(async () => ({ url: `${ISSUER}authorize`, login: {} })),
      ...overrides.provider,
    } as never,
    control: {} as never,
    logger,
    rateLimits: overrides.rateLimits,
  });
  return { app, logger };
}

const from = (address: string) => ({ 'x-forwarded-for': address });

describe('operator sign-in rate limits', () => {
  it('answers 429 to a client address once its limit for a sign-in route is used up', async () => {
    const { app } = server({ rateLimits: { login: 2 } });
    const codes: number[] = [];
    for (let i = 0; i < 3; i++) {
      codes.push((await app.inject({ method: 'GET', url: '/op/auth/login', headers: from('203.0.113.9') })).statusCode);
    }
    expect(codes).toEqual([302, 302, 429]);
    await app.close();
  });

  it('keys on the address App Engine appended, so a spoofed X-Forwarded-For entry cannot dodge the limit', async () => {
    const { app } = server({ rateLimits: { login: 2 } });
    const codes: number[] = [];
    for (const spoofed of ['198.51.100.1', '198.51.100.2', '198.51.100.3']) {
      codes.push((await app.inject({ method: 'GET', url: '/op/auth/login', headers: from(`${spoofed}, 203.0.113.9`) })).statusCode);
    }
    expect(codes).toEqual([302, 302, 429]);
    // Another real client address has its own allowance.
    expect((await app.inject({ method: 'GET', url: '/op/auth/login', headers: from('203.0.113.10') })).statusCode).toBe(302);
    await app.close();
  });

  it('never limits the health check or the provider logout call', async () => {
    const { app } = server({ rateLimits: { login: 1 } });
    for (let i = 0; i < 3; i++) {
      expect((await app.inject({ method: 'GET', url: '/health', headers: from('203.0.113.9') })).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url: '/op/auth/backchannel-logout', headers: from('203.0.113.9') })).statusCode).not.toBe(429);
    }
    await app.close();
  });

  it('logs each rate-limit hit with its alert name and route', async () => {
    const { app, logger } = server({ rateLimits: { login: 1 } });
    await app.inject({ method: 'GET', url: '/op/auth/login', headers: from('203.0.113.9') });
    await app.inject({ method: 'GET', url: '/op/auth/login', headers: from('203.0.113.9') });
    expect(logger.entries).toContainEqual(expect.objectContaining({
      severity: 'WARNING',
      message: 'Operator sign-in rate limit reached',
      fields: { alert: ALERT.operatorRateLimited, route: 'login', client: '203.0.113.9' },
    }));
    await app.close();
  });
});

describe('operator sign-in refusals', () => {
  it('logs an invalid or reused login state as a refusal', async () => {
    const { app, logger } = server({ store: { consumeLogin: vi.fn(async () => undefined) } });
    const response = await app.inject({ method: 'GET', url: '/op/auth/callback?code=c&state=s' });
    // The shared error handler answers any message containing "invalid" with 403.
    expect(response.statusCode).toBe(403);
    expect(logger.entries).toContainEqual(expect.objectContaining({
      severity: 'WARNING',
      message: 'Operator sign-in refused',
      fields: expect.objectContaining({ alert: ALERT.operatorSignInRefused, reason: 'state_invalid' }),
    }));
    await app.close();
  });

  it('logs a subject that is not an operator with its reason, and never the subject itself', async () => {
    const identity = { issuer: ISSUER, subject: 'operator-subject-123', authTime: 1_800_000_000, amr: ['mfa'], email: 'someone@example.org' };
    const { app, logger } = server({
      store: {
        consumeLogin: vi.fn(async () => ({ nextPath: '/organisations' })),
        createSession: vi.fn(async () => undefined),
        temporaryUsed: vi.fn(async () => false),
      },
      provider: { callback: vi.fn(async () => ({ identity, tokens: {} })) },
    });
    const response = await app.inject({ method: 'GET', url: '/op/auth/callback?code=c&state=s' });
    expect(response.statusCode).toBe(302);
    const refusal = logger.entries.find((entry) => entry.message === 'Operator sign-in refused');
    expect(refusal?.fields).toEqual(expect.objectContaining({ alert: ALERT.operatorSignInRefused, reason: 'unknown', route: '/op/auth/callback', client: '127.0.0.1' }));
    expect(refusal?.fields.subject).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(logger.entries)).not.toContain('operator-subject-123');
    await app.close();
  });
});
