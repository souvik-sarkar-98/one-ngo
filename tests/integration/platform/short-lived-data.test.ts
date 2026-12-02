import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../../../packages/platform/src/infrastructure/postgres/db.js';
import { applyOperatorRetention, applyRetention } from '../../../packages/platform/src/infrastructure/postgres/retention.js';
import { provisionTenant } from '../../../packages/platform/src/infrastructure/postgres/tenants.js';
import { prepareDeployment } from '../../../packages/platform/src/prepare-deployment.js';
import { openTestDatabase } from '../../support/platform/helpers.js';

/**
 * Retention of short-lived data (migration 012), run as the roles the deployed servers serve as: the main rules
 * as ngo_main_system, the console's as ngo_operator. Rows are seeded by the owner with their ages set directly.
 */
let db: Database;
let dispose: () => Promise<void>;
let tenantId: string;

beforeAll(async () => {
  ({ db, dispose } = await openTestDatabase());
  await prepareDeployment(db, { shippedModules: [] });
  tenantId = await provisionTenant(db, { key: 'short-lived', name: 'Short lived' });
}, 60_000);
afterAll(async () => dispose());

function asServingRole(role: 'ngo_main_system' | 'ngo_operator'): Database {
  return {
    withTenant: (tenant, fn, options) => db.withTenant(tenant, fn, options),
    asSystem: (fn, options) =>
      db.asSystem(async (tx) => {
        await tx.query(`set local role ${role}`);
        return fn(tx);
      }, options),
    unit: (work) => db.unit(work),
    exec: (statement) => db.exec(statement),
    close: async () => undefined,
    migratorTarget: () => db.migratorTarget(),
  };
}

const hex = () => randomBytes(32).toString('hex');
const owner = <R extends Record<string, unknown> = Record<string, unknown>>(text: string, params: unknown[] = []) =>
  db.asSystem((tx) => tx.query<R>(text, params));
const id = async (text: string, params: unknown[] = []) => (await owner<{ id: string }>(`${text} returning id::text as id`, params))[0]!.id;
/** Which of the ids still have a row in the table. */
const remaining = async (table: string, ids: string[], column = 'id') =>
  (await owner<{ id: string }>(`select ${column}::text as id from ${table} where ${column}::text = any($1::text[])`, [ids])).map((r) => r.id).sort();

describe('main retention', () => {
  const main = () => asServingRole('ngo_main_system');

  it('removes passkey challenges a day after they expired', async () => {
    const challenge = (expires: string) =>
      id(`insert into passkey_challenge (tenant_id, purpose, challenge, expires_at) values ($1, 'assert', $2, now() + $3::interval)`, [tenantId, hex(), expires]);
    const old = await challenge('-2 days');
    const justExpired = await challenge('-1 hour');
    const live = await challenge('5 minutes');
    await applyRetention(main());
    expect(await remaining('passkey_challenge', [old, justExpired, live])).toEqual([justExpired, live].sort());
  });

  it('keeps unread in-app notifications longer than read or sent ones, and takes a configured period', async () => {
    const note = (channel: string, read: boolean, age: string) =>
      id(`insert into notification (tenant_id, channel, subject, body, read_at, created_at) values ($1, $2, 's', 'b', case when $3 then now() end, now() - $4::interval)`,
        [tenantId, channel, read, age]);
    const readOld = await note('inApp', true, '200 days');
    const emailOld = await note('email', false, '200 days');
    const unread = await note('inApp', false, '200 days');
    const unreadAncient = await note('inApp', false, '400 days');
    const readRecent = await note('inApp', true, '40 days');
    const result = await applyRetention(main());
    expect(result.deleted.notification).toBeGreaterThanOrEqual(3);
    expect(await remaining('notification', [readOld, emailOld, unread, unreadAncient, readRecent])).toEqual([unread, readRecent].sort());

    await applyRetention(main(), { notificationDays: 30 });
    expect(await remaining('notification', [unread, readRecent])).toEqual([unread]);
  });

  it('removes old connector deliveries', async () => {
    await owner(`insert into connector (tenant_id, key, type) values ($1, 'retention-hook', 'webhook')`, [tenantId]);
    const delivery = (age: string) =>
      id(`insert into connector_delivery (tenant_id, connector_key, event, created_at) values ($1, 'retention-hook', 'record.created', now() - $2::interval)`, [tenantId, age]);
    const old = await delivery('100 days');
    const recent = await delivery('10 days');
    await applyRetention(main());
    expect(await remaining('connector_delivery', [old, recent])).toEqual([recent]);
  });

  it('removes finished imports, then the jobs no import or data migration still shows, with their items', async () => {
    const job = async (status: string, finished: string | null, items = 2) => {
      const jobId = await id(
        `insert into job (tenant_id, kind, status, created_by, created_at, started_at, finished_at)
         values ($1, 'import', $2, 'test', now() - interval '200 days', now() - interval '200 days', now() - $3::interval)`,
        [tenantId, status, finished],
      );
      for (let seq = 1; seq <= items; seq += 1) {
        await owner(`insert into job_item (tenant_id, job_id, seq, status) values ($1, $2, $3, 'done')`, [tenantId, jobId, seq]);
      }
      return jobId;
    };
    const fileId = await id(
      `insert into file_object (tenant_id, name, mime, size, sha256, storage_key, created_by) values ($1, 'people.csv', 'text/csv', 1, $2, 'k', 'test')`,
      [tenantId, hex()],
    );
    const recordImport = (status: string, updated: string, jobId: string | null) =>
      id(`insert into record_import (tenant_id, type_key, file_id, file_name, status, job_id, created_by, updated_at)
          values ($1, 'person', $2, 'people.csv', $3, $4, 'test', now() - $5::interval)`, [tenantId, fileId, status, jobId, updated]);

    const finishedOld = await job('done', '100 days');
    const cancelledOld = await job('cancelled', '100 days', 0);
    const finishedRecent = await job('done', '10 days');
    const running = await job('running', null);
    const withOldImport = await job('done', '100 days');
    const withRecentImport = await job('done', '100 days');
    const withMigration = await job('failed', '100 days');
    const oldImport = await recordImport('done', '100 days', withOldImport);
    const failedImport = await recordImport('failed', '100 days', null);
    const recentImport = await recordImport('done', '10 days', withRecentImport);
    const waitingImport = await recordImport('uploaded', '100 days', null);
    await owner(`insert into migration_profile (tenant_id, name, status, job_id, created_by) values ($1, 'Books', 'failed', $2, 'test')`, [tenantId, withMigration]);

    await applyRetention(main());
    expect(await remaining('record_import', [oldImport, failedImport, recentImport, waitingImport])).toEqual([recentImport, waitingImport].sort());
    const kept = [finishedRecent, running, withRecentImport, withMigration].sort();
    expect(await remaining('job', [finishedOld, cancelledOld, finishedRecent, running, withOldImport, withRecentImport, withMigration])).toEqual(kept);
    expect(await remaining('job_item', [finishedOld, withOldImport, ...kept], 'job_id')).toEqual(kept.flatMap((k) => [k, k]).sort());
  });

  it('deletes at most one batch per rule and run', async () => {
    for (let i = 0; i < 3; i += 1) {
      await owner(`insert into passkey_challenge (tenant_id, purpose, challenge, expires_at) values ($1, 'register', $2, now() - interval '3 days')`, [tenantId, hex()]);
    }
    const result = await applyRetention(main(), { batchSize: 1 });
    expect(result.deleted.passkey_challenge).toBe(1);
    await applyRetention(main());
  });

  it('removes a tenant bind key only after it went unrefreshed for the idle period, never one an older server registered', async () => {
    const stale = hex();
    const fresh = hex();
    const legacy = hex();
    await owner(
      `insert into tenant_bind_key (key_hash, registered_at, refreshed_at) values
         ($1, now() - interval '30 days', now() - interval '10 days'),
         ($2, now() - interval '30 days', now() - interval '2 hours'),
         ($3, now() - interval '30 days', null)`,
      [stale, fresh, legacy],
    );
    const result = await applyRetention(main(), { bindKeyIdleHours: 1 });
    expect(await remaining('tenant_bind_key', [stale, fresh, legacy], 'key_hash')).toEqual([fresh, legacy].sort());
    expect(result.deleted.tenant_bind_key).toBe(1);
    await owner(`delete from tenant_bind_key where key_hash = any($1::text[])`, [[fresh, legacy]]);
  });

  it('lets a serving process whose key was removed register it again and carry on', async () => {
    await db.withTenant(tenantId, (tx) => tx.query('select app_tenant()'));
    await owner('delete from tenant_bind_key');
    await expect(db.withTenant(tenantId, (tx) => tx.query<{ t: string }>('select app_tenant()::text as t'))).resolves.toEqual([{ t: tenantId }]);
    const keys = await owner<{ refreshed: boolean }>('select refreshed_at is not null as refreshed from tenant_bind_key');
    expect(keys).toEqual([{ refreshed: true }]);
  });

  it('keeps the refresh and purge functions away from tenant roles', async () => {
    await expect(db.asSystem(async (tx) => {
      await tx.query('set local role ngo_main_runtime');
      return tx.query('select app_purge_tenant_bind_keys(24)');
    })).rejects.toThrow(/permission denied/);
    await expect(db.asSystem(async (tx) => {
      await tx.query('set local role ngo_operator');
      return tx.query('select app_purge_tenant_bind_keys(24)');
    })).rejects.toThrow(/permission denied/);
    await expect(db.asSystem(async (tx) => {
      await tx.query('set local role ngo_main_system');
      return tx.query('select app_refresh_tenant_bind_key($1)', ['not a hash']);
    })).rejects.toThrow(/invalid tenant bind key hash/);
  });
});

describe('console retention', () => {
  const operator = () => asServingRole('ngo_operator');
  let ann: string;
  let bob: string;
  let annLatest: string;

  const session = (operatorId: string, created: number, expired: number, options: { tokens?: string; revoked?: boolean } = {}) =>
    id(
      `insert into operator_session (token_hash, operator_id, issuer, subject, display_snapshot, auth_time, created_at, expires_at, provider_tokens_ciphertext, revoked_at)
       values ($1, $2, 'https://issuer.test', 'subject', 'Operator', now() - make_interval(days => $3), now() - make_interval(days => $3),
               now() - make_interval(days => $4), $5, case when $6 then now() end)`,
      [hex(), operatorId, created, expired, options.tokens ?? null, options.revoked ?? false],
    );
  const stepUp = (sessionId: string, created: number, expired: number) =>
    id(
      `insert into operator_step_up (session_id, action, target, nonce_hash, auth_time, amr, created_at, expires_at)
       values ($1, 'suspend', 'short-lived', $2, now(), '{mfa}', now() - make_interval(days => $3), now() - make_interval(days => $4))`,
      [sessionId, hex(), created, expired],
    );
  const audit = (fields: { action: string; operator: string; operatorId?: string; sessionId?: string; stepUpId?: string; age: string }) =>
    id(
      `insert into platform_audit (operator, action, operator_account_id, operator_session_id, step_up_id, at)
       values ($1, $2, $3, $4, $5, now() - $6::interval)`,
      [fields.operator, fields.action, fields.operatorId ?? null, fields.sessionId ?? null, fields.stepUpId ?? null, fields.age],
    );
  const schedule = (status: 'scheduled' | 'done', evidence: Record<string, string>) =>
    owner(
      `insert into organisation_schedule (tenant_id, action, run_at, reason, status, scheduled_by, scheduled_by_name, evidence, ran_at)
       values ($1, 'suspend', now() + interval '1 day', 'Later', $2, $3, 'Ann', $4::jsonb, case when $2 = 'done' then now() end)`,
      [tenantId, status, ann, JSON.stringify(evidence)],
    );

  beforeAll(async () => {
    ann = await id(`insert into operator_account (display_name) values ('Ann')`);
    bob = await id(`insert into operator_account (display_name) values ('Bob')`);
    annLatest = await session(ann, 1, -1, { tokens: 'live-tokens' });
  });

  it('removes sign-in states a day after they expired', async () => {
    const state = (created: string, expires: string) => {
      const hash = hex();
      return owner(
        `insert into operator_login_state (id_hash, issuer, nonce_hash, verifier_ciphertext, next_path, created_at, expires_at)
         values ($1, 'https://issuer.test', $2, 'v', '/', now() - $3::interval, now() + $4::interval)`,
        [hash, hex(), created, expires],
      ).then(() => hash);
    };
    const old = await state('3 days', '-2 days');
    const live = await state('1 minute', '10 minutes');
    const result = await applyOperatorRetention(operator());
    expect(result.deleted.operator_login_state).toBeGreaterThanOrEqual(1);
    expect(await remaining('operator_login_state', [old, live], 'id_hash')).toEqual([live]);
  });

  it('removes expired step-ups nothing points at, and keeps those the audit, a close request or a waiting change names', async () => {
    const free = await stepUp(annLatest, 3, 2);
    const recent = await stepUp(annLatest, 1, 0);
    const audited = await stepUp(annLatest, 3, 2);
    const closing = await stepUp(annLatest, 3, 2);
    const waiting = await stepUp(annLatest, 3, 2);
    const ranAlready = await stepUp(annLatest, 3, 2);
    await audit({ action: 'organisation.suspended', operator: 'Ann', operatorId: ann, stepUpId: audited, age: '2 days' });
    await owner(
      `insert into organisation_close_request (tenant_id, reason, export_choice, requested_by, requested_by_name, request_step_up_id, expires_at)
       values ($1, 'Wound up', 'not_needed', $2, 'Ann', $3, now() + interval '7 days')`,
      [tenantId, ann, closing],
    );
    await schedule('scheduled', { stepUpId: waiting });
    await schedule('done', { stepUpId: ranAlready });

    await applyOperatorRetention(operator());
    expect(await remaining('operator_step_up', [free, recent, audited, closing, waiting, ranAlready])).toEqual([recent, audited, closing, waiting].sort());
  });

  it('removes ended sessions after the period, but keeps the latest per operator and those the audit or a waiting change names', async () => {
    const old = await session(ann, 60, 40);
    const recent = await session(ann, 20, 5);
    const audited = await session(ann, 60, 40, { tokens: 'old-tokens' });
    const withStepUp = await session(ann, 60, 40);
    const waiting = await session(ann, 60, 40);
    const bobOnly = await session(bob, 60, 40);
    await audit({ action: 'operator.signed_in', operator: 'Ann', operatorId: ann, sessionId: audited, age: '60 days' });
    const kept = await stepUp(withStepUp, 50, 45);
    await audit({ action: 'organisation.suspended', operator: 'Ann', operatorId: ann, stepUpId: kept, age: '45 days' });
    await schedule('scheduled', { sessionId: waiting });

    await applyOperatorRetention(operator());
    expect(await remaining('operator_session', [old, recent, audited, withStepUp, waiting, bobOnly, annLatest]))
      .toEqual([recent, audited, withStepUp, waiting, bobOnly, annLatest].sort());
  });

  it('clears provider tokens from ended sessions and leaves them on live ones', async () => {
    const revoked = await session(ann, 1, -1, { tokens: 'revoked-tokens', revoked: true });
    const expired = await session(bob, 3, 1, { tokens: 'expired-tokens' });
    const result = await applyOperatorRetention(operator());
    expect(result.cleared.operator_session).toBeGreaterThanOrEqual(2);
    const rows = await owner<{ id: string; tokens: string | null }>(
      'select id::text as id, provider_tokens_ciphertext as tokens from operator_session where id = any($1::uuid[])', [[revoked, expired, annLatest]],
    );
    expect(Object.fromEntries(rows.map((r) => [r.id, r.tokens]))).toEqual({ [revoked]: null, [expired]: null, [annLatest]: 'live-tokens' });
  });

  it('purges only anonymous security events past the period, never operator actions, and the table stays append-only otherwise', async () => {
    const refusedOld = await audit({ action: 'security.sign_in_refused', operator: 'Console sign-in', age: '100 days' });
    const refusedRecent = await audit({ action: 'security.sign_in_refused', operator: 'Console sign-in', age: '10 days' });
    const refusedThreeDays = await audit({ action: 'security.rate_limited', operator: 'Console sign-in', age: '3 days' });
    const operatorAction = await audit({ action: 'organisation.suspended', operator: 'Ann', operatorId: ann, age: '400 days' });
    const namedSecurity = await audit({ action: 'security.step_up_refused', operator: 'Ann', operatorId: ann, age: '100 days' });

    const result = await applyOperatorRetention(operator(), { securityEventDays: 1 });
    expect(result.deleted.platform_audit).toBeGreaterThanOrEqual(2);
    expect(await remaining('platform_audit', [refusedOld, refusedRecent, refusedThreeDays, operatorAction, namedSecurity]))
      .toEqual([refusedThreeDays, operatorAction, namedSecurity].sort());

    await expect(db.asSystem(async (tx) => {
      await tx.query('set local role ngo_operator');
      await tx.query(`set local app.platform_audit_purge = 'security'`);
      return tx.query('delete from platform_audit where id = $1', [refusedThreeDays]);
    })).rejects.toThrow(/permission denied/);
    for (const row of [operatorAction, namedSecurity]) {
      await expect(db.asSystem(async (tx) => {
        await tx.query(`set local app.platform_audit_purge = 'security'`);
        return tx.query('delete from platform_audit where id = $1', [row]);
      })).rejects.toThrow(/cannot be changed or deleted/);
    }
    await expect(owner(`update platform_audit set operator = 'x' where id = $1`, [refusedThreeDays])).rejects.toThrow(/cannot be changed or deleted/);
  });

  it('clears an onboarding request’s input once it has ended for the period, and keeps it while it can still provision', async () => {
    const request = async (code: string, state: string, extra: string, values: unknown[] = []) => {
      await owner(
        `insert into organisation_onboarding (request_id, organisation_code, input, input_sha256, state, requested_by, updated_by, ${extra})
         values ($1, $1, '{"organisation":{"displayName":"Org"}}', $2, $3, 'test', 'test', ${values.map((_, i) => `$${i + 4}`).join(', ')})`,
        [code, hex(), state, ...values],
      );
      return code;
    };
    const activeOld = await request('ob-active-old', 'active', 'completed_at', [new Date(Date.now() - 100 * 86_400_000)]);
    const activeNew = await request('ob-active-new', 'active', 'completed_at', [new Date(Date.now() - 10 * 86_400_000)]);
    const rejected = await request('ob-rejected', 'rejected', 'approval_decision, decided_at', ['rejected', new Date(Date.now() - 100 * 86_400_000)]);
    const lapsed = await request('ob-lapsed', 'awaiting_approval', 'approval_expires_at', [new Date(Date.now() - 100 * 86_400_000)]);
    const waiting = await request('ob-waiting', 'awaiting_approval', 'approval_expires_at', [new Date(Date.now() + 5 * 86_400_000)]);
    const failed = await request('ob-failed', 'provisioning_failed', 'updated_at', [new Date(Date.now() - 100 * 86_400_000)]);

    const result = await applyOperatorRetention(operator());
    expect(result.cleared.organisation_onboarding).toBe(3);
    const rows = await owner<{ request_id: string; cleared: boolean }>(
      'select request_id, input is null as cleared from organisation_onboarding where request_id = any($1::text[]) order by request_id',
      [[activeOld, activeNew, rejected, lapsed, waiting, failed]],
    );
    expect(Object.fromEntries(rows.map((r) => [r.request_id, r.cleared]))).toEqual({
      [activeOld]: true, [activeNew]: false, [rejected]: true, [lapsed]: true, [waiting]: false, [failed]: false,
    });
  });
});
