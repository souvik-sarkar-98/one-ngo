import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ONBOARDING_STEPS, OrganisationOnboardingService } from '../../../packages/platform/src/application/organisations/onboarding-service.js';
import { buildServer } from '@onengo/server/http/server.js';
import { wireSequences } from '../../../packages/platform/src/composition/infrastructure.js';
import { postgresOnboardingStore } from '../../../packages/platform/src/infrastructure/postgres/stores/onboarding-store.js';
import type { OrganisationLifecycle } from '../../../packages/platform/src/domain/organisations/ports/organisation-directory.js';
import { ownerCapabilities } from '../../../packages/platform/src/infrastructure/postgres/tenant-directory.js';
import { MemoryLogger } from '@onengo/kernel/observability';
import { transactions } from '../../../packages/platform/src/infrastructure/postgres/tx.js';
import { loadModulePackage } from '../../../packages/platform/src/runtime/definitions/package-loader.js';
import type { OrganisationOperations } from '../../../packages/platform/src/application/organisations/control-plane.js';
import { organisationOperations } from '../../../packages/platform/src/composition/organisations.js';
import { createPlatform, MODULES_DIR, PATHS } from '../../../packages/platform/src/platform.js';
import { admin, createWorld, currentFiscalYear, expectCode, type TestWorld } from '../../support/platform/helpers.js';
import { PLATFORM_ROOT } from '../../support/paths.js';

const OPERATOR = 'ops@onengo.test';
const root = PLATFORM_ROOT;

let w: TestWorld;
let ops: OrganisationOperations;
let owner: OrganisationLifecycle;

beforeAll(async () => {
  w = await createWorld();
  for (const key of ['members', 'donations']) await w.platform.publishShippedModule(key);
  ops = organisationOperations(w.platform, PATHS);
  owner = ownerCapabilities(w.platform.db).organisations;
});
afterAll(() => w.close());

function request(code: string, over: Record<string, unknown> = {}) {
  return {
    requestId: `ONB-${code}`,
    organisation: {
      code,
      displayName: 'Helping Hands',
      legalName: 'Helping Hands Charitable Trust',
      contact: { email: 'Office@HelpingHands.org', phone: '+91 80 4000 1234', website: 'https://helpinghands.org' },
      address: { line1: '12 MG Road', city: 'Bengaluru', state: 'Karnataka', postalCode: '560001', country: 'in' },
      timezone: 'Asia/Kolkata',
      defaultLanguage: 'en',
      region: 'asia-south1',
      registrations: [
        { type: '80G', number: 'aaatc1234f/80g/2024', issuingAuthority: 'Income Tax Department', issuedOn: '2024-04-01' },
        { type: '12a', number: 'AAATC1234FE20214' },
      ],
    },
    administrator: { name: 'Meera Rao', email: `meera@${code}.org` },
    modules: ['members', 'donations'],
    financialYear: { startMonth: 4, current: currentFiscalYear() },
    receiptPrefix: 'HH',
    ...over,
  };
}

const withOrganisation = (base: ReturnType<typeof request>, changes: Record<string, unknown>) => ({ ...base, organisation: { ...base.organisation, ...changes } });

/** The ledger accounts the modules' own manifests set up, which are the accounts provisioning must create. */
async function moduleAccounts(modules: string[]): Promise<string[]> {
  const manifests = await Promise.all(modules.map(async (key) => (await loadModulePackage(join(PATHS.modules, key), w.platform.schemas)).manifest));
  return [...new Set(manifests.flatMap((m) => (m.setup?.accounts ?? []).map((a) => a.code)))].sort();
}

async function tenantsWithKey(key: string): Promise<number> {
  const [row] = await w.platform.db.asSystem((tx) => tx.query<{ n: number }>(`select count(*)::int as n from tenant where key = $1`, [key]));
  return row!.n;
}

/** Nothing is emailed when an organisation is onboarded, so this finds any invitation mail that was sent anyway. */
const inviteTokenFor = (email: string) => {
  const mail = [...w.mail.sent].reverse().find((m) => m.to === email && /invited/.test(m.subject));
  return mail ? new URL(/https:\S+/.exec(mail.text ?? '')![0]).searchParams.get('token')! : undefined;
};

/** The one-use token inside the set-password link an operator makes for a request's first administrator. */
const linkToken = async (requestId: string): Promise<string> =>
  new URL(`https://app.example${(await ops.onboarding.issueAdministratorLink(OPERATOR, requestId)).path}`).searchParams.get('token')!;

/** A service whose steps can be interrupted right after one is recorded. */
function interruptedAfter(step: string, crash: 'fail' | 'stop') {
  const wrapped: OrganisationLifecycle = { ...owner };
  let armed = true;
  const interrupt = () => {
    if (armed) {
      armed = false;
      throw new Error('interrupted');
    }
  };
  wrapped.recordStep = async (...args) => {
    await owner.recordStep(...args);
    if (args[2] === step) interrupt();
  };
  wrapped.createTenant = async (...args) => {
    const id = await owner.createTenant(...args);
    if (step === 'tenant') interrupt();
    return id;
  };
  // A stopped process records nothing: the request stays in `provisioning`.
  if (crash === 'stop') wrapped.recordFailure = async () => undefined;
  const modules = async (key: string) => (key === 'donations' || key === 'members' ? (await loadModulePackage(join(MODULES_DIR, key), w.platform.schemas)).manifest : undefined);
  return new OrganisationOnboardingService(transactions(w.platform.db), postgresOnboardingStore(wireSequences()), wrapped, w.platform.definitions, w.platform.identity, w.platform.ledger, modules, new MemoryLogger());
}

describe('onboarding input', () => {
  it('reports every problem by field before anything is written', async () => {
    const bad = {
      ...request('Asha'),
      password: 'Secret-123456',
      organisation: {
        ...request('x').organisation,
        code: 'asha',
        legalName: '',
        timezone: 'Mars/Olympus',
        defaultLanguage: 'xx',
        contact: { email: 'not-an-email' },
        registrations: [
          { type: '80g', number: 'A1', issuedOn: '2024-02-30' },
          { type: '80g', number: 'b2', issuedOn: '2024-04-01', expiresOn: '2023-04-01' },
          { type: '12a', number: 'X9' },
          { type: '12A', number: 'x9' },
        ],
      },
      modules: ['members', 'payroll', '../etc'],
      financialYear: { startMonth: 4, current: '2026' },
      receiptPrefix: 'HH/26',
    };
    const err = await expectCode(ops.onboarding.onboard(OPERATOR, bad), 'validation_failed');
    const paths = (err as unknown as { issues: { path: string }[] }).issues.map((i) => i.path).sort();
    expect(paths).toEqual(
      [
        'financialYear.current',
        'modules[1]',
        'modules[2]',
        'organisation.code',
        'organisation.contact.email',
        'organisation.defaultLanguage',
        'organisation.legalName',
        'organisation.registrations[0].issuedOn',
        'organisation.registrations[1].expiresOn',
        'organisation.registrations[3].number',
        'organisation.timezone',
        'password',
        'receiptPrefix',
      ].sort(),
    );
    expect(JSON.stringify(err)).not.toMatch(/X9|B2|A1/i);
    expect(await tenantsWithKey('asha')).toBe(1);
  });

  it('refuses reserved and malformed codes, and a receipt prefix without receipts', async () => {
    for (const code of ['api', 'a', '9lives', 'double--dash', 'trailing-', 'Has Space']) {
      const err = await expectCode(ops.onboarding.validate(request(code)), 'validation_failed');
      expect((err as unknown as { issues: { path: string }[] }).issues.map((i) => i.path)).toContain('organisation.code');
    }
    const err = await expectCode(ops.onboarding.validate(request('no-receipts', { modules: [] })), 'validation_failed');
    expect((err as unknown as { issues: { path: string }[] }).issues.map((i) => i.path)).toEqual(['receiptPrefix']);
  });

  it('checks without writing in validation-only mode', async () => {
    const outcome = await ops.onboarding.onboard(OPERATOR, request('validonly'), { validateOnly: true });
    expect(outcome).toMatchObject({ status: 'valid', code: 'validonly', organisationId: null });
    expect(await tenantsWithKey('validonly')).toBe(0);
    expect(await owner.onboarding('ONB-validonly')).toBeUndefined();
  });

  it('needs an operator identity', async () => {
    await expectCode(ops.onboarding.onboard('', request('nooperator')), 'validation_failed');
    await expectCode(ops.lifecycle.suspend(' ', 'asha', 'x'), 'validation_failed');
  });
});

describe('provisioning', () => {
  const input = request('helpinghands');
  let tenantId = '';

  it('creates one active organisation with its profile, modules, financial year and administrator', async () => {
    const outcome = await ops.onboarding.onboard(OPERATOR, input);
    expect(outcome).toMatchObject({ requestId: 'ONB-helpinghands', code: 'helpinghands', status: 'active', step: 'active', invitation: 'pending', failure: null });
    tenantId = outcome.organisationId!;
    const ctx = w.as(tenantId);
    const view = await w.platform.organisation.view(ctx);
    expect(view).toMatchObject({
      code: 'helpinghands',
      displayName: 'Helping Hands',
      legalName: 'Helping Hands Charitable Trust',
      contact: { email: 'office@helpinghands.org', phone: '+91 80 4000 1234', website: 'https://helpinghands.org' },
      address: { line1: '12 MG Road', city: 'Bengaluru', state: 'Karnataka', postalCode: '560001', country: 'IN' },
      timezone: 'Asia/Kolkata',
    });
    expect(view.registrations.map((r) => [r.type, r.number, r.issuedOn])).toEqual([
      ['12a', 'AAATC1234FE20214', null],
      ['80g', 'AAATC1234F/80G/2024', '2024-04-01'],
    ]);
    const facts = await w.platform.db.withTenant(tenantId, async (tx) => ({
      modules: await tx.query<{ module_key: string }>(`select module_key from tenant_module where enabled order by module_key`),
      roles: (await tx.query<{ key: string }>(`select key from role order by key`)).map((r) => r.key),
      accounts: (await tx.query<{ code: string }>(`select code from ledger_account order by code`)).map((r) => r.code),
      series: await tx.query<{ key: string; prefix: string }>(`select key, prefix from receipt_series`),
      years: await tx.query<{ key: string; status: string; starts_on: string }>(`select key, status, starts_on::text from fiscal_period`),
      startMonth: await tx.query<{ value: unknown }>(`select value from tenant_setting where key = 'finance.financialYearStartMonth'`),
      definitions: await tx.query<{ n: number }>(`select count(*)::int as n from definition where tenant_id = app_tenant() and module_key = 'donations' and status = 'published'`),
    }));
    expect(facts.modules).toEqual([{ module_key: 'donations' }, { module_key: 'members' }]);
    expect(facts.roles).toEqual(['admin', 'finance', 'membership-manager', 'membership-viewer', 'viewer']);
    const accounts = await moduleAccounts(input.modules);
    expect(accounts).not.toEqual([]);
    expect([...facts.accounts].sort()).toEqual(accounts);
    expect([...facts.series].sort((a, b) => a.key.localeCompare(b.key))).toEqual([{ key: 'donation-receipt', prefix: 'HH' }, { key: 'membership-receipt', prefix: 'HH' }]);
    expect(facts.years).toEqual([{ key: currentFiscalYear(), status: 'open', starts_on: `${currentFiscalYear().slice(0, 4)}-04-01` }]);
    expect(facts.startMonth).toEqual([{ value: 4 }]);
    expect(facts.definitions[0]!.n).toBeGreaterThan(5);
    const members = await w.platform.people.list(ctx);
    expect(members.items.map((m) => [m.email, m.displayName, m.roles, m.status])).toEqual([['meera@helpinghands.org', 'Meera Rao', ['admin'], 'invited']]);
  });

  it('sends no email, and the operator’s link lets the administrator choose a password and sign in to the new organisation', async () => {
    expect(w.mail.sent.filter((m) => m.to === 'meera@helpinghands.org')).toHaveLength(0);
    const made = await ops.onboarding.issueAdministratorLink(OPERATOR, 'ONB-helpinghands');
    expect(made).toMatchObject({ administrator: { name: 'Meera Rao', email: 'meera@helpinghands.org' }, expiresInMinutes: 7 * 24 * 60 });
    const link = new URL(`https://app.example${made.path}`);
    expect(link.pathname).toBe('/reset-password');
    expect(link.searchParams.get('org')).toBe('helpinghands');
    expect(link.searchParams.get('kind')).toBe('invite');
    // A newer link stops the earlier one working.
    const older = link.searchParams.get('token')!;
    const token = await linkToken('ONB-helpinghands');
    await expect(w.platform.identity.passwordTokenUsable(older)).resolves.toBe(false);
    await expect(w.platform.identity.passwordTokenUsable(token)).resolves.toBe(true);
    expect((await ops.lifecycle.status({ code: 'helpinghands' })).onboarding).toMatchObject({ invitation: 'sent' });
    await expect(w.platform.identity.completePasswordToken({ token, password: 'A long new passphrase 42' })).resolves.toEqual({ tenantKey: 'helpinghands' });
    // Once the administrator has a password, a link would be a way to take the account over.
    await expectCode(ops.onboarding.issueAdministratorLink(OPERATOR, 'ONB-helpinghands'), 'conflict');
    await expectCode(ops.onboarding.issueAdministratorLink(OPERATOR, 'ONB-no-such-request'), 'not_found');
    expect(w.mail.sent.filter((m) => m.to === 'meera@helpinghands.org')).toHaveLength(0);
    const pair = await w.platform.identity.loginWithPassword({ tenantKey: 'helpinghands', email: 'meera@helpinghands.org', password: 'A long new passphrase 42' });
    expect(pair.tenantId).toBe(tenantId);
  });

  it('returns the same organisation when the same request runs again, and refuses changed contents', async () => {
    const sent = w.mail.sent.length;
    const again = await ops.onboarding.onboard(OPERATOR, input);
    expect(again).toMatchObject({ organisationId: tenantId, status: 'active', invitation: 'sent' }); // the link was made above
    expect(await tenantsWithKey('helpinghands')).toBe(1);
    expect(w.mail.sent.length).toBe(sent);
    await expectCode(ops.onboarding.onboard(OPERATOR, withOrganisation(input, { displayName: 'Other Hands' })), 'conflict');
  });

  it('refuses the same code in another request', async () => {
    const err = await expectCode(ops.onboarding.onboard(OPERATOR, { ...input, requestId: 'ONB-other' }), 'validation_failed');
    expect((err as unknown as { issues: { path: string }[] }).issues).toEqual([{ path: 'organisation.code', message: expect.stringMatching(/already uses this code/) }]);
  });

  it('keeps only what later steps need in the stored request', async () => {
    const stored = (await owner.onboarding('ONB-helpinghands'))!.input as { organisation: { registrations: unknown[]; contact: { email: unknown } } };
    expect(stored.organisation.registrations).toEqual([]);
    expect(stored.organisation.contact.email).toBeNull();
    expect(JSON.stringify(stored)).not.toContain('AAATC1234F');
  });

  it('opens a calendar financial year for an organisation whose year starts in January', async () => {
    const year = String(new Date().getUTCFullYear());
    const outcome = await ops.onboarding.onboard(OPERATOR, request('calendar-year', { financialYear: { startMonth: 1, current: year }, modules: [], receiptPrefix: null }));
    expect(outcome.status).toBe('active');
    const years = await w.platform.db.withTenant(outcome.organisationId!, (tx) => tx.query<{ key: string; starts_on: string }>(`select key, starts_on::text from fiscal_period`));
    expect(years).toEqual([{ key: year, starts_on: `${year}-01-01` }]);
    const settings = await w.platform.administration.settings(w.as(outcome.organisationId!));
    expect(settings).toMatchObject({ financialYearStartMonth: 1, financialYearFixed: true, code: 'calendar-year', legalName: 'Helping Hands Charitable Trust' });
  });
});

describe('resuming interrupted provisioning', () => {
  const steps = ONBOARDING_STEPS.filter((s) => s !== 'requested' && s !== 'active');

  it.each(steps.map((s, i) => [s, i]))('after %s, whether the run failed or the process stopped', async (step, i) => {
    for (const crash of ['fail', 'stop'] as const) {
      const code = `resume-${i}-${crash}`;
      const input = request(code, { modules: ['members', 'donations'] });
      const first = await interruptedAfter(step, crash).onboard(OPERATOR, input);
      expect(first.status, `${step} ${crash}`).not.toBe('active');
      expect(await w.platform.identity.loginWithPassword({ tenantKey: code, email: `meera@${code}.org`, password: 'x' }).catch((e: Error) => e.name)).toBe('AuthError');
      if (crash === 'fail') expect(first.failure).toEqual({ code: 'internal', message: expect.stringMatching(/Retry the request/) });
      const second = crash === 'fail' ? await ops.onboarding.retry(OPERATOR, input.requestId) : await ops.onboarding.onboard(OPERATOR, input);
      expect(second, `${step} ${crash}`).toMatchObject({ status: 'active', step: 'active', invitation: 'pending', failure: null });
      expect(await tenantsWithKey(code)).toBe(1);
      const members = await w.platform.db.withTenant(second.organisationId!, (tx) => tx.query<{ n: number }>(`select count(*)::int as n from tenant_member`));
      expect(members[0]!.n).toBe(1);
      const profiles = await w.platform.db.withTenant(second.organisationId!, (tx) => tx.query<{ n: number }>(`select count(*)::int as n from record where type_key = 'person'`));
      expect(profiles[0]!.n).toBe(0);
    }
  });
});

describe('the primary administrator', () => {
  it('reuses an existing account, adding it only to the new organisation', async () => {
    const { userId } = await w.platform.people.add(w.as(w.ngoA), { email: 'ravi@shared.org', displayName: 'Ravi Kumar', roles: ['finance'] });
    await w.platform.identity.setPassword(userId, 'Ravi has a long passphrase 7');
    const outcome = await ops.onboarding.onboard(OPERATOR, request('second-home', { administrator: { name: 'Someone Else', email: 'RAVI@shared.org' } }));
    expect(outcome.status).toBe('active');
    const there = await w.platform.people.list(w.as(outcome.organisationId!));
    expect(there.items.map((m) => [m.userId, m.displayName, m.roles])).toEqual([[userId, 'Someone Else', ['admin']]]);
    expect((await w.platform.people.member(w.as(w.ngoA), userId)).roles).toEqual(['finance']);
    await expectCode(w.platform.people.member(w.as(w.ngoB), userId), 'not_found');
    // Their own password still signs them in to both.
    for (const tenantKey of ['asha', 'second-home']) {
      await expect(w.platform.identity.loginWithPassword({ tenantKey, email: 'ravi@shared.org', password: 'Ravi has a long passphrase 7' })).resolves.toBeTruthy();
    }
  });

  it('sends no email when an organisation opens, and the administrator has no link until an operator makes one', async () => {
    const before = w.mail.sent.length;
    const outcome = await ops.onboarding.onboard(OPERATOR, request('no-mail'));
    expect(outcome).toMatchObject({ status: 'active', invitation: 'pending', failure: null });
    expect(w.mail.sent.length).toBe(before);
    expect(inviteTokenFor('meera@no-mail.org')).toBeUndefined();
    expect(await tenantsWithKey('no-mail')).toBe(1);
  });

  it('gives no link to an existing account that already has a password', async () => {
    await expectCode(ops.onboarding.issueAdministratorLink(OPERATOR, 'ONB-second-home'), 'conflict');
  });
});
describe('lifecycle', () => {
  const code = 'lifecycle-ngo';
  let tenantId = '';
  const email = `meera@${code}.org`;
  const password = 'Lifecycle passphrase 2026';
  const signIn = () => w.platform.identity.loginWithPassword({ tenantKey: code, email, password });

  beforeAll(async () => {
    tenantId = (await ops.onboarding.onboard(OPERATOR, request(code))).organisationId!;
    await w.platform.identity.completePasswordToken({ token: await linkToken(`ONB-${code}`), password });
  });

  let suspendedSession = { refreshToken: '' };
  let crmKey = '';

  it('suspends: sessions end, API keys stop, sign-in is refused, and no data is deleted', async () => {
    const pair = await signIn();
    suspendedSession = pair;
    const key = await w.platform.apiKeys.create(w.as(tenantId), { name: 'crm', role: 'viewer' });
    crmKey = key.token;
    await expect(w.platform.apiKeys.authenticate(key.token)).resolves.toMatchObject({ tenantId });
    await expect(w.platform.identity.authenticate(pair.accessToken)).resolves.toMatchObject({ tenantId });
    const records = await w.platform.db.asSystem((tx) => tx.query<{ n: number }>(`select count(*)::int as n from definition where tenant_id = $1`, [tenantId]));

    const status = await ops.lifecycle.suspend(OPERATOR, code, 'Unpaid invoice INV-7');
    expect(status.organisation).toMatchObject({ code, status: 'suspended' });
    w.platform.identity.forgetActors();
    await expect(w.platform.identity.authenticate(pair.accessToken)).rejects.toThrow('Your access has been removed.');
    await expect(w.platform.identity.refresh(pair.refreshToken)).rejects.toThrow();
    await expect(w.platform.apiKeys.authenticate(key.token)).rejects.toThrow('This API key is not valid.');
    await expect(signIn()).rejects.toThrow('Sign-in failed');
    const after = await w.platform.db.asSystem((tx) => tx.query<{ n: number }>(`select count(*)::int as n from definition where tenant_id = $1`, [tenantId]));
    expect(after).toEqual(records);
    await expectCode(ops.lifecycle.suspend(OPERATOR, code, 'again'), 'conflict');
  });

  it('reactivates: valid credentials work again, ended sessions and revoked keys do not', async () => {
    const revoked = await w.platform.apiKeys.create(w.as(tenantId), { name: 'old', role: 'viewer' });
    await w.platform.apiKeys.revoke(w.as(tenantId), revoked.id);
    await ops.lifecycle.reactivate(OPERATOR, code);
    await expect(w.platform.identity.refresh(suspendedSession.refreshToken)).rejects.toThrow();
    const pair = await signIn();
    await expect(w.platform.identity.authenticate(pair.accessToken)).resolves.toMatchObject({ tenantId });
    await expect(w.platform.apiKeys.authenticate(crmKey)).resolves.toMatchObject({ tenantId });
    await expect(w.platform.apiKeys.authenticate(revoked.token)).rejects.toThrow('This API key is not valid.');
  });

  it('closes a suspended organisation for good, keeping its data', async () => {
    await expectCode(ops.lifecycle.close(OPERATOR, code, 'Left the platform'), 'conflict');
    await ops.lifecycle.suspend(OPERATOR, code, 'Closing');
    await expectCode(ops.lifecycle.close(OPERATOR, code), 'validation_failed');
    expect((await ops.lifecycle.close(OPERATOR, code, 'Left the platform')).organisation).toMatchObject({ status: 'closed' });
    await expect(signIn()).rejects.toThrow('Sign-in failed');
    await expectCode(ops.lifecycle.reactivate(OPERATOR, code), 'conflict');
    const kept = await w.platform.db.asSystem((tx) => tx.query<{ n: number }>(`select count(*)::int as n from tenant_member where tenant_id = $1`, [tenantId]));
    expect(kept[0]!.n).toBe(1);
  });

  it('shows status with every operator action and provisioning step, also in the organisation’s own audit', async () => {
    const status = await ops.lifecycle.status({ code });
    expect(status.onboarding).toMatchObject({ requestId: `ONB-${code}`, state: 'active', step: 'active', invitation: 'sent', requestedBy: OPERATOR }); // the link was made in beforeAll
    const actions = status.history.map((h) => h.action).reverse();
    expect(actions.slice(0, 3)).toEqual(['onboarding.requested', 'onboarding.step', 'onboarding.step']);
    expect(actions.filter((a) => a === 'onboarding.step')).toHaveLength(ONBOARDING_STEPS.length - 2);
    expect(actions.slice(-6)).toEqual([
      'organisation.activated',
      'onboarding.invitation.sent', // the administrator's set-password link, made in beforeAll
      'organisation.suspended',
      'organisation.reactivated',
      'organisation.suspended',
      'organisation.closed',
    ]);
    expect(status.history.every((h) => h.operator === OPERATOR)).toBe(true);
    expect(JSON.stringify(status)).not.toContain('AAATC1234F');
    const audit = await w.platform.db.asSystem((tx) =>
      tx.query<{ action: string; actor_id: string }>(`select action, actor_id from audit_event where tenant_id = $1 and entity = 'tenant' and action like 'organisation.%' order by id`, [tenantId]),
    );
    expect(audit.filter((a) => a.actor_id.startsWith('system:operator:')).map((a) => a.action)).toEqual([
      'organisation.activated',
      'organisation.suspended',
      'organisation.reactivated',
      'organisation.suspended',
      'organisation.closed',
    ]);
    await expectCode(ops.lifecycle.status({ code: 'no-such-ngo' }), 'not_found');
  });

  it('refuses sign-in while provisioning or after provisioning failed', async () => {
    for (const crash of ['stop', 'fail'] as const) {
      const c = `half-done-${crash}`;
      const outcome = await interruptedAfter('administrator', crash).onboard(OPERATOR, request(c));
      expect(outcome.status).toBe(crash === 'stop' ? 'provisioning' : 'provisioning_failed');
      const [user] = await w.platform.db.asSystem((tx) => tx.query<{ id: string }>(`select id from app_user where email = $1`, [`meera@${c}.org`]));
      await w.platform.identity.setPassword(user!.id, 'Half done passphrase 99');
      await expect(w.platform.identity.loginWithPassword({ tenantKey: c, email: `meera@${c}.org`, password: 'Half done passphrase 99' })).rejects.toThrow('Sign-in failed');
      expect(inviteTokenFor(`meera@${c}.org`)).toBeUndefined();
    }
  });
});

describe('after onboarding', () => {
  const code = 'after-onboarding';
  let tenantId = '';
  const reasonless = { displayName: 'Changed' } as never;

  beforeAll(async () => {
    tenantId = (await ops.onboarding.onboard(OPERATOR, request(code, { modules: [], receiptPrefix: null }))).organisationId!;
  });

  it('offers the modules and languages an onboarding form can choose from', async () => {
    const options = await ops.onboarding.options();
    expect(options.modules.find((m) => m.key === 'donations')).toMatchObject({ key: 'donations', dependsOn: ['members'] });
    expect(options.modules.every((m) => typeof m.label === 'string' && m.label)).toBe(true);
    expect(options.languages).toContain('en');
  });

  it('says whether a code can be used, and why not', async () => {
    await expect(ops.onboarding.checkCode(code)).resolves.toMatchObject({ code, available: false, reason: expect.stringMatching(/already uses/) });
    await expect(ops.onboarding.checkCode('  Fresh-Code-9 ')).resolves.toEqual({ code: 'fresh-code-9', available: true, reason: null });
    await expect(ops.onboarding.checkCode('Bad Code!')).resolves.toMatchObject({ available: false, reason: expect.stringMatching(/lowercase/) });
    // The request that made the organisation may keep its own code.
    await expect(ops.onboarding.checkCode(code, `ONB-${code}`)).resolves.toMatchObject({ available: true });
  });

  it('corrects the names and contact, keeps the rest, and audits the fields but not the values', async () => {
    await ops.onboarding.updateProfile(OPERATOR, code, { displayName: 'After Onboarding NGO', phone: '+91 80 5555 0000', website: '', reason: 'The phone number changed' });
    const view = await w.platform.organisation.view(w.as(tenantId));
    expect(view).toMatchObject({
      displayName: 'After Onboarding NGO',
      legalName: 'Helping Hands Charitable Trust',
      contact: { email: 'office@helpinghands.org', phone: '+91 80 5555 0000', website: null },
      address: { city: 'Bengaluru' },
      timezone: 'Asia/Kolkata',
    });
    const audit = await owner.audit({ tenantId }, 20);
    const entry = audit.find((row) => row.action === 'organisation.profile.changed');
    expect(entry).toBeTruthy();
    expect(JSON.stringify(entry!.detail)).toContain('The phone number changed');
    expect(JSON.stringify(entry!.detail)).not.toContain('5555');
    expect(JSON.stringify(entry!.detail)).not.toContain('helpinghands.org');
  });

  it('refuses a change without a reason, an empty change, a bad address and an unknown organisation', async () => {
    await expect(ops.onboarding.updateProfile(OPERATOR, code, reasonless)).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(ops.onboarding.updateProfile(OPERATOR, code, { reason: 'Nothing' })).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(ops.onboarding.updateProfile(OPERATOR, code, { email: 'not-an-email', reason: 'Typo' })).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(ops.onboarding.updateProfile(OPERATOR, 'no-such-organisation', { phone: '+91 1', reason: 'x' })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('turns on more modules after their dependencies, once each, and refuses unknown ones', async () => {
    const before = await w.platform.db.withTenant(tenantId, (tx) => tx.query<{ module_key: string }>(`select module_key from tenant_module where enabled order by module_key`));
    expect(before).toEqual([]);
    await expect(ops.onboarding.addModules(OPERATOR, code, ['no-such-module'], 'Try')).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(ops.onboarding.addModules(OPERATOR, code, [], 'Try')).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(ops.onboarding.addModules(OPERATOR, code, ['members', 'donations'], '')).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(ops.onboarding.addModules(OPERATOR, code, ['donations', 'members'], 'The trust now takes donations')).resolves.toEqual({ added: ['members', 'donations'] });
    await expect(ops.onboarding.addModules(OPERATOR, code, ['members', 'donations'], 'Again')).rejects.toMatchObject({ code: 'validation_failed' });
    const after = await w.platform.db.withTenant(tenantId, (tx) => tx.query<{ module_key: string }>(`select module_key from tenant_module where enabled order by module_key`));
    expect(after.map((r) => r.module_key)).toEqual(['donations', 'members']);
    const entry = (await owner.audit({ tenantId }, 30)).find((row) => row.action === 'organisation.modules.added');
    expect(entry?.detail).toMatchObject({ modules: ['members', 'donations'], reason: 'The trust now takes donations' });
  });

  it('makes the administrator a set-password link, only for an open organisation, and never keeps or audits the link itself', async () => {
    const made = await ops.onboarding.issueAdministratorLink(OPERATOR, `ONB-${code}`);
    expect(made.administrator.email).toBe(`meera@${code}.org`);
    const token = new URL(`https://app.example${made.path}`).searchParams.get('token')!;
    expect(token.length).toBeGreaterThan(20);
    const audited = JSON.stringify(await w.platform.db.asSystem((tx) => tx.query(`select detail from platform_audit where action = 'onboarding.invitation.sent'`)));
    expect(audited).not.toContain(token);
    expect(w.mail.sent.filter((m) => m.to === `meera@${code}.org`)).toHaveLength(0);
    await expect(ops.onboarding.issueAdministratorLink(OPERATOR, 'ONB-unknown-request')).rejects.toMatchObject({ code: 'not_found' });
    await ops.lifecycle.suspend(OPERATOR, code, 'Pause');
    await expect(ops.onboarding.issueAdministratorLink(OPERATOR, `ONB-${code}`)).rejects.toMatchObject({ code: 'conflict' });
    await ops.lifecycle.close(OPERATOR, code, 'Wound up');
    await expect(ops.onboarding.updateProfile(OPERATOR, code, { phone: '+91 2', reason: 'Late change' })).rejects.toMatchObject({ code: 'conflict' });
  });
});
describe('operator authority and isolation', () => {
  it('keeps the runtime role out of onboarding requests, the platform audit and the organisation status', async () => {
    for (const statement of [
      `select * from organisation_onboarding`,
      `select * from platform_audit`,
      `update tenant set status = 'active'`,
      `update tenant set legal_name = 'x'`,
      `insert into platform_audit (operator, action) values ('me', 'x')`,
    ]) {
      await expect(w.platform.db.withTenant(w.ngoA, (tx) => tx.query(statement)), statement).rejects.toThrow(/permission denied/);
    }
  });

  it('keeps the platform audit append-only even for the owner', async () => {
    await expect(w.platform.db.asSystem((tx) => tx.query(`delete from platform_audit`))).rejects.toThrow(/cannot be changed or deleted/);
    await expect(w.platform.db.asSystem((tx) => tx.query(`update tenant set key = 'renamed' where id = $1`, [w.ngoA]))).rejects.toThrow(/cannot change/);
  });

  it('offers no route for operator actions, so no tenant credential can reach them', async () => {
    const app = buildServer(w.platform, { devAuth: true });
    try {
      await app.ready();
      const routes = app.printRoutes({ commonPrefix: false });
      expect(routes).not.toMatch(/onboard|provision|lifecycle|operator/i);
      expect(routes.split('\n').filter((l) => /organisation/.test(l)).join('\n')).not.toMatch(/suspend|reactivate|close|status|retry/);
      for (const [method, url] of [
        ['POST', '/api/auth/organisations/asha'],
        ['POST', '/api/admin/organisations'],
        ['POST', '/api/admin/organisation/suspend'],
        ['PUT', '/api/admin/organisation/status'],
      ] as const) {
        const res = await app.inject({ method, url, headers: { 'x-dev-tenant': w.ngoA, 'x-dev-actor': JSON.stringify(admin) }, payload: { status: 'active' } });
        expect(res.statusCode, `${method} ${url}`).toBe(404);
      }
    } finally {
      await app.close();
    }
  });

  it('builds the operator services only behind the operator API, never at main process start', () => {
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((f) => {
        const p = join(dir, f);
        return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
      });
    const users = files(join(root, 'src'))
      .filter((p) => /organisationOperations\(|OrganisationOnboardingService|OrganisationLifecycleService/.test(readFileSync(p, 'utf8')))
      .map((p) => relative(root, p).split(sep).join('/'))
      .sort();
    expect(users).toEqual([
      'src/api/operator.ts',
      'src/application/organisations/control-plane.ts',
      'src/application/organisations/lifecycle-service.ts',
      'src/application/organisations/onboarding-service.ts',
      'src/composition/organisations.ts',
    ]);
    const platformSource = readFileSync(join(root, 'src/platform.ts'), 'utf8');
    const createPlatformBody = platformSource.slice(platformSource.indexOf('export async function createPlatform'));
    expect(createPlatformBody).not.toMatch(/organisationOperations|Onboarding|provisionTenant/);
    for (const entry of ['main.ts', 'deploy.ts']) {
      expect(readFileSync(join(root, '..', '..', 'apps/onengo/server/src', entry), 'utf8'), entry).not.toMatch(/organisationOperations|onboard|provisionTenant/i);
    }
    expect(readFileSync(join(root, '..', '..', 'packages/common/build-app.ts'), 'utf8')).not.toContain('organisation-cli');
    const scripts = (JSON.parse(readFileSync(join(root, '..', '..', 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
    expect(Object.keys(scripts).filter((name) => name.startsWith('organisation:'))).toEqual([]);
  });

  it('creates and changes no organisation when the platform starts', async () => {
    const count = () => w.platform.db.asSystem((tx) => tx.query<{ t: number; o: number; a: number }>(
      `select (select count(*) from tenant)::int as t, (select count(*) from organisation_onboarding)::int as o, (select count(*) from platform_audit)::int as a`,
    ));
    const before = await count();
    await createPlatform(w.platform.db, { tokenSecret: randomBytes(32).toString('hex'), encryptionKey: randomBytes(32), logger: new MemoryLogger() });
    expect(await count()).toEqual(before);
  });
});
