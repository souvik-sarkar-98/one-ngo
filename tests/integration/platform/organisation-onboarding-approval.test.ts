import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { operatorControlPlane, type OperatorControlPlane } from '../../../packages/platform/src/application/organisations/control-plane.js';
import { verifiedOperatorPrincipal, type OperatorPrincipal } from '../../../packages/platform/src/application/organisations/operator-principal.js';
import { organisationOperations } from '../../../packages/platform/src/composition/organisations.js';
import type { OrganisationLifecycle } from '../../../packages/platform/src/domain/organisations/ports/organisation-directory.js';
import { ownerCapabilities } from '../../../packages/platform/src/infrastructure/postgres/tenant-directory.js';
import { PATHS } from '../../../packages/platform/src/platform.js';
import { createWorld, currentFiscalYear, expectCode, type TestWorld } from '../../support/platform/helpers.js';

let w: TestWorld;
let control: OperatorControlPlane;
let owner: OrganisationLifecycle;

interface Operator { id: string; sessionId: string; principal: OperatorPrincipal }
let asha: Operator;
let bala: Operator;

/** An operator account with a live session. Holding Onboard is a separate step, so a test can change who can approve. */
async function makeOperator(name: string, createdBy?: string): Promise<Operator> {
  const id = randomUUID();
  const sessionId = randomUUID();
  await w.platform.db.asSystem(async (tx) => {
    await tx.query('insert into operator_account (id, display_name, created_by) values ($1, $2, $3)', [id, name, createdBy ?? null]);
    await tx.query(
      `insert into operator_session (id, token_hash, operator_id, issuer, subject, display_snapshot, auth_time, amr, expires_at)
       values ($1, $2, $3, 'https://operators.test/', $4, $5, now(), '{mfa}', now() + interval '1 hour')`,
      [sessionId, randomBytes(32).toString('hex'), id, `sub-${id}`, name],
    );
  });
  const principal = verifiedOperatorPrincipal({
    operatorId: id, issuer: 'https://operators.test/', subject: `sub-${id}`, display: name,
    authTime: new Date(), amr: ['mfa'], assurance: 'mfa', sessionId, actions: ['onboard', 'retry', 'status'],
  });
  return { id, sessionId, principal };
}

const grantOnboard = (operator: Operator, by: Operator) =>
  w.platform.db.asSystem((tx) => tx.query(`insert into operator_grant (operator_id, action, granted_by) values ($1, 'onboard', $2)`, [operator.id, by.id]));

/** A fresh one-use step-up for `onboard`, as the console records it. Inserting it also proves the database accepts that action. */
async function stepUp(operator: Operator, target: string): Promise<string> {
  const id = randomUUID();
  await w.platform.db.asSystem((tx) =>
    tx.query(
      `insert into operator_step_up (id, session_id, action, target, nonce_hash, auth_time, amr, expires_at)
       values ($1, $2, 'onboard', $3, $4, now(), '{mfa}', now() + interval '5 minutes')`,
      [id, operator.sessionId, target, randomBytes(32).toString('hex')],
    ),
  );
  return id;
}

function request(code: string, requestId = `ONB-${code}`) {
  return {
    requestId,
    organisation: {
      code, displayName: 'Lakeview Trust', legalName: 'Lakeview Charitable Trust',
      contact: { email: `office@${code}.org` },
      address: { line1: '12 MG Road', city: 'Bengaluru', state: 'Karnataka', postalCode: '560001', country: 'IN' },
      timezone: 'Asia/Kolkata', defaultLanguage: 'en', region: 'asia-south1', registrations: [],
    },
    administrator: { name: 'Meera Rao', email: `meera@${code}.org` },
    modules: ['members', 'donations'],
    financialYear: { startMonth: 4, current: currentFiscalYear() },
    receiptPrefix: 'LV',
  };
}

async function tenantsWithKey(key: string): Promise<number> {
  const [row] = await w.platform.db.asSystem((tx) => tx.query<{ n: number }>('select count(*)::int as n from tenant where key = $1', [key]));
  return row!.n;
}

const auditActions = async (code: string): Promise<string[]> =>
  (await w.platform.db.asSystem((tx) =>
    tx.query<{ action: string }>(`select action from platform_audit where action like 'onboarding.%' and detail->>'code' = $1 order by id`, [code]),
  )).map((row) => row.action);

beforeAll(async () => {
  w = await createWorld();
  for (const key of ['members', 'donations']) await w.platform.publishShippedModule(key);
  control = operatorControlPlane(organisationOperations(w.platform, PATHS));
  owner = ownerCapabilities(w.platform.db).organisations;
  asha = await makeOperator('Asha Operator');
  bala = await makeOperator('Bala Operator', asha.id);
  await grantOnboard(asha, asha);
});
afterAll(() => w.close());

describe('while only one operator can onboard', () => {
  it('does not ask for approval, because nobody else could give it', async () => {
    expect(await owner.operatorsWith('onboard')).toBe(1);
    expect(await control.onboardingNeedsApproval(asha.principal)).toBe(false);
  });

  it('onboards at once, and keeps the reason and step-up in the audit', async () => {
    const stepUpId = await stepUp(asha, 'soloorg');
    const outcome = await control.onboard(asha.principal, request('soloorg'), { reason: 'I am the only operator', stepUpId });
    expect(outcome).toMatchObject({ status: 'active', step: 'active', approvalExpiresAt: null });
    expect(await tenantsWithKey('soloorg')).toBe(1);
    expect(await auditActions('soloorg')).toContain('onboarding.requested');
    const [audit] = await w.platform.db.asSystem((tx) =>
      tx.query<{ detail: { reason?: string } }>(`select detail from platform_audit where action = 'onboarding.requested' and detail->>'code' = 'soloorg'`),
    );
    expect(audit!.detail.reason).toBe('I am the only operator');
  });
});

describe('once two operators can onboard', () => {
  beforeAll(async () => { await grantOnboard(bala, asha); });

  it('counts the operators who can onboard, and a disabled one does not count', async () => {
    expect(await owner.operatorsWith('onboard')).toBe(2);
    expect(await control.onboardingNeedsApproval(asha.principal)).toBe(true);
  });

  it('records the request and creates nothing until a different operator approves', async () => {
    const outcome = await control.onboard(asha.principal, request('lakeview'));
    expect(outcome).toMatchObject({ requestId: 'ONB-lakeview', code: 'lakeview', status: 'awaiting_approval', organisationId: null });
    expect(new Date(outcome.approvalExpiresAt!).getTime() - Date.now()).toBeGreaterThan(6.9 * 24 * 3_600_000);
    expect(new Date(outcome.approvalExpiresAt!).getTime() - Date.now()).toBeLessThan(7.1 * 24 * 3_600_000);
    expect(await tenantsWithKey('lakeview')).toBe(0);
    const row = await owner.onboarding('ONB-lakeview');
    expect(row).toMatchObject({ state: 'awaiting_approval', requested_by_operator_id: asha.id, approval_decision: null });
    expect(await auditActions('lakeview')).toEqual(['onboarding.approval_requested']);
  });

  it('gives the same answer, and still creates nothing, when the same request is sent again or retried', async () => {
    expect(await control.onboard(asha.principal, request('lakeview'))).toMatchObject({ status: 'awaiting_approval' });
    expect(await control.retry(asha.principal, 'ONB-lakeview')).toMatchObject({ status: 'awaiting_approval' });
    expect(await tenantsWithKey('lakeview')).toBe(0);
    await expectCode(control.onboard(asha.principal, { ...request('lakeview'), receiptPrefix: 'XX' }), 'conflict');
  });

  it('reads as waiting in the status view, with the person who asked', async () => {
    const status = await control.status(bala.principal, { requestId: 'ONB-lakeview' });
    expect(status.organisation).toBeNull();
    expect(status.onboarding).toMatchObject({ code: 'lakeview', state: 'awaiting_approval', requestedById: asha.id, approval: { decision: null } });
  });

  it('keeps the code reserved while the request waits', async () => {
    const err = await expectCode(control.onboard(bala.principal, request('lakeview', 'ONB-lakeview-again')), 'validation_failed');
    expect((err as unknown as { issues: { path: string }[] }).issues.map((issue) => issue.path)).toContain('organisation.code');
  });

  it('does not let the person who asked approve or reject their own request', async () => {
    const stepUpId = await stepUp(asha, 'lakeview');
    const approve = await expectCode(control.approveOnboarding(asha.principal, 'ONB-lakeview', undefined, stepUpId), 'forbidden');
    expect(approve.message).toMatch(/different operator/);
    const reject = await expectCode(control.rejectOnboarding(asha.principal, 'ONB-lakeview', 'Changed my mind'), 'forbidden');
    expect(reject.message).toMatch(/different operator/);
    expect(await tenantsWithKey('lakeview')).toBe(0);
    expect(await owner.onboarding('ONB-lakeview')).toMatchObject({ state: 'awaiting_approval' });
  });

  it('needs a fresh step-up to approve', async () => {
    await expectCode(control.approveOnboarding(bala.principal, 'ONB-lakeview', undefined, undefined), 'forbidden');
    expect(await tenantsWithKey('lakeview')).toBe(0);
  });

  it('refuses to record two people as asking and approving, whatever the code does', async () => {
    await expect(
      w.platform.db.asSystem((tx) =>
        tx.query(
          `update organisation_onboarding set approval_decision = 'approved', decided_at = now(), decided_by_operator_id = requested_by_operator_id
            where request_id = 'ONB-lakeview'`,
        ),
      ),
    ).rejects.toThrow(/organisation_onboarding_second_person/);
  });

  it('creates the organisation, as the approver, when a different operator approves', async () => {
    const stepUpId = await stepUp(bala, 'lakeview');
    const outcome = await control.approveOnboarding(bala.principal, 'ONB-lakeview', 'Registration checked', stepUpId);
    expect(outcome).toMatchObject({ status: 'active', step: 'active', approvalExpiresAt: null });
    expect(outcome.organisationId).toBeTruthy();
    expect(await tenantsWithKey('lakeview')).toBe(1);
    expect(await owner.onboarding('ONB-lakeview')).toMatchObject({
      state: 'active', approval_decision: 'approved', decided_by_operator_id: bala.id, decision_reason: 'Registration checked',
    });
    const actions = await auditActions('lakeview');
    expect(actions[0]).toBe('onboarding.approval_requested');
    expect(actions).toContain('onboarding.approved');
    const status = await control.status(bala.principal, { code: 'lakeview' });
    expect(status.organisation).toMatchObject({ code: 'lakeview', status: 'active' });
    expect(status.onboarding?.approval).toMatchObject({ decision: 'approved', decisionReason: 'Registration checked' });
  });

  it('cannot approve or reject a request that is no longer waiting', async () => {
    const stepUpId = await stepUp(bala, 'lakeview');
    await expectCode(control.approveOnboarding(bala.principal, 'ONB-lakeview', undefined, stepUpId), 'conflict');
    await expectCode(control.rejectOnboarding(bala.principal, 'ONB-lakeview', 'Too late'), 'conflict');
    await expectCode(control.cancelOnboarding(asha.principal, 'ONB-lakeview'), 'conflict');
  });

  it('says there is no such request for an unknown request id', async () => {
    await expectCode(control.rejectOnboarding(bala.principal, 'ONB-nobody', 'No such request'), 'not_found');
  });
});

describe('a request that is rejected', () => {
  beforeAll(async () => { await control.onboard(asha.principal, request('rejectme')); });

  it('needs a reason, and only from a different operator', async () => {
    await expectCode(control.rejectOnboarding(bala.principal, 'ONB-rejectme', '   '), 'validation_failed');
    expect(await owner.onboarding('ONB-rejectme')).toMatchObject({ state: 'awaiting_approval' });
  });

  it('ends the request, creates nothing, and keeps the code reserved and the details on file', async () => {
    const outcome = await control.rejectOnboarding(bala.principal, 'ONB-rejectme', 'The registration number does not match');
    expect(outcome).toMatchObject({ status: 'rejected', organisationId: null });
    expect(await tenantsWithKey('rejectme')).toBe(0);
    const row = await owner.onboarding('ONB-rejectme');
    expect(row).toMatchObject({
      state: 'rejected', approval_decision: 'rejected', decided_by_operator_id: bala.id, decision_reason: 'The registration number does not match',
    });
    expect((row!.input as { organisation: { displayName: string } }).organisation.displayName).toBe('Lakeview Trust');
    expect(await auditActions('rejectme')).toEqual(['onboarding.approval_requested', 'onboarding.rejected']);
    // The code stays reserved, so a corrected request needs a new code.
    await expectCode(control.onboard(asha.principal, request('rejectme', 'ONB-rejectme-2')), 'validation_failed');
  });

  it('can no longer be approved, retried into existence, or withdrawn', async () => {
    await expectCode(control.approveOnboarding(bala.principal, 'ONB-rejectme', undefined, await stepUp(bala, 'rejectme')), 'conflict');
    await expectCode(control.cancelOnboarding(asha.principal, 'ONB-rejectme'), 'conflict');
    expect(await control.retry(bala.principal, 'ONB-rejectme')).toMatchObject({ status: 'rejected' });
    expect(await tenantsWithKey('rejectme')).toBe(0);
  });
});

describe('a request that is withdrawn', () => {
  beforeAll(async () => { await control.onboard(asha.principal, request('withdrawn')); });

  it('can be withdrawn only by the operator who asked', async () => {
    const err = await expectCode(control.cancelOnboarding(bala.principal, 'ONB-withdrawn'), 'forbidden');
    expect(err.message).toMatch(/Only the operator who asked/);
    expect(await owner.onboarding('ONB-withdrawn')).toMatchObject({ state: 'awaiting_approval' });
  });

  it('ends the request without creating anything, and cannot then be approved', async () => {
    expect(await control.cancelOnboarding(asha.principal, 'ONB-withdrawn')).toMatchObject({ status: 'cancelled', organisationId: null });
    expect(await owner.onboarding('ONB-withdrawn')).toMatchObject({ state: 'cancelled', approval_decision: 'cancelled', decided_by_operator_id: asha.id });
    expect(await tenantsWithKey('withdrawn')).toBe(0);
    expect(await auditActions('withdrawn')).toEqual(['onboarding.approval_requested', 'onboarding.cancelled']);
    await expectCode(control.approveOnboarding(bala.principal, 'ONB-withdrawn', undefined, await stepUp(bala, 'withdrawn')), 'conflict');
  });
});

describe('a request nobody decides in time', () => {
  beforeAll(async () => {
    await control.onboard(asha.principal, request('lapsing'));
    await w.platform.db.asSystem((tx) =>
      tx.query(`update organisation_onboarding set approval_expires_at = now() - interval '1 minute' where request_id = 'ONB-lapsing'`),
    );
  });

  it('reads as expired as soon as its time has passed, before anything records it', async () => {
    expect((await control.status(bala.principal, { requestId: 'ONB-lapsing' })).onboarding?.state).toBe('expired');
    expect((await control.retry(bala.principal, 'ONB-lapsing')).status).toBe('expired');
    expect(await owner.onboarding('ONB-lapsing')).toMatchObject({ state: 'awaiting_approval' });
  });

  it('cannot be approved, records that it lapsed, and creates nothing', async () => {
    const err = await expectCode(control.approveOnboarding(bala.principal, 'ONB-lapsing', undefined, await stepUp(bala, 'lapsing')), 'conflict');
    expect(err.message).toMatch(/lapsed/);
    expect(await owner.onboarding('ONB-lapsing')).toMatchObject({ state: 'expired', approval_decision: 'expired' });
    expect(await tenantsWithKey('lapsing')).toBe(0);
    expect(await auditActions('lapsing')).toEqual(['onboarding.approval_requested', 'onboarding.expired']);
    await expectCode(control.onboard(asha.principal, request('lapsing', 'ONB-lapsing-2')), 'validation_failed');
  });
});

describe('when the second operator is disabled', () => {
  it('goes back to onboarding at once, because nobody else could approve', async () => {
    await w.platform.db.asSystem((tx) =>
      tx.query(`update operator_account set status = 'disabled', disabled_at = now(), disabled_by = $2 where id = $1`, [bala.id, asha.id]),
    );
    expect(await owner.operatorsWith('onboard')).toBe(1);
    expect(await control.onboardingNeedsApproval(asha.principal)).toBe(false);
    expect(await control.onboard(asha.principal, request('backtosolo'))).toMatchObject({ status: 'active' });
    expect(await tenantsWithKey('backtosolo')).toBe(1);
  });
});
