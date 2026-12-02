import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../../packages/platform/src/infrastructure/postgres/db.js';
import { ownerCapabilities } from '../../../packages/platform/src/infrastructure/postgres/tenant-directory.js';
import { provisionTenant } from '../../../packages/platform/src/infrastructure/postgres/tenants.js';
import { prepareDeployment } from '../../../packages/platform/src/prepare-deployment.js';
import { openTestDatabase } from '../../support/platform/helpers.js';
import { CloseApprovals } from '../../../apps/onengo-console/server/src/operators/approvals.js';
import { OrganisationDesk } from '../../../apps/onengo-console/server/src/operators/desk.js';
import { OperatorDirectory, type OperatorActor } from '../../../apps/onengo-console/server/src/operators/directory.js';
import { OperatorInvitations } from '../../../apps/onengo-console/server/src/operators/invitations.js';
import { OperatorStore, SecretBox, type Session } from '../../../apps/onengo-console/server/src/operators/security.js';
import { runConsoleTick } from '../../../apps/onengo-console/server/src/operators/tick.js';
import type { OperatorControlPlane } from '../../../packages/platform/src/application/organisations/control-plane.js';

/**
 * The console's SQL against a real PostgreSQL, run as the `ngo_operator` role the deployed console serves as, so a
 * statement the role may not run, a missing column or a broken constraint fails here and not in production.
 */
let db: Database;
let operatorDb: Database;
let dispose: () => Promise<void>;

const ISSUER = 'https://issuer.test';
const ALL = ['onboard', 'status', 'retry', 'suspend', 'reactivate', 'close', 'sign_in', 'operators', 'audit'];

function asOperatorRole(): Database {
  return {
    withTenant: (tenantId, fn, options) => db.withTenant(tenantId, fn, options),
    asSystem: (fn, options) =>
      db.asSystem(async (tx) => {
        await tx.query('set local role ngo_operator');
        return fn(tx);
      }, options),
    unit: (work) => db.unit(work),
    exec: (statement) => db.exec(statement),
    close: async () => undefined,
    migratorTarget: () => db.migratorTarget(),
  };
}

beforeAll(async () => {
  ({ db, dispose } = await openTestDatabase());
  await prepareDeployment(db, { shippedModules: [] });
  operatorDb = asOperatorRole();
}, 60_000);
afterAll(async () => dispose());

const store = () => new OperatorStore(operatorDb, new SecretBox(Buffer.alloc(32, 7)));

/** An operator account with a login and the given actions, signed in, with a session. */
async function signedIn(name: string, subject: string, actions: string[] = ALL): Promise<{ session: Session; actor: OperatorActor }> {
  const id = (await operatorDb.asSystem((tx) => tx.query<{ id: string }>('insert into operator_account(display_name) values($1) returning id', [name])))[0]!.id;
  await operatorDb.asSystem(async (tx) => {
    await tx.query('insert into operator_identity(operator_id, issuer, subject, linked_by) values($1,$2,$3,$1)', [id, ISSUER, subject]);
    for (const action of actions) await tx.query('insert into operator_grant(operator_id, action, granted_by) values($1,$2,$1)', [id, action]);
  });
  const session = await store().createSession({ issuer: ISSUER, subject, display: name, authTime: Math.floor(Date.now() / 1000), amr: ['pwd', 'mfa'], provider: {} });
  if (!session) throw new Error('The test operator could not sign in.');
  return { session, actor: actorOf(session) };
}

const actorOf = (session: Session): OperatorActor => ({
  operatorId: session.operatorId, display: session.display, issuer: session.issuer, subject: session.subject,
  sessionId: session.id, authTime: session.authTime, amr: session.amr, acr: session.acr,
});

const stepUp = (session: Session, action: 'close' | 'suspend' | 'reactivate' | 'operators', target: string): Promise<string> =>
  store().createStepUp(session.id, action, target, Math.floor(Date.now() / 1000), ['pwd', 'mfa']);

async function suspended(key: string): Promise<string> {
  const tenantId = await provisionTenant(db, { key, name: `Org ${key}` });
  const actor = { display: 'Setup', operatorId: null, issuer: null, subject: null, permission: null, authTime: null, assurance: null, amr: null, acr: null, sessionId: null, stepUpId: null };
  await ownerCapabilities(operatorDb).organisations.transition(tenantId, ['active'], 'suspended', actor, 'organisation.suspended', 'test setup');
  return tenantId;
}

describe('close approvals', () => {
  it('needs a second operator who is not the requester, and runs the close only on approval', async () => {
    const ann = await signedIn('Ann', 'ann');
    const bob = await signedIn('Bob', 'bob');
    await suspended('close-me');
    const approvals = new CloseApprovals(operatorDb);
    await expect(approvals.needsApproval()).resolves.toBe(true);

    const asked = await approvals.request(ann.actor, 'close-me', { reason: 'Wound up', exportChoice: 'not_needed' }, await stepUp(ann.session, 'close', 'close-me'));
    expect(asked).toMatchObject({ code: 'close-me', status: 'pending', requestedBy: 'Ann', exportChoice: 'not_needed' });
    expect(asked.impact).toMatchObject({ members: 0, activeApiKeys: 0 });
    await expect(approvals.request(ann.actor, 'close-me', { reason: 'Again', exportChoice: 'not_needed' }, await stepUp(ann.session, 'close', 'close-me'))).rejects.toThrow(/already waiting/);

    const close = vi.fn(async () => undefined);
    await expect(approvals.approve(ann.actor, asked.id, await stepUp(ann.session, 'close', 'close-me'), undefined, close)).rejects.toThrow(/different operator/);
    expect(close).not.toHaveBeenCalled();

    const done = await approvals.approve(bob.actor, asked.id, await stepUp(bob.session, 'close', 'close-me'), 'Agreed', close);
    expect(done).toMatchObject({ status: 'approved', decidedBy: 'Bob', decisionReason: 'Agreed' });
    expect(close).toHaveBeenCalledWith('close-me', expect.stringContaining('Wound up'));
    await expect(approvals.approve(bob.actor, asked.id, await stepUp(bob.session, 'close', 'close-me'), undefined, close)).rejects.toThrow(/already approved/);

    const listed = await approvals.list();
    expect(listed.recent.map((r) => r.code)).toContain('close-me');
    expect(listed.pending.map((r) => r.code)).not.toContain('close-me');
  });

  it('puts a request back to pending when the close itself fails, and lets the requester withdraw or another reject', async () => {
    const ann = await signedIn('Ann Two', 'ann2');
    const bob = await signedIn('Bob Two', 'bob2');
    await suspended('close-fails');
    await suspended('close-reject');
    const approvals = new CloseApprovals(operatorDb);
    const failing = await approvals.request(ann.actor, 'close-fails', { reason: 'Test', exportChoice: 'exported' }, await stepUp(ann.session, 'close', 'close-fails'));
    await expect(approvals.approve(bob.actor, failing.id, await stepUp(bob.session, 'close', 'close-fails'), undefined, async () => { throw new Error('Not closable'); })).rejects.toThrow('Not closable');
    expect((await approvals.list()).pending.find((r) => r.id === failing.id)).toMatchObject({ status: 'pending', decidedBy: null });

    await expect(approvals.cancel(bob.actor, failing.id)).rejects.toThrow(/Only the operator who asked/);
    await expect(approvals.cancel(ann.actor, failing.id)).resolves.toMatchObject({ status: 'cancelled' });

    const second = await approvals.request(ann.actor, 'close-reject', { reason: 'Test', exportChoice: 'declined' }, await stepUp(ann.session, 'close', 'close-reject'));
    await expect(approvals.reject(ann.actor, second.id, 'No')).rejects.toThrow(/Cancel your own/);
    await expect(approvals.reject(bob.actor, second.id, 'Still has members')).resolves.toMatchObject({ status: 'rejected', decisionReason: 'Still has members' });
  });

  it('refuses to ask to close an organisation that is still active', async () => {
    const ann = await signedIn('Ann Three', 'ann3');
    await provisionTenant(db, { key: 'still-active', name: 'Still active' });
    await expect(new CloseApprovals(operatorDb).request(ann.actor, 'still-active', { reason: 'x', exportChoice: 'exported' }, await stepUp(ann.session, 'close', 'still-active')))
      .rejects.toThrow(/Suspend the organisation/);
  });
});

describe('organisation desk', () => {
  it('keeps notes, tags and the organisation at a glance', async () => {
    const ann = await signedIn('Ann Desk', 'ann-desk', ['status', 'audit']);
    const other = await signedIn('Bob Desk', 'bob-desk', ['status']);
    await provisionTenant(db, { key: 'desk-org', name: 'Desk org' });
    const desk = new OrganisationDesk(operatorDb);

    const note = await desk.addNote(ann.actor, 'desk-org', '  Phoned the treasurer.  ');
    await expect(desk.removeNote(other.actor, 'desk-org', note.id)).rejects.toThrow(/no such note of yours/);
    await expect(desk.setTags(ann.actor, 'desk-org', ['Priority', 'pilot ', 'priority'])).resolves.toEqual(['pilot', 'priority']);
    await expect(desk.setTags(ann.actor, 'desk-org', ['bad/tag'])).rejects.toThrow(/lowercase/);

    const insight = await desk.insight('desk-org');
    expect(insight).toMatchObject({ tags: ['pilot', 'priority'], closeRequest: null, administrator: null, impact: { members: 0 } });
    expect(insight.notes).toEqual([expect.objectContaining({ body: 'Phoned the treasurer.', author: 'Ann Desk' })]);
    await desk.removeNote(ann.actor, 'desk-org', note.id);
    expect((await desk.insight('desk-org')).notes).toEqual([]);
    await expect(desk.tagNames()).resolves.toEqual(expect.arrayContaining(['pilot', 'priority']));

    const directory = new OperatorDirectory(operatorDb);
    const filtered = await directory.listOrganisations({ tag: 'pilot' });
    expect(filtered.organisations.map((o) => o.code)).toEqual(['desk-org']);
    expect(filtered.organisations[0]!.tags).toEqual(['pilot', 'priority']);
    expect(filtered.counts.all).toBeGreaterThan(0);
    const activity = await directory.activity({ organisation: 'desk-org', limit: 20 });
    expect(activity.entries.map((e) => e.action)).toEqual(expect.arrayContaining(['organisation.note_added', 'organisation.tags_changed']));
    expect(activity.entries.every((e) => e.organisation === 'desk-org')).toBe(true);
  });

  it('runs a scheduled suspend as the operator who scheduled it, and reports a refusal honestly', async () => {
    const ann = await signedIn('Ann Schedule', 'ann-sched', ['status', 'suspend']);
    await provisionTenant(db, { key: 'sched-ok', name: 'Sched ok' });
    await provisionTenant(db, { key: 'sched-bad', name: 'Sched bad' });
    const desk = new OrganisationDesk(operatorDb);
    const soon = new Date(Date.now() + 120_000).toISOString();

    await expect(desk.schedule(ann.actor, 'sched-ok', { action: 'suspend', runAt: new Date(Date.now() + 1000).toISOString(), reason: 'x' }, await stepUp(ann.session, 'suspend', 'sched-ok'))).rejects.toThrow(/at least a minute/);
    const ok = await desk.schedule(ann.actor, 'sched-ok', { action: 'suspend', runAt: soon, reason: 'Fees unpaid' }, await stepUp(ann.session, 'suspend', 'sched-ok'));
    const bad = await desk.schedule(ann.actor, 'sched-bad', { action: 'suspend', runAt: soon, reason: 'Fees unpaid' }, await stepUp(ann.session, 'suspend', 'sched-bad'));
    expect((await desk.insight('sched-ok')).schedules).toEqual([expect.objectContaining({ id: ok.id, status: 'scheduled', action: 'suspend' })]);

    const control = {
      suspend: vi.fn(async (_principal: unknown, code: string) => { if (code === 'sched-bad') throw new Error('Only an active organisation can be suspended.'); }),
      reactivate: vi.fn(),
    } as unknown as OperatorControlPlane;
    await expect(desk.runDue(control)).resolves.toBe(0); // nothing is due yet

    await operatorDb.asSystem((tx) => tx.query(`update organisation_schedule set run_at = now() - interval '1 second', scheduled_at = now() - interval '2 minutes' where id = any($1::uuid[])`, [[ok.id, bad.id]]));
    await expect(desk.runDue(control)).resolves.toBe(2);
    expect(control.suspend).toHaveBeenCalledWith(expect.objectContaining({ operatorId: ann.session.operatorId, actions: ['suspend'] }), 'sched-ok', 'Fees unpaid (scheduled)', expect.any(String));
    expect((await desk.insight('sched-ok')).schedules[0]).toMatchObject({ status: 'done', failure: null });
    expect((await desk.insight('sched-bad')).schedules[0]).toMatchObject({ status: 'failed', failure: 'Only an active organisation can be suspended.' });
    await expect(desk.runDue(control)).resolves.toBe(0); // a change runs once

    const home = await new OperatorDirectory(operatorDb).home(['status'], ann.session.operatorId);
    expect(home.attention.map((a) => a.kind)).toContain('schedule_failed');
  });

  it('does not run a scheduled change for an operator who no longer holds the action', async () => {
    const ann = await signedIn('Ann Lapsed', 'ann-lapsed', ['status', 'suspend']);
    await provisionTenant(db, { key: 'sched-lapsed', name: 'Sched lapsed' });
    const desk = new OrganisationDesk(operatorDb);
    const row = await desk.schedule(ann.actor, 'sched-lapsed', { action: 'suspend', runAt: new Date(Date.now() + 120_000).toISOString(), reason: 'Later' }, await stepUp(ann.session, 'suspend', 'sched-lapsed'));
    await operatorDb.asSystem(async (tx) => {
      await tx.query(`update operator_grant set revoked_at = now(), revoked_by = operator_id where operator_id = $1 and action = 'suspend'`, [ann.session.operatorId]);
      await tx.query(`update organisation_schedule set run_at = now() - interval '1 second', scheduled_at = now() - interval '2 minutes' where id = $1`, [row.id]);
    });
    const control = { suspend: vi.fn(), reactivate: vi.fn() } as unknown as OperatorControlPlane;
    await desk.runDue(control);
    expect(control.suspend).not.toHaveBeenCalled();
    expect((await desk.insight('sched-lapsed')).schedules[0]).toMatchObject({ status: 'failed', failure: expect.stringMatching(/no longer an active operator/) });
  });

  it('runs due changes and the console retention from the tick, each change once however many runs overlap', async () => {
    const ann = await signedIn('Ann Tick', 'ann-tick', ['status', 'suspend']);
    const desk = new OrganisationDesk(operatorDb);
    const soon = new Date(Date.now() + 120_000).toISOString();
    const ids: string[] = [];
    for (const code of ['tick-a', 'tick-b', 'tick-c']) {
      await provisionTenant(db, { key: code, name: `Org ${code}` });
      ids.push((await desk.schedule(ann.actor, code, { action: 'suspend', runAt: soon, reason: 'Due' }, await stepUp(ann.session, 'suspend', code))).id);
    }
    const stale = 'e'.repeat(64);
    await operatorDb.asSystem(async (tx) => {
      await tx.query(`update organisation_schedule set run_at = now() - interval '1 second', scheduled_at = now() - interval '2 minutes' where id = any($1::uuid[])`, [ids]);
      await tx.query(
        `insert into operator_login_state(id_hash, issuer, nonce_hash, verifier_ciphertext, next_path, created_at, expires_at)
         values($1, $2, $1, 'v', '/', now() - interval '3 days', now() - interval '2 days')`,
        [stale, ISSUER],
      );
    });
    const control = { suspend: vi.fn(async () => undefined), reactivate: vi.fn() } as unknown as OperatorControlPlane;
    const tick = () => runConsoleTick({ desk, control, db: operatorDb });

    const [first, second, interval] = await Promise.all([tick(), tick(), desk.runDue(control)]);
    expect(first.schedules + second.schedules + interval).toBe(3);
    expect(control.suspend).toHaveBeenCalledTimes(3);
    const statuses = await operatorDb.asSystem((tx) => tx.query<{ status: string }>('select status from organisation_schedule where id = any($1::uuid[])', [ids]));
    expect(statuses.map((s) => s.status)).toEqual(['done', 'done', 'done']);
    expect(Number(first.retention.deleted.operator_login_state) + Number(second.retention.deleted.operator_login_state)).toBe(1);
    await expect(operatorDb.asSystem((tx) => tx.query('select 1 from operator_login_state where id_hash = $1', [stale]))).resolves.toEqual([]);
    await expect(tick()).resolves.toMatchObject({ schedules: 0 });
  });
});

describe('operator invitations', () => {
  it('is taken once, by the login whose verified email it names', async () => {
    const admin = await signedIn('Ann Invites', 'ann-invites');
    const invitations = new OperatorInvitations(operatorDb);
    const created = await invitations.create(admin.actor, { email: ' New.Person@Example.org ', displayName: 'New Person', actions: ['status', 'audit'] }, await stepUp(admin.session, 'operators', 'new.person@example.org'));
    expect(created).toMatchObject({ email: 'new.person@example.org', status: 'open', actions: ['status', 'audit'], createdBy: 'Ann Invites' });
    await expect(invitations.create(admin.actor, { email: 'new.person@example.org', displayName: 'Again', actions: ['status'] }, await stepUp(admin.session, 'operators', 'new.person@example.org'))).rejects.toThrow(/open invitation/);

    const at = Math.floor(Date.now() / 1000);
    const identity = { issuer: ISSUER, subject: 'new-subject', display: 'x', authTime: at, amr: ['pwd', 'mfa'], provider: {} };
    await expect(store().createSession(identity)).resolves.toBeUndefined(); // no email, no claim
    await expect(store().createSession({ ...identity, verifiedEmail: 'someone.else@example.org' })).resolves.toBeUndefined();
    const claimed = await store().createSession({ ...identity, verifiedEmail: 'New.Person@example.org' });
    expect(claimed).toMatchObject({ display: 'New Person', actions: expect.arrayContaining(['status', 'audit']) });
    expect(claimed!.actions).toHaveLength(2);
    expect(new Date(claimed!.expiresAt).getTime()).toBeGreaterThan(Date.now());

    expect((await invitations.list()).invitations.find((i) => i.id === created.id)).toMatchObject({ status: 'accepted' });
    await expect(invitations.revoke(admin.actor, created.id, await stepUp(admin.session, 'operators', created.id))).rejects.toThrow(/no open invitation/);
    // The account now exists, so the login signs in as itself and the used invitation cannot make a second account.
    await expect(store().createSession({ ...identity, subject: 'another-subject', verifiedEmail: 'new.person@example.org' })).resolves.toBeUndefined();
  });

  it('can be revoked before it is taken', async () => {
    const admin = await signedIn('Ann Revokes', 'ann-revokes');
    const invitations = new OperatorInvitations(operatorDb);
    const created = await invitations.create(admin.actor, { email: 'revoked@example.org', displayName: 'Revoked', actions: ['status'] }, await stepUp(admin.session, 'operators', 'revoked@example.org'));
    await expect(invitations.revoke(admin.actor, created.id, await stepUp(admin.session, 'operators', created.id))).resolves.toMatchObject({ status: 'revoked' });
    await expect(store().createSession({ issuer: ISSUER, subject: 'revoked-subject', display: 'x', authTime: Math.floor(Date.now() / 1000), amr: ['pwd'], provider: {}, verifiedEmail: 'revoked@example.org' })).resolves.toBeUndefined();
  });
});

describe('lists and home', () => {
  it('pages operators and onboarding requests and counts over every row', async () => {
    const directory = new OperatorDirectory(operatorDb);
    const operators = await directory.list({ limit: 2, offset: 0 });
    expect(operators.operators).toHaveLength(2);
    expect(operators.total).toBeGreaterThan(2);
    expect(operators).toMatchObject({ limit: 2, offset: 0, counts: { active: expect.any(Number) } });
    const next = await directory.list({ limit: 2, offset: 2 });
    expect(next.operators.map((o) => o.id)).not.toEqual(operators.operators.map((o) => o.id));
    expect((await directory.list({ q: 'ann-desk' })).operators.map((o) => o.displayName)).toEqual(['Ann Desk']);

    const requests = await directory.onboardingRequests({ limit: 5 });
    expect(requests).toMatchObject({ limit: 5, offset: 0, counts: { all: expect.any(Number) } });
    const organisations = await directory.listOrganisations({ limit: 3 });
    expect(organisations.organisations.length).toBeLessThanOrEqual(3);
    expect(organisations.total).toBeGreaterThan(3);
    await expect(directory.listOrganisations({ offset: -1 })).rejects.toThrow(/whole number/);
  });

  it('shows what needs an operator, limited to what the viewer may see', async () => {
    const directory = new OperatorDirectory(operatorDb);
    const ann = await signedIn('Ann Home', 'ann-home');
    await suspended('home-close');
    const approvals = new CloseApprovals(operatorDb);
    await approvals.request(ann.actor, 'home-close', { reason: 'Test', exportChoice: 'exported' }, await stepUp(ann.session, 'close', 'home-close'));
    const full = await directory.home(ALL as never, ann.session.operatorId);
    expect(full.approvals).toMatchObject({ mine: 1 });
    expect(full.approvals!.pending).toBeGreaterThanOrEqual(1);
    expect(full.attention.map((a) => a.kind)).toContain('close_pending');
    const lookup = await directory.home(['status'] as never, ann.session.operatorId);
    expect(lookup.approvals).toBeNull();
    expect(lookup.security).toBeNull();
    expect(lookup.attention.map((a) => a.kind)).not.toContain('close_pending');
  });
});
