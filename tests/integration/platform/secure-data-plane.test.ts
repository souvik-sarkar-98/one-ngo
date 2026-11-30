import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database, SqlExecutor } from '../../../packages/platform/src/infrastructure/postgres/db.js';
import { ownerCapabilities } from '../../../packages/platform/src/infrastructure/postgres/tenant-directory.js';
import { PostgresOutboxStore } from '../../../packages/platform/src/infrastructure/postgres/stores/outbox-store.js';
import { hitSharedLimit } from '../../../packages/platform/src/infrastructure/postgres/stores/rate-limit-store.js';
import { applyRetention } from '../../../packages/platform/src/infrastructure/postgres/retention.js';
import { exportTenant } from '../../../packages/platform/src/infrastructure/postgres/tenant-export.js';
import { provisionTenant } from '../../../packages/platform/src/infrastructure/postgres/tenants.js';
import { prepareDeployment } from '../../../packages/platform/src/prepare-deployment.js';
import { openTestDatabase } from '../../support/platform/helpers.js';

let db: Database;
let dispose: () => Promise<void>;

beforeAll(async () => {
  ({ db, dispose } = await openTestDatabase());
  await prepareDeployment(db, { shippedModules: [] });
}, 30_000);

afterAll(async () => dispose());

function asRole<T>(role: 'app_runtime' | 'ngo_main_runtime' | 'ngo_main_system' | 'ngo_operator' | 'ngo_operator_runtime', fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  return db.asSystem(async (tx) => {
    await tx.query(`set local role ${role}`);
    return fn(tx);
  });
}

describe('service role boundaries', () => {
  it('provisions only non-login roles that cannot bypass row security', async () => {
    const roles = await db.asSystem((tx) =>
      tx.query<{ rolname: string; canLogin: boolean; superuser: boolean; bypassRls: boolean; createRole: boolean }>(
        `select rolname, rolcanlogin as "canLogin", rolsuper as superuser, rolbypassrls as "bypassRls", rolcreaterole as "createRole"
           from pg_roles
          where rolname in ('app_runtime', 'ngo_main_runtime', 'ngo_main_system', 'ngo_operator', 'ngo_operator_runtime')
          order by rolname`,
      ),
    );
    expect(roles).toHaveLength(5);
    expect(roles.every((role) => !role.canLogin && !role.superuser && !role.bypassRls && !role.createRole)).toBe(true);
  });

  it('denies DDL to every serving role', async () => {
    for (const role of ['ngo_main_runtime', 'ngo_main_system', 'ngo_operator', 'ngo_operator_runtime'] as const) {
      await expect(asRole(role, (tx) => tx.query(`create table forbidden_${role} (id integer)`))).rejects.toThrow(/permission denied/);
    }
  });

  it('lets the system role manage bind keys only through the reviewed functions', async () => {
    const hash = 'a'.repeat(64);
    await asRole('ngo_main_system', (tx) => tx.query('select app_register_tenant_bind_key($1)', [hash]));
    await expect(asRole('ngo_main_system', (tx) => tx.query('select key_hash from tenant_bind_key'))).rejects.toThrow(/permission denied/);
    await asRole('ngo_main_system', (tx) => tx.query('select app_unregister_tenant_bind_key($1)', [hash]));
    await expect(asRole('ngo_main_system', (tx) => tx.query('select app_register_tenant_bind_key($1)', [null]))).rejects.toThrow(/invalid tenant bind key hash/);
  });

  it('keeps tenant service roles away from system functions and control-plane tables', async () => {
    await expect(asRole('ngo_main_runtime', (tx) => tx.query('select app_register_tenant_bind_key($1)', ['b'.repeat(64)]))).rejects.toThrow(/permission denied/);
    await expect(asRole('app_runtime', (tx) => tx.query('select * from organisation_onboarding'))).rejects.toThrow(/permission denied/);
    await expect(asRole('app_runtime', (tx) => tx.query('select app_tenant()'))).resolves.toEqual([{ app_tenant: null }]);
  });
});

/** The same database, but every owner-level transaction runs as `role`, as it does under a serving login. */
function asServingRole(role: 'ngo_main_system' | 'ngo_operator'): Database {
  return {
    withTenant: (tenantId, fn, options) => db.withTenant(tenantId, fn, options),
    asSystem: (fn, options) =>
      db.asSystem(async (tx) => {
        await tx.query(`set local role ${role}`);
        return fn(tx);
      }, options),
    exec: (statement) => db.exec(statement),
    close: async () => undefined,
    migratorTarget: () => db.migratorTarget(),
  };
}

describe('owner stores under the serving roles', () => {
  // The serving logins are members of these roles and nothing else, so a statement that fails here
  // fails in production with "permission denied" (the deployed server answered every sign-in with it).
  let tenantId: string;

  beforeAll(async () => {
    tenantId = await provisionTenant(db, { key: 'serving-roles', name: 'Serving roles' });
  });

  it('lets the main system role run the directory, sign-in, session and account stores', async () => {
    const owner = ownerCapabilities(asServingRole('ngo_main_system'));
    await expect(owner.tenants.activeIdByKey('serving-roles')).resolves.toBe(tenantId);
    await expect(owner.tenants.activeIds()).resolves.toContain(tenantId);
    await expect(owner.tenants.activeIdsByTickOrder()).resolves.toContain(tenantId);
    await owner.tenants.markTicked(tenantId, new Date());
    await expect(owner.tenants.keyAndName(tenantId)).resolves.toEqual({ key: 'serving-roles', name: 'Serving roles' });
    await owner.tenants.updateIdentity(tenantId, { name: 'Serving roles NGO' });

    await expect(owner.signIn.authPolicy(tenantId)).resolves.toMatchObject({ passwordEnabled: true });
    await owner.signIn.saveProviderPolicy(tenantId, 'google', { enabled: true, assurance: 'aal1' }, 'test');
    await expect(owner.signIn.providerPolicies(tenantId)).resolves.toHaveLength(1);
    await owner.signIn.saveEmailTemplates(tenantId, {}, 'test');
    await expect(owner.signIn.emailTemplates(tenantId)).resolves.toEqual({});
    await owner.signIn.addEmailCode('someone@example.org', tenantId, 'h'.repeat(64), 10);
    await expect(owner.signIn.useEmailCode('someone@example.org', tenantId, 'x'.repeat(64))).resolves.toBe(false);
    await owner.signIn.recordFailures([{ key: 'k', limit: 5 }], 15);
    await expect(owner.signIn.isLocked(['k'])).resolves.toBe(false);
    await owner.signIn.clearFailures('k');

    const userId = await owner.accounts.add('someone@example.org', 'Someone');
    await expect(owner.accounts.byEmail('someone@example.org')).resolves.toMatchObject({ id: userId });
    await owner.accounts.setPasswordHash(userId, 'hash');
    await expect(owner.members.accountByEmail(tenantId, 'someone@example.org')).resolves.toMatchObject({ member_status: null });
    await owner.sessions.endForTenantMethod(tenantId, 'password');
    await expect(hitSharedLimit(asServingRole('ngo_main_system'), 'serving-roles', 5, 60)).resolves.toBe(true);
  });

  it('lets the main system role claim outbox events, apply retention and export an organisation', async () => {
    const main = asServingRole('ngo_main_system');
    await expect(new PostgresOutboxStore(main).claim(5)).resolves.toEqual([]);
    await expect(applyRetention(main, { auditDays: 1, archiveAudit: async () => undefined })).resolves.toMatchObject({ auditArchived: 0 });
    const lines: string[] = [];
    await expect(exportTenant(main, tenantId, (line) => void lines.push(line))).resolves.toMatchObject({ tenant: { id: tenantId } });
    expect(JSON.parse(lines[0]!)).toMatchObject({ table: 'tenant', row: { id: tenantId } });
  });

  it('keeps the main system role out of the control plane and the tenant binding secrets', async () => {
    for (const table of ['operator_account', 'organisation_onboarding', 'platform_audit', 'tenant_bind_key', 'tenant_seal_key']) {
      await expect(asRole('ngo_main_system', (tx) => tx.query(`select 1 from ${table} limit 1`))).rejects.toThrow(/permission denied/);
    }
    await expect(asRole('ngo_main_system', (tx) => tx.query(`insert into tenant (key, name) values ('refused', 'Refused')`))).rejects.toThrow(/permission denied/);
    await expect(asRole('ngo_main_system', (tx) => tx.query('delete from tenant'))).rejects.toThrow(/permission denied/);
  });

  it('lets the main system role build and drop managed indexes, and nothing else, through the owner function', async () => {
    const name = `rx_${'ab12'.repeat(5)}`;
    const create = `create unique index if not exists ${name} on record (tenant_id, lower(data->>'email')) where type_key = 'member' and deleted_at is null`;
    // The role owns nothing, so it cannot run the statement itself.
    await expect(asRole('ngo_main_system', (tx) => tx.query(create))).rejects.toThrow(/must be owner/);
    await asRole('ngo_main_system', (tx) => tx.query('select app_managed_index_ddl($1)', [create]));
    await expect(asRole('ngo_main_system', (tx) => tx.query('select 1 from pg_indexes where indexname = $1 and schemaname = current_schema()', [name]))).resolves.toHaveLength(1);
    // Concurrent builds are refused inside a function; the index manager then runs the plain form.
    await expect(asRole('ngo_main_system', (tx) => tx.query('select app_managed_index_ddl($1)', [create.replace('index if', 'index concurrently if')]))).rejects.toThrow(/concurrently/i);
    await asRole('ngo_main_system', (tx) => tx.query('select app_managed_index_ddl($1)', [`drop index if exists ${name}`]));
    await expect(asRole('ngo_main_system', (tx) => tx.query('select 1 from pg_indexes where indexname = $1 and schemaname = current_schema()', [name]))).resolves.toHaveLength(0);

    for (const statement of [
      'drop table record',
      `drop index tenant_pkey`,
      `create index rx_${'0'.repeat(20)} on tenant (id)`,
      `create index rx_${'0'.repeat(20)} on record (tenant_id, (data->>'a'); drop table tenant) where type_key = 'x' and deleted_at is null`,
      `create index rx_${'0'.repeat(20)} on record (tenant_id, (data->>'a')) where type_key = 'x' or true`,
      `drop index if exists rx_${'0'.repeat(20)}; drop table tenant`,
    ]) {
      await expect(asRole('ngo_main_system', (tx) => tx.query('select app_managed_index_ddl($1)', [statement]))).rejects.toThrow(/managed index statements only/);
    }
    await expect(asRole('ngo_main_runtime', (tx) => tx.query('select app_managed_index_ddl($1)', [`drop index if exists ${name}`]))).rejects.toThrow(/permission denied/);
    await expect(asRole('ngo_operator', (tx) => tx.query('select app_managed_index_ddl($1)', [`drop index if exists ${name}`]))).rejects.toThrow(/permission denied/);
  });

  it('lets the operator role run onboarding and lifecycle writes, and nothing of the main server', async () => {
    const operator = asServingRole('ngo_operator');
    const actor = {
      display: 'Release operator', operatorId: null, issuer: null, subject: null, permission: null, authTime: null,
      assurance: null, amr: null, acr: null, sessionId: null, stepUpId: null,
    };
    const { organisations, tenants, signIn } = ownerCapabilities(operator);
    await organisations.startOnboarding({ requestId: '00000000-0000-4000-8000-000000000001', code: 'operator-made', input: {}, inputSha256: 'a'.repeat(64), operator: actor });
    const created = await organisations.createTenant('00000000-0000-4000-8000-000000000001', actor, {
      key: 'operator-made', name: 'Operator made', legalName: 'Operator made Trust', region: 'IN', defaultLanguage: 'en',
    });
    await organisations.activate('00000000-0000-4000-8000-000000000001', actor);
    await expect(tenants.activeIdByKey('operator-made')).resolves.toBe(created);
    await expect(signIn.authPolicy(created)).resolves.toMatchObject({ passwordEnabled: true });
    await expect(organisations.transition(created, ['active'], 'suspended', actor, 'organisation.suspend', 'test')).resolves.toBe(true);
    await organisations.recordChange(created, actor, 'organisation.sign-in', { changed: true });
    await expect(organisations.audit({ tenantId: created }, 10)).resolves.not.toHaveLength(0);

    for (const table of ['outbox_event', 'email_code', 'passkey_credential', 'record', 'tenant_bind_key']) {
      await expect(asRole('ngo_operator', (tx) => tx.query(`select 1 from ${table} limit 1`))).rejects.toThrow(/permission denied/);
    }
  });
});

describe('operator audit boundary', () => {
  it('allows structured append-only evidence without exposing it to tenant roles', async () => {
    const [operator] = await asRole('ngo_operator', (tx) =>
      tx.query<{ id: string }>(`insert into operator_account (display_name) values ('Release operator') returning id`),
    );
    const [audit] = await asRole('ngo_operator', (tx) =>
      tx.query<{ id: string }>(
        `insert into platform_audit
           (operator, operator_account_id, issuer, subject, display_snapshot, permission, action)
         values ('legacy-compatible', $1, 'https://issuer.test', 'operator-1', 'Release operator', 'status', 'organisation.status')
         returning id::text`,
        [operator!.id],
      ),
    );
    await expect(asRole('ngo_operator', (tx) => tx.query(`update platform_audit set action = 'changed' where id = $1`, [audit!.id]))).rejects.toThrow(
      /permission denied/,
    );
    await expect(asRole('app_runtime', (tx) => tx.query('select operator_account_id from platform_audit'))).rejects.toThrow(/permission denied/);
  });

  it('requires complete disable and revoke attribution', async () => {
    const [first] = await asRole('ngo_operator', (tx) =>
      tx.query<{ id: string }>(`insert into operator_account (display_name) values ('First operator') returning id`),
    );
    const [second] = await asRole('ngo_operator', (tx) =>
      tx.query<{ id: string }>(`insert into operator_account (display_name, created_by) values ('Second operator', $1) returning id`, [first!.id]),
    );
    await expect(
      asRole('ngo_operator', (tx) => tx.query(`update operator_account set status = 'disabled', disabled_at = now() where id = $1`, [second!.id])),
    ).rejects.toThrow(/check constraint/);
    await asRole('ngo_operator', (tx) =>
      tx.query(`update operator_account set status = 'disabled', disabled_at = now(), disabled_by = $2 where id = $1`, [second!.id, first!.id]),
    );
    await asRole('ngo_operator', (tx) => tx.query(`insert into operator_grant (operator_id, action, granted_by) values ($1, 'status', $2)`, [second!.id, first!.id]));
    await expect(asRole('ngo_operator', (tx) => tx.query(`update operator_grant set revoked_at = now() where operator_id = $1`, [second!.id]))).rejects.toThrow(
      /check constraint/,
    );
    await asRole('ngo_operator', (tx) =>
      tx.query(`update operator_grant set revoked_at = now(), revoked_by = $2 where operator_id = $1`, [second!.id, first!.id]),
    );
  });
});
