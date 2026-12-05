import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildOperatorServer } from '../../../apps/onengo-console/server/src/http/server.js';
import { SESSION_COOKIE } from '../../../apps/onengo-console/server/src/operators/security.js';

const OPERATOR = '10000000-0000-4000-8000-000000000001';
const SESSION = '20000000-0000-4000-8000-000000000002';
const STEP_UP = '30000000-0000-4000-8000-000000000003';
const REQUEST = 'onboard-2026-12-02-ab12cd34';
const INPUT = { requestId: REQUEST, organisation: { code: 'Riverbank' } };

const session = (actions: string[]) => ({
  id: SESSION, token: 't', operatorId: OPERATOR, issuer: 'https://id.example/', subject: 'ops-1', display: 'Ops',
  authTime: new Date().toISOString(), amr: ['mfa'], actions, csrf: 'csrf-1', expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
});

/** `needsApproval` is true while two or more operators can onboard, false when only one can. */
function server(actions: string[], needsApproval: boolean) {
  const store = { session: vi.fn().mockResolvedValue(session(actions)), consumeStepUp: vi.fn().mockResolvedValue(true) };
  const directory = {
    onboardingCode: vi.fn().mockResolvedValue('riverbank'),
    onboardingRequests: vi.fn().mockResolvedValue({ requests: [], total: 0, limit: 50, offset: 0, counts: {} }),
  };
  const control = {
    onboard: vi.fn().mockImplementation(async (_who: unknown, _input: unknown, options?: { validateOnly?: boolean }) =>
      options?.validateOnly ? { code: 'riverbank', status: 'validated' } : { code: 'riverbank', status: needsApproval ? 'awaiting_approval' : 'active' }),
    onboardingNeedsApproval: vi.fn().mockResolvedValue(needsApproval),
    approveOnboarding: vi.fn().mockResolvedValue({ code: 'riverbank', status: 'active' }),
    rejectOnboarding: vi.fn().mockResolvedValue({ code: 'riverbank', status: 'rejected' }),
    cancelOnboarding: vi.fn().mockResolvedValue({ code: 'riverbank', status: 'cancelled' }),
    onboardingOptions: vi.fn().mockResolvedValue({ modules: [], languages: ['en'] }),
  };
  const desk = { regions: vi.fn().mockResolvedValue([]) };
  const app = buildOperatorServer({
    store: store as never, directory: directory as never, approvals: {} as never, desk: desk as never, invitations: {} as never,
    provider: { config: { issuer: 'https://id.example/' } } as never, control: control as never,
  });
  return { app, store, control, directory };
}

const cookie = { cookie: `${SESSION_COOKIE}=t` };
const write = { ...cookie, 'x-csrf-token': 'csrf-1' };
let open: ReturnType<typeof server>['app'] | undefined;
afterEach(async () => { await open?.close(); open = undefined; });
const post = (s: ReturnType<typeof server>, url: string, payload: unknown, headers: Record<string, string> = write) =>
  s.app.inject({ method: 'POST', url, headers, payload: payload as never });

describe('onboarding when a second operator must approve', () => {
  it('records the request and creates nothing, without a reason or a step-up', async () => {
    const s = server(['onboard'], true);
    open = s.app;
    const res = await post(s, '/op/organisations/onboard', { input: INPUT, validateOnly: false });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'awaiting_approval' });
    expect(s.store.consumeStepUp).not.toHaveBeenCalled();
    expect(s.control.onboard).toHaveBeenCalledTimes(1);
    expect(s.control.onboard.mock.calls[0]![2]).toBeUndefined();
  });

  it('checks the input without asking whether approval is needed', async () => {
    const s = server(['onboard'], true);
    open = s.app;
    const res = await post(s, '/op/organisations/onboard', { input: INPUT, validateOnly: true });
    expect(res.statusCode).toBe(200);
    expect(s.control.onboardingNeedsApproval).not.toHaveBeenCalled();
    expect(s.control.onboard).toHaveBeenCalledWith(expect.anything(), INPUT, { validateOnly: true });
  });

  it('tells the screen that approval is required', async () => {
    const s = server(['onboard'], true);
    open = s.app;
    const res = await s.app.inject({ method: 'GET', url: '/op/onboarding/options', headers: cookie });
    expect(res.json()).toMatchObject({ approvalRequired: true });
  });
});

describe('onboarding when only one operator can onboard', () => {
  it('needs a reason, and spends nothing and creates nothing without one', async () => {
    const s = server(['onboard'], false);
    open = s.app;
    const res = await post(s, '/op/organisations/onboard', { input: INPUT, validateOnly: false, reason: '   ', stepUpId: STEP_UP });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.statusCode).toBeLessThan(500);
    expect(res.json()).toMatchObject({ issues: [{ path: 'reason' }] });
    expect(s.store.consumeStepUp).not.toHaveBeenCalled();
    expect(s.control.onboard).not.toHaveBeenCalled();
  });

  it('needs a fresh step-up for the organisation code, and creates nothing without it', async () => {
    const s = server(['onboard'], false);
    open = s.app;
    const missing = await post(s, '/op/organisations/onboard', { input: INPUT, validateOnly: false, reason: 'We are the only operator' });
    expect(missing.statusCode).toBe(403);
    s.store.consumeStepUp.mockResolvedValueOnce(false);
    const spent = await post(s, '/op/organisations/onboard', { input: INPUT, validateOnly: false, reason: 'We are the only operator', stepUpId: STEP_UP });
    expect(spent.statusCode).toBe(403);
    // Only the check ran. Nothing was onboarded.
    expect(s.control.onboard.mock.calls.every((call) => (call[2] as { validateOnly?: boolean } | undefined)?.validateOnly === true)).toBe(true);
  });

  it('checks the input first, so a typo does not spend the step-up', async () => {
    const s = server(['onboard'], false);
    open = s.app;
    s.control.onboard.mockRejectedValueOnce(Object.assign(new Error('The form has problems.'), { code: 'validation_failed' }));
    const res = await post(s, '/op/organisations/onboard', { input: INPUT, validateOnly: false, reason: 'Only operator', stepUpId: STEP_UP });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(s.store.consumeStepUp).not.toHaveBeenCalled();
  });

  it('onboards at once with the reason and a step-up tied to the organisation code', async () => {
    const s = server(['onboard'], false);
    open = s.app;
    const res = await post(s, '/op/organisations/onboard', { input: INPUT, validateOnly: false, reason: ' We are the only operator ', stepUpId: STEP_UP });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'active' });
    expect(s.store.consumeStepUp).toHaveBeenCalledWith(STEP_UP, SESSION, 'onboard', 'riverbank');
    expect(s.control.onboard).toHaveBeenLastCalledWith(expect.anything(), INPUT, { reason: 'We are the only operator', stepUpId: STEP_UP });
  });

  it('tells the screen that approval is not required', async () => {
    const s = server(['onboard'], false);
    open = s.app;
    const res = await s.app.inject({ method: 'GET', url: '/op/onboarding/options', headers: cookie });
    expect(res.json()).toMatchObject({ approvalRequired: false });
  });
});

describe('deciding a request that is waiting', () => {
  const base = `/op/onboarding/${REQUEST}`;

  it('needs the onboard grant and a csrf token for every decision', async () => {
    const noGrant = server(['status'], true);
    open = noGrant.app;
    for (const decision of ['approve', 'reject', 'cancel']) {
      expect((await post(noGrant, `${base}/${decision}`, { stepUpId: STEP_UP, reason: 'No' })).statusCode).toBe(403);
    }
    await noGrant.app.close();
    const noCsrf = server(['onboard'], true);
    open = noCsrf.app;
    for (const decision of ['approve', 'reject', 'cancel']) {
      expect((await post(noCsrf, `${base}/${decision}`, { stepUpId: STEP_UP, reason: 'No' }, cookie)).statusCode).toBeGreaterThanOrEqual(400);
    }
    for (const control of [noGrant.control, noCsrf.control]) {
      expect(control.approveOnboarding).not.toHaveBeenCalled();
      expect(control.rejectOnboarding).not.toHaveBeenCalled();
      expect(control.cancelOnboarding).not.toHaveBeenCalled();
    }
  });

  it('spends an onboard step-up for the code of the request being approved', async () => {
    const s = server(['onboard'], true);
    open = s.app;
    const res = await post(s, `${base}/approve`, { stepUpId: STEP_UP, reason: 'Checked the registration' });
    expect(res.statusCode).toBe(200);
    expect(s.directory.onboardingCode).toHaveBeenCalledWith(REQUEST);
    expect(s.store.consumeStepUp).toHaveBeenCalledWith(STEP_UP, SESSION, 'onboard', 'riverbank');
    expect(s.control.approveOnboarding).toHaveBeenCalledWith(expect.anything(), REQUEST, 'Checked the registration', STEP_UP);
  });

  it('approves nothing without a fresh step-up', async () => {
    const s = server(['onboard'], true);
    open = s.app;
    expect((await post(s, `${base}/approve`, {})).statusCode).toBe(403);
    s.store.consumeStepUp.mockResolvedValueOnce(false);
    expect((await post(s, `${base}/approve`, { stepUpId: STEP_UP })).statusCode).toBe(403);
    expect(s.control.approveOnboarding).not.toHaveBeenCalled();
  });

  it('rejects and withdraws without a step-up', async () => {
    const s = server(['onboard'], true);
    open = s.app;
    expect((await post(s, `${base}/reject`, { reason: 'Registration number does not match' })).statusCode).toBe(200);
    expect(s.control.rejectOnboarding).toHaveBeenCalledWith(expect.anything(), REQUEST, 'Registration number does not match');
    expect((await post(s, `${base}/cancel`, {})).statusCode).toBe(200);
    expect(s.control.cancelOnboarding).toHaveBeenCalledWith(expect.anything(), REQUEST);
    expect(s.store.consumeStepUp).not.toHaveBeenCalled();
  });
});
