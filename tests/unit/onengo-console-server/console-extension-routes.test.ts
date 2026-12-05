import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildOperatorServer } from '../../../apps/onengo-console/server/src/http/server.js';
import { SESSION_COOKIE } from '../../../apps/onengo-console/server/src/operators/security.js';

const OPERATOR = '10000000-0000-4000-8000-000000000001';
const SESSION = '20000000-0000-4000-8000-000000000002';
const STEP_UP = '30000000-0000-4000-8000-000000000003';
const REQUEST = '50000000-0000-4000-8000-000000000005';

const session = (actions: string[]) => ({
  id: SESSION, token: 't', operatorId: OPERATOR, issuer: 'https://id.example/', subject: 'ops-1', display: 'Ops',
  authTime: new Date().toISOString(), amr: ['mfa'], actions, csrf: 'csrf-1', expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
});

function server(actions: string[], needsApproval = true, memberBaseUrl?: string) {
  const store = { session: vi.fn().mockResolvedValue(session(actions)), consumeStepUp: vi.fn().mockResolvedValue(true) };
  const approvals = {
    needsApproval: vi.fn().mockResolvedValue(needsApproval),
    list: vi.fn().mockResolvedValue({ pending: [], recent: [] }),
    request: vi.fn().mockResolvedValue({ id: REQUEST }),
    approve: vi.fn().mockResolvedValue({ id: REQUEST, status: 'approved' }),
    reject: vi.fn().mockResolvedValue({ id: REQUEST, status: 'rejected' }),
    cancel: vi.fn().mockResolvedValue({ id: REQUEST, status: 'cancelled' }),
    codeOf: vi.fn().mockResolvedValue('riverbank'),
  };
  const desk = { insight: vi.fn().mockResolvedValue({}), addNote: vi.fn().mockResolvedValue({}), tagNames: vi.fn().mockResolvedValue([]) };
  const invitations = { list: vi.fn().mockResolvedValue({ invitations: [] }), create: vi.fn().mockResolvedValue({ id: REQUEST }), revoke: vi.fn().mockResolvedValue({}) };
  const control = {
    close: vi.fn().mockResolvedValue({}),
    administratorLink: vi.fn().mockResolvedValue({ path: '/reset-password?token=abc&org=riverbank&kind=invite', expiresInMinutes: 10_080, administrator: { name: 'Asha', email: 'asha@example.org' } }),
  };
  const app = buildOperatorServer({
    store: store as never, directory: {} as never, approvals: approvals as never, desk: desk as never, invitations: invitations as never,
    provider: { config: { issuer: 'https://id.example/' } } as never, control: control as never,
    ...(memberBaseUrl === undefined ? {} : { memberBaseUrl }),
  });
  return { app, store, approvals, desk, invitations, control };
}

const cookie = { cookie: `${SESSION_COOKIE}=t` };
const write = { ...cookie, 'x-csrf-token': 'csrf-1' };
let open: ReturnType<typeof server>['app'] | undefined;
afterEach(async () => { await open?.close(); open = undefined; });

describe('close approvals', () => {
  it('refuses a direct close, without spending the step-up, when a second operator is needed', async () => {
    const s = server(['close']);
    open = s.app;
    const res = await s.app.inject({ method: 'POST', url: '/op/organisations/riverbank/close', headers: write, payload: { reason: 'Done', stepUpId: STEP_UP } });
    expect(res.statusCode).toBe(409);
    expect(s.store.consumeStepUp).not.toHaveBeenCalled();
    expect(s.control.close).not.toHaveBeenCalled();
  });

  it('still closes directly while fewer than two operators hold the action', async () => {
    const s = server(['close'], false);
    open = s.app;
    const res = await s.app.inject({ method: 'POST', url: '/op/organisations/riverbank/close', headers: write, payload: { reason: 'Done', stepUpId: STEP_UP } });
    expect(res.statusCode).toBe(200);
    expect(s.control.close).toHaveBeenCalled();
  });

  it('shows approvals only to operators who hold close', async () => {
    const refused = server(['status']);
    open = refused.app;
    expect((await refused.app.inject({ method: 'GET', url: '/op/approvals', headers: cookie })).statusCode).toBe(403);
    expect(refused.approvals.list).not.toHaveBeenCalled();
    await refused.app.close();

    const granted = server(['close']);
    open = granted.app;
    expect((await granted.app.inject({ method: 'GET', url: '/op/approvals', headers: cookie })).statusCode).toBe(200);
  });

  it('spends a close step-up for the organisation of the request being approved', async () => {
    const s = server(['close']);
    open = s.app;
    const res = await s.app.inject({ method: 'POST', url: `/op/approvals/${REQUEST}/approve`, headers: write, payload: { stepUpId: STEP_UP } });
    expect(res.statusCode).toBe(200);
    expect(s.store.consumeStepUp).toHaveBeenCalledWith(STEP_UP, SESSION, 'close', 'riverbank');
    expect(s.approvals.approve).toHaveBeenCalled();
  });

  it('needs a csrf token to decide, and a step-up to ask', async () => {
    const s = server(['close']);
    open = s.app;
    expect((await s.app.inject({ method: 'POST', url: `/op/approvals/${REQUEST}/reject`, headers: cookie, payload: {} })).statusCode).toBe(403);
    s.store.consumeStepUp.mockResolvedValueOnce(false);
    const ask = await s.app.inject({
      method: 'POST', url: '/op/organisations/riverbank/close-request', headers: write,
      payload: { reason: 'Done', exportChoice: 'exported', stepUpId: STEP_UP },
    });
    expect(ask.statusCode).toBe(403);
    expect(s.approvals.request).not.toHaveBeenCalled();
  });
});

describe('organisation desk and invitations', () => {
  it('lets a look-up operator read the 360 view but not invite operators', async () => {
    const s = server(['status']);
    open = s.app;
    expect((await s.app.inject({ method: 'GET', url: '/op/organisations/riverbank/insight', headers: cookie })).statusCode).toBe(200);
    expect((await s.app.inject({ method: 'GET', url: '/op/operator-invitations', headers: cookie })).statusCode).toBe(403);
    expect(s.invitations.list).not.toHaveBeenCalled();
  });

  it('needs the operators grant, a csrf token and a step-up for the invited email to invite', async () => {
    const s = server(['operators']);
    open = s.app;
    const payload = { displayName: 'Ada', email: 'ada@example.org', actions: ['status'], stepUpId: STEP_UP };
    expect((await s.app.inject({ method: 'POST', url: '/op/operator-invitations', headers: cookie, payload })).statusCode).toBe(403);
    expect((await s.app.inject({ method: 'POST', url: '/op/operator-invitations', headers: write, payload })).statusCode).toBe(200);
    expect(s.store.consumeStepUp).toHaveBeenCalledWith(STEP_UP, SESSION, 'operators', 'ada@example.org');
  });
});

describe('administrator set-password link', () => {
  const url = `/op/organisations/${REQUEST}/administrator-link`;

  it('needs the onboard grant and a CSRF token, and makes no link without them', async () => {
    const noGrant = server(['status'], true, 'https://app.example');
    open = noGrant.app;
    expect((await noGrant.app.inject({ method: 'POST', url, headers: write })).statusCode).toBe(403);
    await noGrant.app.close();
    const noCsrf = server(['onboard'], true, 'https://app.example');
    open = noCsrf.app;
    expect((await noCsrf.app.inject({ method: 'POST', url, headers: cookie })).statusCode).toBeGreaterThanOrEqual(400);
    expect(noGrant.control.administratorLink).not.toHaveBeenCalled();
    expect(noCsrf.control.administratorLink).not.toHaveBeenCalled();
  });

  it('returns a full link to the organisation app and never caches it', async () => {
    const s = server(['onboard'], true, 'https://app.example');
    open = s.app;
    const res = await s.app.inject({ method: 'POST', url, headers: write });
    expect(res.statusCode).toBe(200);
    expect(String(res.headers['cache-control'])).toMatch(/no-store/);
    expect(res.json()).toMatchObject({
      url: 'https://app.example/reset-password?token=abc&org=riverbank&kind=invite',
      administrator: { name: 'Asha', email: 'asha@example.org' },
    });
    expect(s.control.administratorLink).toHaveBeenCalledWith(expect.anything(), REQUEST);
  });

  it('refuses when the address of the organisation app is not set', async () => {
    const s = server(['onboard']);
    open = s.app;
    const res = await s.app.inject({ method: 'POST', url, headers: write });
    expect(res.statusCode).toBe(409);
    expect(s.control.administratorLink).not.toHaveBeenCalled();
  });
});
