import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildOperatorServer } from '../../../apps/onengo-console/server/src/http/server.js';
import { refusedOwnChange } from '../../../apps/onengo-console/server/src/operators/directory.js';
import { SESSION_COOKIE } from '../../../apps/onengo-console/server/src/operators/security.js';

const OPERATOR = '10000000-0000-4000-8000-000000000001';
const session = (actions: string[]) => ({
  id: '20000000-0000-4000-8000-000000000002', token: 't', operatorId: OPERATOR,
  issuer: 'https://id.example/', subject: 'ops-1', display: 'Ops', authTime: new Date().toISOString(), amr: ['mfa'],
  actions, csrf: 'csrf-1',
});
const STEP_UP = '30000000-0000-4000-8000-000000000003';
const account = { id: '40000000-0000-4000-8000-000000000004', displayName: 'Ada', status: 'active', actions: ['status'], identities: [] };

function server(actions = ['operators', 'audit'], stepUpOk = true) {
  const store = { session: vi.fn().mockResolvedValue(session(actions)), consumeStepUp: vi.fn().mockResolvedValue(stepUpOk) };
  const directory = {
    list: vi.fn().mockResolvedValue({ operators: [account] }),
    get: vi.fn().mockResolvedValue(account),
    create: vi.fn().mockResolvedValue(account),
    saveGrants: vi.fn().mockResolvedValue(account),
    relink: vi.fn().mockResolvedValue(account),
    disable: vi.fn().mockResolvedValue(account),
    enable: vi.fn().mockResolvedValue(account),
    endSessions: vi.fn().mockResolvedValue(account),
    activity: vi.fn().mockResolvedValue({ entries: [], total: 0 }),
    activityCsv: vi.fn().mockResolvedValue('at,operator\n'),
    listOrganisations: vi.fn().mockResolvedValue({ organisations: [] }),
    home: vi.fn().mockResolvedValue({ organisations: null, attention: [], security: null }),
    onboardingRequests: vi.fn().mockResolvedValue({ requests: [], counts: { all: 0, inProgress: 0, failed: 0, completed: 0 } }),
    recordSecurityEvent: vi.fn().mockResolvedValue(undefined),
  };
  const app = buildOperatorServer({
    store: store as never, directory: directory as never,
    provider: { config: { issuer: 'https://id.example/' } } as never, control: {} as never,
  });
  return { app, store, directory };
}
const cookie = { cookie: `${SESSION_COOKIE}=t` };
const write = { ...cookie, 'x-csrf-token': 'csrf-1' };
let open: ReturnType<typeof server>['app'] | undefined;
afterEach(async () => { await open?.close(); open = undefined; });

describe('operator directory routes', () => {
  it('lists organisations only with the look-up grant', async () => {
    const granted = server(['status']);
    open = granted.app;
    expect((await granted.app.inject({ method: 'GET', url: '/op/organisations?q=river', headers: cookie })).statusCode).toBe(200);
    expect(granted.directory.listOrganisations).toHaveBeenCalledWith({ q: 'river', status: undefined });
    await granted.app.close();

    const refused = server(['audit']);
    open = refused.app;
    expect((await refused.app.inject({ method: 'GET', url: '/op/organisations', headers: cookie })).statusCode).toBe(403);
    expect(refused.directory.listOrganisations).not.toHaveBeenCalled();
  });

  it('lists operators only with the operators grant', async () => {
    const granted = server();
    open = granted.app;
    expect((await granted.app.inject({ method: 'GET', url: '/op/operators?q=ada', headers: cookie })).statusCode).toBe(200);
    expect(granted.directory.list).toHaveBeenCalledWith({ q: 'ada', status: undefined });
    await granted.app.close();

    const refused = server(['audit']);
    open = refused.app;
    expect((await refused.app.inject({ method: 'GET', url: '/op/operators', headers: cookie })).statusCode).toBe(403);
    expect(refused.directory.list).not.toHaveBeenCalled();
  });

  it('creates an operator only after a one-use step-up for that subject', async () => {
    const s = server();
    open = s.app;
    const body = { displayName: 'Ada', subject: 'ada-1', actions: ['status'], stepUpId: STEP_UP };
    expect((await s.app.inject({ method: 'POST', url: '/op/operators', headers: cookie, payload: body })).statusCode).toBe(403);
    expect(s.store.consumeStepUp).not.toHaveBeenCalled();
    expect((await s.app.inject({ method: 'POST', url: '/op/operators', headers: write, payload: body })).statusCode).toBe(200);
    expect(s.store.consumeStepUp).toHaveBeenCalledWith(STEP_UP, '20000000-0000-4000-8000-000000000002', 'operators', 'ada-1');
    expect(s.directory.create).toHaveBeenCalledWith(expect.objectContaining({ operatorId: OPERATOR }), body, 'https://id.example/', STEP_UP);
  });

  it('refuses a grant change when the step-up was already used', async () => {
    const s = server(['operators'], false);
    open = s.app;
    const res = await s.app.inject({
      method: 'PUT', url: `/op/operators/${account.id}/grants`, headers: write,
      payload: { actions: ['status'], stepUpId: STEP_UP },
    });
    expect(res.statusCode).toBe(403);
    expect(s.directory.saveGrants).not.toHaveBeenCalled();
  });

  it('reads activity with the audit grant and downloads csv', async () => {
    const granted = server();
    open = granted.app;
    expect((await granted.app.inject({ method: 'GET', url: '/op/audit?limit=20', headers: cookie })).statusCode).toBe(200);
    expect(granted.directory.activity).toHaveBeenCalledWith(expect.objectContaining({ limit: 20 }));
    const csv = await granted.app.inject({ method: 'GET', url: '/op/audit.csv', headers: cookie });
    expect(csv.statusCode).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    await granted.app.close();

    const refused = server(['operators']);
    open = refused.app;
    expect((await refused.app.inject({ method: 'GET', url: '/op/audit', headers: cookie })).statusCode).toBe(403);
  });

  it('opens Home for any signed-in operator and passes their actions so each section is limited', async () => {
    const s = server(['audit']);
    open = s.app;
    expect((await s.app.inject({ method: 'GET', url: '/op/home', headers: cookie })).statusCode).toBe(200);
    expect(s.directory.home).toHaveBeenCalledWith(['audit'], expect.any(String));
    await s.app.close();

    const signedOut = server();
    open = signedOut.app;
    signedOut.store.session.mockResolvedValue(undefined);
    expect((await signedOut.app.inject({ method: 'GET', url: '/op/home' })).statusCode).toBe(403);
    expect(signedOut.directory.home).not.toHaveBeenCalled();
  });

  it('lists onboarding requests only with the look-up grant', async () => {
    const granted = server(['status']);
    open = granted.app;
    expect((await granted.app.inject({ method: 'GET', url: '/op/onboarding?state=failed&q=river', headers: cookie })).statusCode).toBe(200);
    expect(granted.directory.onboardingRequests).toHaveBeenCalledWith({ state: 'failed', q: 'river' });
    await granted.app.close();

    const refused = server(['audit']);
    open = refused.app;
    expect((await refused.app.inject({ method: 'GET', url: '/op/onboarding', headers: cookie })).statusCode).toBe(403);
    expect(refused.directory.onboardingRequests).not.toHaveBeenCalled();
  });

  it('enables an operator only with a reason, the grant, CSRF and a one-use step-up for that operator', async () => {
    const s = server(['operators']);
    open = s.app;
    const url = `/op/operators/${account.id}/enable`;
    expect((await s.app.inject({ method: 'POST', url, headers: write, payload: { stepUpId: STEP_UP } })).statusCode).toBe(403);
    expect(s.store.consumeStepUp).not.toHaveBeenCalled();
    expect((await s.app.inject({ method: 'POST', url, headers: cookie, payload: { reason: 'Back', stepUpId: STEP_UP } })).statusCode).toBe(403);
    expect((await s.app.inject({ method: 'POST', url, headers: write, payload: { reason: ' Back from leave ', stepUpId: STEP_UP } })).statusCode).toBe(200);
    expect(s.store.consumeStepUp).toHaveBeenCalledWith(STEP_UP, '20000000-0000-4000-8000-000000000002', 'operators', account.id);
    expect(s.directory.enable).toHaveBeenCalledWith(expect.objectContaining({ operatorId: OPERATOR }), account.id, 'Back from leave', STEP_UP);
  });

  it('ends one session or all sessions of an operator after a step-up', async () => {
    const s = server(['operators']);
    open = s.app;
    const url = `/op/operators/${account.id}/sessions/end`;
    const sessionId = '50000000-0000-4000-8000-000000000005';
    expect((await s.app.inject({ method: 'POST', url, headers: write, payload: { sessionId, stepUpId: STEP_UP } })).statusCode).toBe(200);
    expect(s.directory.endSessions).toHaveBeenCalledWith(expect.anything(), account.id, sessionId, STEP_UP);
    expect((await s.app.inject({ method: 'POST', url, headers: write, payload: { stepUpId: STEP_UP } })).statusCode).toBe(200);
    expect(s.directory.endSessions).toHaveBeenLastCalledWith(expect.anything(), account.id, undefined, STEP_UP);
    expect((await s.app.inject({ method: 'POST', url, headers: write, payload: { sessionId: 7, stepUpId: STEP_UP } })).statusCode).toBeGreaterThanOrEqual(400);
  });

  it('passes the activity filters, page and kind to the directory and refuses an unknown kind', async () => {
    const s = server(['audit']);
    open = s.app;
    const query = 'q=iyer&action=organisation.suspended&organisation=riverbank&operator=40000000-0000-4000-8000-000000000004&offset=50&kind=security&limit=25';
    expect((await s.app.inject({ method: 'GET', url: `/op/audit?${query}`, headers: cookie })).statusCode).toBe(200);
    expect(s.directory.activity).toHaveBeenCalledWith({
      q: 'iyer', action: 'organisation.suspended', organisation: 'riverbank', operator: account.id, from: undefined, to: undefined,
      limit: 25, offset: 50, kind: 'security',
    });
    expect((await s.app.inject({ method: 'GET', url: '/op/audit?kind=other', headers: cookie })).statusCode).toBe(400);
  });

  it('keeps a refused sign-in as a security event with a hash of the subject, never the subject', async () => {
    const store = {
      consumeLogin: vi.fn().mockResolvedValue({ state: 's', nonce: 'n', verifier: 'v', nextPath: '/organisations' }),
      createSession: vi.fn().mockResolvedValue(undefined),
      temporaryUsed: vi.fn().mockResolvedValue(false),
    };
    const provider = {
      config: { issuer: 'https://id.example/' },
      callback: vi.fn().mockResolvedValue({ identity: { issuer: 'https://id.example/', subject: 'ada-1' }, tokens: {} }),
    };
    const recordSecurityEvent = vi.fn().mockResolvedValue(undefined);
    open = buildOperatorServer({ store: store as never, provider: provider as never, control: {} as never, directory: { recordSecurityEvent } as never });
    await open.inject({ method: 'GET', url: '/op/auth/callback?code=c&state=s' });
    expect(recordSecurityEvent).toHaveBeenCalledTimes(1);
    const event = recordSecurityEvent.mock.calls[0]![0] as { action: string; detail: { reason: string; subject: string } };
    expect(event.action).toBe('sign_in_refused');
    expect(event.detail.reason).toBe('unknown');
    expect(event.detail.subject).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(event)).not.toContain('ada-1');
  });

  it('still refuses the sign-in when the security event cannot be kept', async () => {
    const store = {
      consumeLogin: vi.fn().mockResolvedValue({ state: 's', nonce: 'n', verifier: 'v', nextPath: '/organisations' }),
      createSession: vi.fn().mockResolvedValue(undefined),
      temporaryUsed: vi.fn().mockResolvedValue(false),
    };
    const provider = {
      config: { issuer: 'https://id.example/' },
      callback: vi.fn().mockResolvedValue({ identity: { issuer: 'https://id.example/', subject: 'ada-1' }, tokens: {} }),
    };
    const recordSecurityEvent = vi.fn().mockRejectedValue(new Error('database down'));
    open = buildOperatorServer({ store: store as never, provider: provider as never, control: {} as never, directory: { recordSecurityEvent } as never });
    const res = await open.inject({ method: 'GET', url: '/op/auth/callback?code=c&state=s' });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toContain('/sign-in?refused=unknown');
  });

  it('sends an unknown operator login to the sign-in page', async () => {
    const store = {
      consumeLogin: vi.fn().mockResolvedValue({ state: 's', nonce: 'n', verifier: 'v', nextPath: '/organisations/find' }),
      createSession: vi.fn().mockResolvedValue(undefined),
      temporaryUsed: vi.fn().mockResolvedValue(false),
    };
    const provider = {
      config: { issuer: 'https://id.example/' },
      callback: vi.fn().mockResolvedValue({ identity: { issuer: 'https://id.example/', subject: 'ada-1' }, tokens: {} }),
    };
    open = buildOperatorServer({ store: store as never, provider: provider as never, control: {} as never });
    const res = await open.inject({ method: 'GET', url: '/op/auth/callback?code=c&state=s' });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/sign-in?refused=unknown&issuer=https%3A%2F%2Fid.example%2F&subject=ada-1');
  });

  it('tells a person whose temporary login was already used why they are refused', async () => {
    const store = {
      consumeLogin: vi.fn().mockResolvedValue({ state: 's', nonce: 'n', verifier: 'v', nextPath: '/organisations/find' }),
      createSession: vi.fn().mockResolvedValue(undefined),
      temporaryUsed: vi.fn().mockResolvedValue(true),
    };
    const provider = {
      config: { issuer: 'https://id.example/' },
      callback: vi.fn().mockResolvedValue({ identity: { issuer: 'https://id.example/', subject: 'ada-1' }, tokens: {} }),
    };
    open = buildOperatorServer({ store: store as never, provider: provider as never, control: {} as never });
    const res = await open.inject({ method: 'GET', url: '/op/auth/callback?code=c&state=s' });
    expect(res.headers.location).toBe('/sign-in?refused=used&issuer=https%3A%2F%2Fid.example%2F&subject=ada-1');
    expect(store.temporaryUsed).toHaveBeenCalledWith('https://id.example/', 'ada-1');
  });
});

describe('own-account protection', () => {
  it('refuses disabling yourself, relinking yourself, or dropping your own manage action', () => {
    expect(refusedOwnChange(OPERATOR, OPERATOR, 'disable')).toMatch(/refused/);
    expect(refusedOwnChange(OPERATOR, OPERATOR, 'relink')).toMatch(/refused/);
    expect(refusedOwnChange(OPERATOR, OPERATOR, 'grants', ['status'])).toMatch(/refused/);
    expect(refusedOwnChange(OPERATOR, OPERATOR, 'grants', ['operators'])).toBeUndefined();
    expect(refusedOwnChange(OPERATOR, account.id, 'disable')).toBeUndefined();
  });
});
