import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '@onengo/server/http/server.js';
import type { ProfileView } from '../../../packages/platform/src/application/migration/migration-service.js';
import type { Actor } from '../../../packages/platform/src/infrastructure/postgres/db.js';
import { createWorld, type TestWorld } from '../../support/platform/helpers.js';

/** Renaming a data migration: allowed until it is done; the files, mappings, check and run are left as they are. */

let w: TestWorld;
let app: FastifyInstance;
let migrator: Actor;

const CSV = ['Id,Name,City', 'D-1,Asha,Pune'].join('\r\n');
const MAP = { targets: [{ key: 'p', type: 'patron', oldId: 'Id', fields: { name: 'Name', city: 'City' } }] };

async function member(name: string, permissions: string[]): Promise<Actor> {
  const [u] = await w.platform.db.asSystem((tx) =>
    tx.query<{ id: string }>(`insert into app_user (email, display_name) values ($1, $2) returning id`, [`${name}@example.org`, name]),
  );
  await w.platform.db.asSystem(async (tx) => {
    await tx.query(`insert into tenant_member (tenant_id, user_id) values ($1, $2)`, [w.ngoA, u!.id]);
    await tx.query(`insert into role (tenant_id, key, label, permissions) values ($1, $2, $2, $3::text[])`, [w.ngoA, `held-${name}`, permissions]);
    await tx.query(`insert into role_assignment (tenant_id, user_id, role_key) values ($1, $2, $3)`, [w.ngoA, u!.id, `held-${name}`]);
  });
  return { id: u!.id, roles: [], permissions };
}
const headers = (actor: Actor, tenant = w.ngoA) => ({ 'x-dev-tenant': tenant, 'x-dev-actor': JSON.stringify(actor) });
const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown, actor = migrator, tenant = w.ngoA) =>
  app.inject({ method, url, headers: headers(actor, tenant), ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
async function ok(res: Awaited<ReturnType<typeof call>>, status = 200): Promise<ProfileView> {
  expect(res.statusCode, res.body).toBe(status);
  return res.json() as ProfileView;
}
const sql = async <T extends object>(text: string, args: unknown[] = []) => w.platform.db.asSystem((tx) => tx.query<T>(text, args));
const count = async (text: string, args: unknown[] = []) => Number((await sql<{ n: number }>(text, args))[0]!.n);

/** A profile with one mapped file, not yet checked. */
async function draft(name: string): Promise<ProfileView> {
  const id = (await ok(await call('POST', '/api/migrations', { name }), 201)).id;
  const view = await ok(
    await app.inject({ method: 'POST', url: `/api/migrations/${id}/sources`, headers: { ...headers(migrator), 'content-type': 'text/csv', 'x-file-name': 'donors.csv' }, payload: Buffer.from(CSV) }),
    201,
  );
  return ok(await call('PUT', `/api/migrations/${id}/sources/${view.sources[0]!.id}/mapping`, MAP));
}
async function checked(name: string): Promise<ProfileView> {
  const view = await draft(name);
  await ok(await call('POST', `/api/migrations/${view.id}/check`), 202);
  await w.platform.jobs.runOnce();
  return ok(await call('GET', `/api/migrations/${view.id}`));
}
async function finished(name: string): Promise<ProfileView> {
  const view = await checked(name);
  await ok(await call('POST', `/api/migrations/${view.id}/run`), 202);
  await w.platform.jobs.runOnce();
  return ok(await call('GET', `/api/migrations/${view.id}`));
}

beforeAll(async () => {
  w = await createWorld({ autoRunJobs: false });
  app = buildServer(w.platform, { devAuth: true });
  migrator = await member('renamer', ['data:migrate', 'record:patron:*']);
  await w.platform.definitions.saveDraft(w.as(w.ngoA), 'recordType', {
    key: 'patron',
    label: 'Patron',
    titleField: 'name',
    fields: [
      { key: 'name', label: 'Name', type: 'text', required: true },
      { key: 'city', label: 'City', type: 'text' },
    ],
  } as never);
  await w.platform.definitions.publish(w.as(w.ngoA), 'recordType', 'patron');
});
afterAll(async () => {
  await app?.close();
  await w?.close();
});

describe('renaming a migration that is not done', () => {
  it('renames a draft and keeps its files and mapping', async () => {
    const view = await draft('Old name');
    const renamed = await ok(await call('PATCH', `/api/migrations/${view.id}`, { name: 'New name' }));
    expect(renamed).toMatchObject({ id: view.id, name: 'New name', status: 'draft' });
    expect(renamed.sources).toEqual(view.sources);
    expect((await ok(await call('GET', `/api/migrations/${view.id}`))).name).toBe('New name');
    const listed = (await call('GET', '/api/migrations')).json() as { items: { id: string; name: string }[] };
    expect(listed.items.find((p) => p.id === view.id)!.name).toBe('New name');
  });

  it('keeps the check when a checked migration is renamed, so it stays checked and runnable', async () => {
    const view = await checked('Checked');
    const renamed = await ok(await call('PATCH', `/api/migrations/${view.id}`, { name: 'Checked again' }));
    expect(renamed).toMatchObject({ name: 'Checked again', status: 'checked', check: view.check });
    expect(renamed.sources).toEqual(view.sources);
    const ran = await ok(await call('POST', `/api/migrations/${view.id}/run`), 202);
    expect(ran.status).toBe('running');
    await w.platform.jobs.runOnce();
    expect((await ok(await call('GET', `/api/migrations/${view.id}`))).status).toBe('done');
  });

  it('renames a failed migration', async () => {
    const view = await checked('Cancelled');
    await ok(await call('POST', `/api/migrations/${view.id}/run`), 202);
    await ok(await call('POST', `/api/migrations/${view.id}/cancel`));
    await w.platform.jobs.runOnce();
    expect((await ok(await call('GET', `/api/migrations/${view.id}`))).status).toBe('failed');
    const renamed = await ok(await call('PATCH', `/api/migrations/${view.id}`, { name: 'Cancelled, renamed' }));
    expect(renamed).toMatchObject({ name: 'Cancelled, renamed', status: 'failed' });
  });

  it('trims the name and writes an audit event with the old and new names', async () => {
    const view = await draft('Trim me');
    await ok(await call('PATCH', `/api/migrations/${view.id}`, { name: '  Trimmed  ' }));
    const audit = await sql<{ actor_id: string; after: { from: string; name: string } }>(
      `select actor_id, after from audit_event where action = 'migration.renamed' and entity_id = $1`,
      [view.id],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_id: migrator.id, after: { from: 'Trim me', name: 'Trimmed' } });
  });
});

describe('refusals', () => {
  it('refuses a running migration and keeps its name', async () => {
    const view = await checked('Busy');
    await ok(await call('POST', `/api/migrations/${view.id}/run`), 202);
    const res = await call('PATCH', `/api/migrations/${view.id}`, { name: 'Renamed while running' });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().message).toMatch(/running/);
    expect((await ok(await call('GET', `/api/migrations/${view.id}`))).name).toBe('Busy');
    await w.platform.jobs.runOnce();
  });

  it('refuses a done migration and keeps its name and audit history', async () => {
    const view = await finished('Finished');
    const res = await call('PATCH', `/api/migrations/${view.id}`, { name: 'Renamed when done' });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().message).toMatch(/cannot be renamed/);
    expect((await ok(await call('GET', `/api/migrations/${view.id}`))).name).toBe('Finished');
    expect(await count(`select count(*)::int as n from audit_event where action = 'migration.renamed' and entity_id = $1`, [view.id])).toBe(0);
  });

  it('refuses an empty, too long or non-text name and changes nothing', async () => {
    const view = await draft('Keep');
    for (const name of ['', '   ', 'x'.repeat(121), 7, null]) {
      const res = await call('PATCH', `/api/migrations/${view.id}`, { name });
      expect(res.statusCode, `${String(name)} ${res.body}`).toBe(422);
    }
    expect((await ok(await call('GET', `/api/migrations/${view.id}`))).name).toBe('Keep');
  });

  it('needs the migration permission', async () => {
    const view = await draft('Guarded');
    const other = await member('nomigrate', ['record:patron:*']);
    expect((await call('PATCH', `/api/migrations/${view.id}`, { name: 'Nope' }, other)).statusCode).toBe(403);
    expect((await ok(await call('GET', `/api/migrations/${view.id}`))).name).toBe('Guarded');
  });

  it("does not rename another organisation's migration", async () => {
    const view = await draft('Mine');
    const outsider: Actor = { id: migrator.id, roles: [], permissions: ['data:migrate'] };
    const res = await call('PATCH', `/api/migrations/${view.id}`, { name: 'Theirs' }, outsider, w.ngoB);
    expect([403, 404]).toContain(res.statusCode);
    expect((await ok(await call('GET', `/api/migrations/${view.id}`))).name).toBe('Mine');
  });

  it('answers 404 for a migration that is not there', async () => {
    expect((await call('PATCH', '/api/migrations/00000000-0000-4000-8000-000000000000', { name: 'Ghost' })).statusCode).toBe(404);
  });
});
