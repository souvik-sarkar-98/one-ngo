import { describe, expect, it } from 'vitest';
import {
  MINIMUM_ADMINISTRATORS, OperatorDirectory, refusedLastAdministrator, type OperatorActor,
} from '../../../apps/onengo-console/server/src/operators/directory.js';

const ACTOR: OperatorActor = {
  operatorId: '10000000-0000-4000-8000-000000000001', display: 'Ops', issuer: 'https://id.example/', subject: 'ops-1',
  sessionId: '20000000-0000-4000-8000-000000000002', authTime: '2026-12-01T10:00:00.000Z', amr: ['mfa'],
};
const TARGET = '40000000-0000-4000-8000-000000000004';
const STEP_UP = '30000000-0000-4000-8000-000000000003';

interface Call { sql: string; params: unknown[] }

/** A database that answers by the SQL text and keeps every statement, so a test can see what ran. */
function fakeDirectory(answer: (sql: string, params: unknown[]) => unknown[]) {
  const calls: Call[] = [];
  const tx = {
    query: async (sql: string, params: unknown[] = []) => { calls.push({ sql, params }); return answer(sql, params); },
  };
  const db = { asSystem: <T>(fn: (executor: typeof tx) => Promise<T>) => fn(tx) };
  return { directory: new OperatorDirectory(db as never), calls };
}

const accountRow = (status: 'active' | 'disabled', actions: string[]) => ({
  id: TARGET, display_name: 'Ada', status, created_at: new Date('2026-03-03T00:00:00Z'),
  disabled_at: status === 'disabled' ? new Date('2026-10-02T00:00:00Z') : null,
  disabled_reason: status === 'disabled' ? 'Left' : null, temporary: false, first_signed_in_at: null,
  last_sign_in_at: new Date('2026-12-01T09:40:00Z'), created_by_name: 'Sam', identities: [], actions,
});

describe('last-administrator rule', () => {
  it('needs at least two active holders of Manage operators after the change', () => {
    expect(MINIMUM_ADMINISTRATORS).toBe(2);
    expect(refusedLastAdministrator(1)).toMatch(/At least 2 active operators/);
    expect(refusedLastAdministrator(0)).toBeDefined();
    expect(refusedLastAdministrator(2)).toBeUndefined();
    expect(refusedLastAdministrator(5)).toBeUndefined();
  });

  /** Two active administrators: taking this one away leaves one. */
  const twoAdministrators = (sql: string): unknown[] => {
    if (sql.includes('count(distinct a.id)')) return [{ n: 2 }];
    if (sql.includes("a.id = $1 and a.status = 'active' and g.action = 'operators'")) return [{ n: 1 }];
    if (sql.includes('from operator_account a') && sql.includes('group by a.id')) return [accountRow('active', ['operators'])];
    return [];
  };

  it('refuses to disable one of the last two administrators, and changes nothing', async () => {
    const { directory, calls } = fakeDirectory(twoAdministrators);
    await expect(directory.disable(ACTOR, TARGET, 'Left', STEP_UP)).rejects.toThrow(/At least 2 active operators/);
    expect(calls.some((call) => /^\s*update/i.test(call.sql))).toBe(false);
    expect(calls.some((call) => call.sql.includes('insert into platform_audit'))).toBe(false);
  });

  it('refuses to take Manage operators from one of the last two administrators', async () => {
    const { directory, calls } = fakeDirectory(twoAdministrators);
    await expect(directory.saveGrants(ACTOR, TARGET, ['status'], STEP_UP)).rejects.toThrow(/At least 2 active operators/);
    expect(calls.some((call) => /^\s*update/i.test(call.sql))).toBe(false);
  });

  it('allows the change when a third administrator remains', async () => {
    const answer = (sql: string): unknown[] => (sql.includes('count(distinct a.id)') ? [{ n: 3 }] : twoAdministrators(sql));
    const { directory, calls } = fakeDirectory(answer);
    await directory.saveGrants(ACTOR, TARGET, ['status'], STEP_UP);
    expect(calls.some((call) => call.sql.includes('update operator_grant'))).toBe(true);
    expect(calls.some((call) => call.sql.includes('insert into platform_audit'))).toBe(true);
  });

  it('does not count the change against someone who is not an administrator', async () => {
    const answer = (sql: string): unknown[] => {
      if (sql.includes("a.id = $1 and a.status = 'active' and g.action = 'operators'")) return [{ n: 0 }];
      if (sql.includes('count(distinct a.id)')) return [{ n: 1 }];
      if (sql.includes('group by a.id')) return [accountRow('active', ['status'])];
      return [];
    };
    const { directory, calls } = fakeDirectory(answer);
    await directory.disable(ACTOR, TARGET, 'Left', STEP_UP);
    expect(calls.some((call) => call.sql.includes("set status='disabled'"))).toBe(true);
  });
});

describe('re-enabling an operator', () => {
  it('restores a disabled operator, records the reason and the actions they keep', async () => {
    const answer = (sql: string): unknown[] => sql.includes('group by a.id') ? [accountRow('disabled', ['status', 'onboard'])] : [];
    const { directory, calls } = fakeDirectory(answer);
    await directory.enable(ACTOR, TARGET, '  Back from leave ', STEP_UP);
    const update = calls.find((call) => call.sql.includes("set status='active'"));
    expect(update?.params).toEqual([TARGET]);
    const audit = calls.find((call) => call.sql.includes('insert into platform_audit'));
    expect(audit?.params[3]).toBe('operator.enabled');
    expect(JSON.parse(String(audit?.params[4]))).toEqual({ operatorId: TARGET, reason: 'Back from leave', actions: ['status', 'onboard'] });
    expect(audit?.params[12]).toBe(STEP_UP);
  });

  it('refuses an operator who is not disabled and an empty reason', async () => {
    const answer = (sql: string): unknown[] => sql.includes('group by a.id') ? [accountRow('active', ['status'])] : [];
    const { directory, calls } = fakeDirectory(answer);
    await expect(directory.enable(ACTOR, TARGET, 'Back', STEP_UP)).rejects.toThrow('This operator is not disabled.');
    await expect(directory.enable(ACTOR, TARGET, '   ', STEP_UP)).rejects.toThrow('A reason is required.');
    expect(calls.some((call) => call.sql.includes("set status='active'"))).toBe(false);
  });
});

describe('ending operator sessions', () => {
  const answer = (sql: string): unknown[] => sql.includes('group by a.id') ? [accountRow('active', ['status'])] : [];

  it('ends every open session of another operator and audits it', async () => {
    const { directory, calls } = fakeDirectory(answer);
    await directory.endSessions(ACTOR, TARGET, undefined, STEP_UP);
    const revoke = calls.find((call) => call.sql.includes('update operator_session'));
    expect(revoke?.params).toEqual([TARGET, null]);
    expect(JSON.parse(String(calls.find((call) => call.sql.includes('insert into platform_audit'))?.params[4]))).toEqual({ operatorId: TARGET, sessionId: 'all' });
  });

  it('ends one named session', async () => {
    const { directory, calls } = fakeDirectory(answer);
    const session = '50000000-0000-4000-8000-000000000005';
    await directory.endSessions(ACTOR, TARGET, session, STEP_UP);
    expect(calls.find((call) => call.sql.includes('update operator_session'))?.params).toEqual([TARGET, session]);
  });

  it('sends a person to Sign out for their own sessions', async () => {
    const { directory, calls } = fakeDirectory(answer);
    await expect(directory.endSessions(ACTOR, ACTOR.operatorId, undefined, STEP_UP)).rejects.toThrow(/Sign out/);
    expect(calls).toHaveLength(0);
  });
});

describe('activity filters and paging', () => {
  const rows = (sql: string): unknown[] => sql.includes('count(*)::int') ? [{ n: 312 }] : [];

  it('keeps operator actions apart from security entries and passes every filter', async () => {
    const { directory, calls } = fakeDirectory(rows);
    const result = await directory.activity({
      q: 'iyer', action: 'organisation.suspended', organisation: ' Riverbank ', operator: TARGET.toUpperCase(),
      from: '2026-11-01', to: '2026-12-01', limit: 25, offset: 50,
    });
    expect(result).toEqual({ entries: [], total: 312 });
    const page = calls.find((call) => call.sql.includes('limit $9 offset $10'))!;
    expect(page.params[0]).toBe('organisation.suspended');
    expect(page.params[1]).toBe('%iyer%');
    expect(page.params[4]).toBe('riverbank');
    expect(page.params[5]).toBe(TARGET);
    expect(page.params[6]).toBe(false);
    expect(page.params[7]).toBe('security.');
    expect(page.params.slice(8)).toEqual([25, 50]);
  });

  it('lists only security entries when asked', async () => {
    const { directory, calls } = fakeDirectory(rows);
    await directory.activity({ kind: 'security', limit: 50 });
    expect(calls[0]!.params[6]).toBe(true);
  });

  it('refuses a bad offset, operator id or over-long filter', async () => {
    const { directory } = fakeDirectory(rows);
    await expect(directory.activity({ limit: 50, offset: -1 })).rejects.toThrow('The offset is not a whole number.');
    await expect(directory.activity({ limit: 50, offset: 1.5 })).rejects.toThrow('The offset is not a whole number.');
    await expect(directory.activity({ limit: 50, operator: 'not-a-uuid' })).rejects.toThrow('The operator id is not a UUID.');
    await expect(directory.activity({ limit: 50, organisation: 'x'.repeat(101) })).rejects.toThrow('at most 100');
  });

  const entry = (id: string) => ({
    id, at: new Date('2026-12-01T09:12:00Z'), operator: 'A. Rao', action: 'organisation.suspended', permission: 'suspend',
    request_id: null, organisation: 'greenfield', issuer: null, subject: null, detail: { reason: 'Unpaid' },
  });

  it('says in the last line when the csv holds fewer entries than match', async () => {
    const answer = (sql: string): unknown[] => sql.includes('count(*)::int') ? [{ n: 6480 }] : [entry('1'), entry('2')];
    const { directory } = fakeDirectory(answer);
    const csv = await directory.activityCsv({ limit: 5000 });
    const lines = csv.split('\n');
    expect(lines[0]).toBe('at,operator,action,permission,organisation,requestId,issuer,subject,detail');
    expect(lines).toHaveLength(4);
    expect(lines[1]).toContain('"greenfield"');
    expect(lines.at(-1)).toBe('# Truncated: the newest 2 of 6480 matching entries. Times are UTC.');
  });

  it('marks a complete csv as complete', async () => {
    const answer = (sql: string): unknown[] => sql.includes('count(*)::int') ? [{ n: 1 }] : [entry('1')];
    const { directory } = fakeDirectory(answer);
    expect((await directory.activityCsv({ limit: 5000 })).split('\n').at(-1)).toBe('# Times are UTC.');
  });

  it('asks for at most 5,000 rows however large the limit', async () => {
    const { directory, calls } = fakeDirectory(rows);
    await directory.activityCsv({ limit: 999_999 });
    expect(calls.find((call) => call.sql.includes('limit $9'))!.params.slice(8)).toEqual([5000, 0]);
  });
});

describe('Home', () => {
  const failed = { request_id: 'onboard-1', organisation_code: 'riverbank', step: 'invitation', failure_message: 'Email could not be delivered', updated_at: new Date('2026-11-29T00:00:00Z') };
  const answer = (sql: string): unknown[] => {
    if (sql.includes('group by status')) return [{ status: 'active', n: 42 }, { status: 'suspended', n: 3 }, { status: 'closed', n: 5 }];
    if (sql.includes("state = 'provisioning_failed'")) return [failed];
    if (sql.includes("t.status = 'suspended'")) return [{ key: 'hopeful-hands', status_changed_at: new Date('2026-10-21T00:00:00Z'), reason: 'Unpaid subscription' }];
    if (sql.includes('where temporary')) return [{ id: TARGET, display_name: 'J. Das', created_at: new Date('2026-11-20T00:00:00Z') }];
    if (sql.includes('platform_audit where action = $1')) return [{ n: 3 }];
    return [];
  };

  it('shows every section to an operator who holds the actions behind them', async () => {
    const { directory } = fakeDirectory(answer);
    const home = await directory.home(['status', 'operators', 'audit']);
    expect(home.organisations).toEqual({ active: 42, suspended: 3, closed: 5, failed: 1 });
    expect(home.security).toEqual({ refusedSignIns: 3, days: 7 });
    expect(home.attention.map((item) => item.kind)).toEqual(['onboarding_failed', 'suspended_long', 'temporary_unused']);
    expect(home.attention[0]).toMatchObject({ code: 'riverbank', requestId: 'onboard-1', detail: 'Email could not be delivered' });
    expect(home.attention[1]).toMatchObject({ code: 'hopeful-hands', detail: 'Reason: Unpaid subscription' });
    expect(home.attention[2]).toMatchObject({ operatorId: TARGET });
  });

  it('lists a new organisation that is waiting for approval, and tells the person who asked that someone else must decide', async () => {
    const waiting = (by: string | null) => ({
      request_id: 'onboard-9', organisation_code: 'lakeview', requested_by: 'A. Rao', requested_by_operator_id: by, created_at: new Date('2026-12-01T08:00:00Z'),
    });
    const withWaiting = (by: string | null) => (sql: string): unknown[] => sql.includes("state = 'awaiting_approval'") ? [waiting(by)] : [];
    const other = fakeDirectory(withWaiting(TARGET));
    const approver = await other.directory.home(['onboard'], ACTOR.operatorId);
    expect(approver.attention).toHaveLength(1);
    expect(approver.attention[0]).toMatchObject({ kind: 'onboarding_pending', code: 'lakeview', requestId: 'onboard-9', detail: 'Requested by A. Rao. You can approve or reject it.' });
    const mine = fakeDirectory(withWaiting(ACTOR.operatorId));
    expect((await mine.directory.home(['onboard'], ACTOR.operatorId)).attention[0]!.detail).toBe('You asked for it. A different operator has to approve it.');
    const without = fakeDirectory(withWaiting(TARGET));
    expect((await without.directory.home(['status'], ACTOR.operatorId)).attention).toEqual([]);
    expect(without.calls.some((call) => call.sql.includes("state = 'awaiting_approval'"))).toBe(false);
  });

  it('leaves out what the operator may not read, without running those queries', async () => {
    const { directory, calls } = fakeDirectory(answer);
    const home = await directory.home(['audit']);
    expect(home).toEqual({ organisations: null, attention: [], security: { refusedSignIns: 3, days: 7 }, approvals: null });
    expect(calls.some((call) => call.sql.includes('from tenant') || call.sql.includes('organisation_onboarding') || call.sql.includes('where temporary'))).toBe(false);
  });

  it('shows nothing to an operator with no actions', async () => {
    const { directory, calls } = fakeDirectory(answer);
    expect(await directory.home([])).toEqual({ organisations: null, attention: [], security: null, approvals: null });
    expect(calls).toHaveLength(0);
  });
});

describe('onboarding requests', () => {
  const row = {
    request_id: 'onboard-1', organisation_code: 'riverbank', display_name: 'Riverbank Welfare', state: 'provisioning_failed', step: 'invitation',
    invitation: 'failed', failure_message: 'Email could not be delivered', requested_by: 'A. Rao', requested_by_operator_id: TARGET,
    approval_expires_at: null, created_at: new Date('2026-11-30T00:00:00Z'),
  };
  const answer = (sql: string): unknown[] => sql.includes('group by 1')
    ? [
        { state: 'awaiting_approval', n: 2 }, { state: 'provisioning', n: 1 }, { state: 'provisioning_failed', n: 2 }, { state: 'active', n: 6 },
        { state: 'rejected', n: 1 }, { state: 'cancelled', n: 1 }, { state: 'expired', n: 3 },
      ]
    : [row];

  it('lists requests with the counts for every group', async () => {
    const { directory, calls } = fakeDirectory(answer);
    const result = await directory.onboardingRequests({ state: 'failed', q: 'river' });
    expect(result.counts).toEqual({ all: 16, awaitingApproval: 2, inProgress: 1, failed: 2, completed: 6, ended: 5 });
    expect(result.requests[0]).toMatchObject({ requestId: 'onboard-1', code: 'riverbank', displayName: 'Riverbank Welfare', invitation: 'failed', requestedById: TARGET, approvalExpiresAt: null });
    expect(calls[0]!.params).toEqual([['provisioning_failed'], '%river%', 50, 0]);
  });

  it('reads a lapsed request as expired even before anything recorded it, and groups the ended ones', async () => {
    const { directory, calls } = fakeDirectory(answer);
    await directory.onboardingRequests({ state: 'ended' });
    expect(calls[0]!.params[0]).toEqual(['rejected', 'cancelled', 'expired']);
    expect(calls[0]!.sql).toContain(`when state = 'awaiting_approval' and approval_expires_at <= now() then 'expired'`);
    await directory.onboardingRequests({ state: 'awaiting_approval' });
    // Each request runs three statements: the page, the total and the counts.
    expect(calls[3]!.params[0]).toEqual(['awaiting_approval']);
  });

  it('shows when a request that is still waiting lapses, and nothing for any other', async () => {
    const waiting = { ...row, state: 'awaiting_approval', approval_expires_at: new Date('2026-12-07T00:00:00Z') };
    const { directory } = fakeDirectory((sql) => sql.includes('group by 1') ? [] : [waiting, { ...row, request_id: 'onboard-2', state: 'expired', approval_expires_at: new Date('2026-12-01T00:00:00Z') }]);
    const result = await directory.onboardingRequests({});
    expect(result.requests.map((request) => request.approvalExpiresAt)).toEqual(['2026-12-07T00:00:00.000Z', null]);
  });

  it('finds the organisation code a request is for, so an approval can be tied to that code', async () => {
    const { directory } = fakeDirectory(() => [{ organisation_code: 'riverbank' }]);
    expect(await directory.onboardingCode('onboard-1')).toBe('riverbank');
    const none = fakeDirectory(() => []);
    await expect(none.directory.onboardingCode('missing')).rejects.toThrow('There is no such onboarding request.');
  });

  it('asks for every state when no group is chosen and refuses an unknown group', async () => {
    const { directory, calls } = fakeDirectory(answer);
    await directory.onboardingRequests({});
    expect(calls[0]!.params).toEqual([null, null, 50, 0]);
    await expect(directory.onboardingRequests({ state: 'provisioning_failed' })).rejects.toThrow('The state filter is not recognised.');
    await expect(directory.onboardingRequests({ state: 'awaiting' })).rejects.toThrow('The state filter is not recognised.');
  });
});

describe('security events', () => {
  it('keeps an entry whose action starts with security. and whose detail carries no subject', async () => {
    const { directory, calls } = fakeDirectory(() => []);
    await directory.recordSecurityEvent({ action: 'sign_in_refused', detail: { reason: 'unknown', subject: '9a1f03bc9a1f03bc' } });
    expect(calls[0]!.params[0]).toBe('Console sign-in');
    expect(calls[0]!.params[1]).toBe('security.sign_in_refused');
    expect(JSON.parse(String(calls[0]!.params[2]))).toEqual({ reason: 'unknown', subject: '9a1f03bc9a1f03bc' });
  });
});
