import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExternalAuthResult } from '@onengo/kernel/oidc';
import { ALERT, MemoryLogger } from '@onengo/kernel/observability';
import { buildOperatorServer } from '../../../apps/onengo-console/server/src/http/server.js';
import { isMultiFactor, OperatorAssuranceError, OperatorProvider, type MfaPolicy } from '../../../apps/onengo-console/server/src/operators/provider.js';
import { SESSION_COOKIE } from '../../../apps/onengo-console/server/src/operators/security.js';
import { consoleMfaPolicy } from '../../../apps/onengo-console/server/src/settings.js';

const verified = vi.hoisted(() => ({ identity: undefined as ExternalAuthResult | undefined }));
vi.mock('@onengo/kernel/oidc', async (original) => ({
  ...(await original<typeof import('@onengo/kernel/oidc')>()),
  remoteJwks: () => async () => undefined,
  verifyIdToken: async () => verified.identity,
}));

const ISSUER = 'https://id.example/';
const now = () => Math.floor(Date.now() / 1000);
const identity = (amr: string[], acr?: string): ExternalAuthResult => ({ issuer: ISSUER, subject: 'operator-subject-123', emailVerified: true, authTime: now(), amr, acr });

function provider(mfa?: MfaPolicy): OperatorProvider {
  const fetcher = (async (url: string) => {
    if (url.endsWith('/.well-known/openid-configuration')) {
      return Response.json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}authorize`, token_endpoint: `${ISSUER}token`, jwks_uri: `${ISSUER}jwks` });
    }
    return Response.json({ id_token: 'signed' });
  }) as typeof fetch;
  return new OperatorProvider({ issuer: ISSUER, clientId: 'operator', redirectUri: 'https://op.example/op/auth/callback', audience: 'operator-api', mfa }, fetcher);
}
const login = (stepUp?: { sessionId: string; action: 'close'; target: string }) => ({ state: 's', nonce: 'n', verifier: 'v', nextPath: '/home', stepUp });

describe('console MFA setting', () => {
  it('reads comma-separated amr and acr values, and is unset when both are empty', () => {
    expect(consoleMfaPolicy({})).toBeUndefined();
    expect(consoleMfaPolicy({ CONSOLE_OIDC_MFA_AMR: ' , ', CONSOLE_OIDC_MFA_ACR: '' })).toBeUndefined();
    expect(consoleMfaPolicy({ CONSOLE_OIDC_MFA_AMR: ' mfa, hwk ,' })).toEqual({ amr: ['mfa', 'hwk'], acr: [] });
    expect(consoleMfaPolicy({ CONSOLE_OIDC_MFA_ACR: 'http://schemas.openid.net/pape/policies/2007/06/multi-factor' }))
      .toEqual({ amr: [], acr: ['http://schemas.openid.net/pape/policies/2007/06/multi-factor'] });
  });

  it('counts a sign-in as multi-factor by an accepted amr or acr, or by amr "mfa" when unset', () => {
    expect(isMultiFactor({ amr: ['mfa'] }, undefined)).toBe(true);
    expect(isMultiFactor({ amr: ['pwd'] }, undefined)).toBe(false);
    const policy = { amr: ['hwk', 'otp'], acr: ['phr'] };
    expect(isMultiFactor({ amr: ['pwd', 'otp'] }, policy)).toBe(true);
    expect(isMultiFactor({ amr: ['pwd'], acr: 'phr' }, policy)).toBe(true);
    expect(isMultiFactor({ amr: ['pwd', 'mfa'], acr: 'low' }, policy)).toBe(false);
  });
});

describe('operator identity provider with an MFA setting', () => {
  afterEach(() => { verified.identity = undefined; });

  it('refuses a sign-in and a step-up without an accepted second factor', async () => {
    verified.identity = identity(['pwd']);
    await expect(provider({ amr: ['hwk'], acr: [] }).callback('code', login())).rejects.toBeInstanceOf(OperatorAssuranceError);
    await expect(provider({ amr: ['hwk'], acr: [] }).callback('code', login({ sessionId: 's', action: 'close', target: 'x' })))
      .rejects.toThrow('The required operator assurance level was not met.');
    verified.identity = identity(['pwd'], 'low');
    await expect(provider({ amr: [], acr: ['phr'] }).callback('code', login())).rejects.toBeInstanceOf(OperatorAssuranceError);
  });

  it('accepts a matching amr or acr, and any sign-in when unset', async () => {
    verified.identity = identity(['pwd', 'hwk']);
    await expect(provider({ amr: ['hwk'], acr: [] }).callback('code', login())).resolves.toMatchObject({ identity: { amr: ['pwd', 'hwk'] } });
    verified.identity = identity(['pwd'], 'phr');
    await expect(provider({ amr: [], acr: ['phr'] }).callback('code', login({ sessionId: 's', action: 'close', target: 'x' }))).resolves.toBeDefined();
    verified.identity = identity(['pwd']);
    await expect(provider().callback('code', login())).resolves.toBeDefined();
  });
});

describe('console sign-in without the second factor', () => {
  function server(stepUp?: { sessionId: string; action: string; target: string }) {
    const logger = new MemoryLogger();
    const store = {
      consumeLogin: vi.fn(async () => ({ nextPath: '/home', stepUp })),
      createSession: vi.fn(), createStepUp: vi.fn(), session: vi.fn(),
    };
    const directory = { recordSecurityEvent: vi.fn().mockResolvedValue(undefined) };
    const app = buildOperatorServer({
      store: store as never, directory: directory as never, control: {} as never, logger,
      provider: { config: { issuer: ISSUER }, callback: vi.fn(async () => { throw new OperatorAssuranceError(identity(['pwd'])); }) } as never,
    });
    return { app, logger, store, directory };
  }

  it.each([['a sign-in', undefined], ['a step-up', { sessionId: 's', action: 'close', target: 'riverbank' }]])(
    'refuses %s, records the refusal and never logs the subject',
    async (_kind, stepUp) => {
      const { app, logger, store, directory } = server(stepUp);
      const res = await app.inject({ method: 'GET', url: '/op/auth/callback?code=c&state=s' });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe('/sign-in?refused=mfa');
      expect(store.createSession).not.toHaveBeenCalled();
      expect(store.createStepUp).not.toHaveBeenCalled();
      const refusal = logger.entries.find((entry) => entry.message === 'Operator sign-in refused');
      expect(refusal).toMatchObject({ severity: 'WARNING', fields: { alert: ALERT.operatorSignInRefused, reason: 'mfa', route: '/op/auth/callback' } });
      expect(refusal?.fields.subject).toMatch(/^[0-9a-f]{16}$/);
      expect(directory.recordSecurityEvent).toHaveBeenCalledWith({ action: 'sign_in_refused', detail: expect.objectContaining({ reason: 'mfa' }) });
      expect(JSON.stringify(logger.entries)).not.toContain('operator-subject-123');
      await app.close();
    },
  );

  it('records the operator as multi-factor by the setting', async () => {
    const status = vi.fn().mockResolvedValue({});
    const signedIn = {
      id: '20000000-0000-4000-8000-000000000002', token: 't', operatorId: '10000000-0000-4000-8000-000000000001',
      issuer: ISSUER, subject: 'ops-1', display: 'Ops', authTime: new Date().toISOString(), amr: ['pwd'], acr: 'phr', actions: ['status'], csrf: 'c',
    };
    for (const [mfa, assurance] of [[{ amr: [], acr: ['phr'] }, 'mfa'], [undefined, 'single_factor']] as const) {
      const app = buildOperatorServer({
        store: { session: vi.fn().mockResolvedValue(signedIn) } as never,
        provider: { config: { issuer: ISSUER, mfa } } as never,
        control: { status } as never,
      });
      await app.inject({ method: 'GET', url: '/op/organisations/status?code=riverbank', headers: { cookie: `${SESSION_COOKIE}=t` } });
      expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ assurance }), { code: 'riverbank' });
      await app.close();
    }
  });
});
