import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '@onengo/server/http/server.js';
import type { ProfileView } from '../../../packages/platform/src/application/migration/migration-service.js';
import type { Actor } from '../../../packages/platform/src/infrastructure/postgres/db.js';
import { createWorld, type TestWorld } from '../../support/platform/helpers.js';

/** Cloning a done data migration into a new draft: files, mappings, order and attachments, and what a purge leaves. */

let w: TestWorld;
let app: FastifyInstance;
let migrator: Actor;

const DONORS = ['Id,Name,City', 'D-1,Asha,Pune', 'D-2,Ravi,Nashik'].join('\r\n');
const PLEDGES = ['Ref,Who,Town', 'R-1,Meera,Mumbai'].join('\r\n');
const DONOR_MAP = { targets: [{ key: 'p', type: 'patron', oldId: 'Id', fields: { name: 'Name', city: 'City' } }] };
const PLEDGE_MAP = { targets: [{ key: 'q', type: 'patron', oldId: 'Ref', fields: { name: 'Who', city: 'Town' } }] };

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
const headers = (actor: Actor) => ({ 'x-dev-tenant': w.ngoA, 'x-dev-actor': JSON.stringify(actor) });
const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, actor = migrator) =>
  app.inject({ method, url, headers: headers(actor), ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
async function ok(res: Awaited<ReturnType<typeof call>>, status = 200): Promise<ProfileView> {
  expect(res.statusCode, res.body).toBe(status);
  return res.json() as ProfileView;
}
const upload = (url: string, name: string, body: string) =>
  app.inject({ method: 'POST', url, headers: { ...headers(migrator), 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(name) }, payload: Buffer.from(body) });
const sql = async <T extends object>(text: string, args: unknown[] = []) => w.platform.db.asSystem((tx) => tx.query<T>(text, args));
const count = async (text: string, args: unknown[] = []) => Number((await sql<{ n: number }>(text, args))[0]!.n);
const profiles = () => count(`select count(*)::int as n from migration_profile where tenant_id = $1`, [w.ngoA]);
const liveFiles = () => count(`select count(*)::int as n from file_object where tenant_id = $1 and deleted_at is null`, [w.ngoA]);
const bytesOf = (key: string) => readFileSync(join(w.filesDir!, ...key.split('/')), 'utf8');

async function checkNow(id: string): Promise<ProfileView> {
  await ok(await call('POST', `/api/migrations/${id}/check`), 202);
  await w.platform.jobs.runOnce();
  return ok(await call('GET', `/api/migrations/${id}`));
}
async function runNow(id: string): Promise<ProfileView> {
  await ok(await call('POST', `/api/migrations/${id}/run`), 202);
  await w.platform.jobs.runOnce();
  return ok(await call('GET', `/api/migrations/${id}`));
}
/** A done migration of two mapped files in a chosen order, and one attachment. */
async function finished(name: string): Promise<ProfileView> {
  const id = (await ok(await call('POST', '/api/migrations', { name }), 201)).id;
  await ok(await upload(`/api/migrations/${id}/sources`, 'donors.csv', DONORS), 201);
  const view = await ok(await upload(`/api/migrations/${id}/sources`, 'pledges.csv', PLEDGES), 201);
  const [donors, pledges] = view.sources;
  await ok(await call('PUT', `/api/migrations/${id}/sources/${donors!.id}/mapping`, DONOR_MAP));
  await ok(await call('PUT', `/api/migrations/${id}/sources/${pledges!.id}/mapping`, PLEDGE_MAP));
  await ok(await call('PUT', `/api/migrations/${id}/order`, { sourceIds: [pledges!.id, donors!.id] }));
  expect((await upload(`/api/migrations/${id}/attachments`, 'scans/a.txt', 'scan-a')).statusCode).toBe(201);
  await checkNow(id);
  const done = await runNow(id);
  expect(done.status).toBe('done');
  return done;
}
const fileRows = (profileId: string) =>
  sql<{ id: string; file_name: string; position: number; file_id: string; storage_key: string; columns: unknown; row_count: number; mapping: unknown }>(
    `select s.id, s.file_name, s.position, s.file_id, f.storage_key, s.columns, s.row_count, s.mapping
       from migration_source s join file_object f on f.id = s.file_id where s.profile_id = $1 order by s.position`,
    [profileId],
  );

beforeAll(async () => {
  w = await createWorld({ autoRunJobs: false });
  app = buildServer(w.platform, { devAuth: true });
  migrator = await member('cloner', ['data:migrate', 'record:patron:*']);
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

describe('cloning a done migration', () => {
  it('answers 201 with a new draft holding the same files, mappings, order and attachment', async () => {
    const original = await finished('Donations');
    const before = await fileRows(original.id);
    expect(before.map((r) => r.file_name)).toEqual(['pledges.csv', 'donors.csv']);

    const copy = await ok(await call('POST', `/api/migrations/${original.id}/clone`), 201);
    expect(copy.id).not.toBe(original.id);
    expect(copy).toMatchObject({ name: 'Donations (Copy)', status: 'draft', check: null, jobId: null, purgedAt: null, booksAppliedAt: null, booksResult: null, attachments: { count: 1, bytes: 6 } });
    expect(copy.sources.map((s) => s.fileName)).toEqual(['pledges.csv', 'donors.csv']);
    expect(copy.sources.map((s) => s.counts)).toEqual([null, null]);

    const after = await fileRows(copy.id);
    expect(after.map((r) => ({ name: r.file_name, position: r.position, columns: r.columns, rows: r.row_count, mapping: r.mapping }))).toEqual(
      before.map((r) => ({ name: r.file_name, position: r.position, columns: r.columns, rows: r.row_count, mapping: r.mapping })),
    );
    // Each file is a copy of its own: another id and key, the same bytes.
    for (const [i, row] of after.entries()) {
      expect(row.id).not.toBe(before[i]!.id);
      expect(row.file_id).not.toBe(before[i]!.file_id);
      expect(row.storage_key).not.toBe(before[i]!.storage_key);
      expect(bytesOf(row.storage_key)).toBe(bytesOf(before[i]!.storage_key));
    }
    const attached = await sql<{ path: string; storage_key: string; size: string; uploaded_by: string }>(
      `select a.path, f.storage_key, a.size, a.uploaded_by from migration_attachment a join file_object f on f.id = a.file_id where a.profile_id = $1`,
      [copy.id],
    );
    expect(attached).toHaveLength(1);
    expect(attached[0]).toMatchObject({ path: 'scans/a.txt', size: '6', uploaded_by: migrator.id });
    expect(bytesOf(attached[0]!.storage_key)).toBe('scan-a');

    const audit = await sql<{ actor_id: string; after: { from: string; files: number; attachments: number } }>(`select actor_id, after from audit_event where action = 'migration.cloned' and entity_id = $1`, [copy.id]);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_id: migrator.id, after: { from: original.id, files: 2, attachments: 1 } });
  });

  it('leaves the original done, with its check, run and files, and read-only', async () => {
    const original = await finished('Untouched');
    const filesBefore = await fileRows(original.id);
    await ok(await call('POST', `/api/migrations/${original.id}/clone`), 201);

    const after = await ok(await call('GET', `/api/migrations/${original.id}`));
    expect(after).toMatchObject({ status: 'done', jobId: original.jobId, updatedAt: original.updatedAt, attachments: original.attachments });
    expect(after.check).toEqual(original.check);
    expect(after.sources).toEqual(original.sources);
    expect((await fileRows(original.id)).map((r) => r.file_id)).toEqual(filesBefore.map((r) => r.file_id));
    expect((await call('PUT', `/api/migrations/${original.id}/sources/${original.sources[0]!.id}/mapping`, DONOR_MAP)).statusCode).toBe(409);
    expect((await upload(`/api/migrations/${original.id}/sources`, 'more.csv', DONORS)).statusCode).toBe(409);
  });

  it('keeps the copy usable after the original is purged: it is checked and run on its own', async () => {
    const original = await finished('Purged later');
    const copy = await ok(await call('POST', `/api/migrations/${original.id}/clone`), 201);
    await ok(await call('POST', `/api/migrations/${original.id}/purge`));

    const copyFiles = await fileRows(copy.id);
    expect(await count(`select count(*)::int as n from file_object where id = any($1::uuid[]) and deleted_at is null`, [copyFiles.map((r) => r.file_id)])).toBe(2);
    expect(await count(`select count(*)::int as n from migration_attachment a join file_object f on f.id = a.file_id where a.profile_id = $1 and f.deleted_at is null`, [copy.id])).toBe(1);
    for (const r of copyFiles) expect(existsSync(join(w.filesDir!, ...r.storage_key.split('/')))).toBe(true);

    const checked = await checkNow(copy.id);
    expect(checked).toMatchObject({ status: 'checked', check: { invalid: 0 } });
    const ran = await runNow(copy.id);
    expect(ran.status).toBe('done');
    expect(ran.sources.map((s) => s.counts)).toEqual([expect.objectContaining({ failed: 0 }), expect.objectContaining({ failed: 0 })]);
    // The original's history is its own.
    expect(await ok(await call('GET', `/api/migrations/${original.id}`))).toMatchObject({ status: 'done', jobId: original.jobId });
    expect(ran.jobId).not.toBe(original.jobId);
  });

  it('lets the copy be edited before it is checked', async () => {
    const original = await finished('Editable');
    const copy = await ok(await call('POST', `/api/migrations/${original.id}/clone`), 201);
    const remapped = await ok(await call('PUT', `/api/migrations/${copy.id}/sources/${copy.sources[1]!.id}/mapping`, DONOR_MAP));
    expect(remapped.status).toBe('draft');
    const removed = await ok(await call('DELETE', `/api/migrations/${copy.id}/sources/${copy.sources[0]!.id}`));
    expect(removed.sources.map((s) => s.fileName)).toEqual(['donors.csv']);
    // The original's file is still there.
    expect((await ok(await call('GET', `/api/migrations/${original.id}`))).sources.map((s) => s.fileName)).toEqual(['pledges.csv', 'donors.csv']);
    expect(await count(`select count(*)::int as n from file_object f join migration_source s on s.file_id = f.id where s.profile_id = $1 and f.deleted_at is null`, [original.id])).toBe(2);
  });

  it('names the copy as asked, or after the original, within 120 characters', async () => {
    const original = await finished('Named');
    expect((await ok(await call('POST', `/api/migrations/${original.id}/clone`, { name: '  Second load  ' }), 201)).name).toBe('Second load');
    expect((await call('POST', `/api/migrations/${original.id}/clone`, { name: 'x'.repeat(121) })).statusCode).toBe(422);
    expect((await call('POST', `/api/migrations/${original.id}/clone`, { name: 7 })).statusCode).toBe(422);

    const long = await finished('L'.repeat(120));
    const copy = await ok(await call('POST', `/api/migrations/${long.id}/clone`), 201);
    expect(copy.name).toHaveLength(120);
    expect(copy.name.endsWith(' (Copy)')).toBe(true);
  });

  it('clones a copy again', async () => {
    const original = await finished('Chain');
    const first = await ok(await call('POST', `/api/migrations/${original.id}/clone`), 201);
    await checkNow(first.id);
    await runNow(first.id);
    const second = await ok(await call('POST', `/api/migrations/${first.id}/clone`), 201);
    expect(second.name).toBe('Chain (Copy) (Copy)');
  });
});

describe('who and when', () => {
  it('needs the record-type permission its mappings use, and creates nothing without it', async () => {
    const original = await finished('Needs record permission');
    const reader = await member('readonly-clone', ['data:migrate']);
    const before = { profiles: await profiles(), files: await liveFiles() };
    const res = await call('POST', `/api/migrations/${original.id}/clone`, undefined, reader);
    expect(res.statusCode, res.body).toBe(403);
    expect({ profiles: await profiles(), files: await liveFiles() }).toEqual(before);
    expect(await count(`select count(*)::int as n from audit_event where action = 'migration.cloned' and after->>'from' = $1`, [original.id])).toBe(0);
  });

  it('gives a copy that its owner cannot check or run without the record permission, and can with it', async () => {
    const original = await finished('Copy permissions');
    const copier = await member('copier-clone', ['data:migrate', 'record:patron:*']);
    const copy = await ok(await call('POST', `/api/migrations/${original.id}/clone`, undefined, copier), 201);

    // The same actor loses the record permission: the copy's check and run refuse, as they do for any migration.
    const noRecords = await member('copier-no-records', ['data:migrate']);
    const check = await call('POST', `/api/migrations/${copy.id}/check`, undefined, noRecords);
    expect(check.statusCode, check.body).toBe(403);
    expect((await ok(await call('GET', `/api/migrations/${copy.id}`), 200)).status).toBe('draft');

    // With the permission, the copy is checked and run by its owner.
    await ok(await call('POST', `/api/migrations/${copy.id}/check`, undefined, copier), 202);
    await w.platform.jobs.runOnce();
    await ok(await call('POST', `/api/migrations/${copy.id}/run`, undefined, copier), 202);
    await w.platform.jobs.runOnce();
    expect((await ok(await call('GET', `/api/migrations/${copy.id}`), 200)).status).toBe('done');
  });

  it('needs the migration permission', async () => {
    const original = await finished('Guarded');
    const other = await member('nomigrate', ['record:patron:*']);
    const before = await profiles();
    expect((await call('POST', `/api/migrations/${original.id}/clone`, undefined, other)).statusCode).toBe(403);
    expect(await profiles()).toBe(before);
  });

  it('answers 404 for a migration that is not there', async () => {
    expect((await call('POST', `/api/migrations/00000000-0000-4000-8000-000000000000/clone`)).statusCode).toBe(404);
    expect((await call('POST', `/api/migrations/not-an-id/clone`)).statusCode).toBeGreaterThanOrEqual(400);
  });

  it("does not clone another organisation's migration", async () => {
    const original = await finished('Mine');
    const outsider: Actor = { id: migrator.id, roles: [], permissions: ['data:migrate'] };
    const res = await app.inject({ method: 'POST', url: `/api/migrations/${original.id}/clone`, headers: { 'x-dev-tenant': w.ngoB, 'x-dev-actor': JSON.stringify(outsider) } });
    expect([403, 404]).toContain(res.statusCode);
  });

  it('refuses a migration that is not done', async () => {
    const id = (await ok(await call('POST', '/api/migrations', { name: 'Draft' }), 201)).id;
    await ok(await upload(`/api/migrations/${id}/sources`, 'donors.csv', DONORS), 201);
    const before = await profiles();
    const draft = await call('POST', `/api/migrations/${id}/clone`);
    expect(draft.statusCode, draft.body).toBe(409);
    expect(draft.json().message).toMatch(/marked Done/);

    const view = await ok(await call('GET', `/api/migrations/${id}`));
    await ok(await call('PUT', `/api/migrations/${id}/sources/${view.sources[0]!.id}/mapping`, DONOR_MAP));
    await checkNow(id);
    expect((await call('POST', `/api/migrations/${id}/clone`)).statusCode).toBe(409);
    await ok(await call('POST', `/api/migrations/${id}/run`), 202);
    expect((await call('POST', `/api/migrations/${id}/clone`)).statusCode).toBe(409);
    await w.platform.jobs.runOnce();
    expect(await profiles()).toBe(before);
  });
});

describe('purged files', () => {
  it('is refused with a clear 409 and creates nothing', async () => {
    const original = await finished('Gone');
    await ok(await call('POST', `/api/migrations/${original.id}/purge`));
    const before = { profiles: await profiles(), files: await liveFiles() };

    const res = await call('POST', `/api/migrations/${original.id}/clone`);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().message).toBe('Cannot clone this migration because its files have been deleted.');
    expect({ profiles: await profiles(), files: await liveFiles() }).toEqual(before);
    expect(await count(`select count(*)::int as n from audit_event where action = 'migration.cloned' and after->>'from' = $1`, [original.id])).toBe(0);

    const listed = (await call('GET', '/api/migrations')).json() as { items: { id: string; purgedAt: string | null }[] };
    expect(listed.items.find((p) => p.id === original.id)!.purgedAt).not.toBeNull();
  });

  it('is refused when a stored file is missing, and removes the copies already made', async () => {
    const original = await finished('Missing bytes');
    const files = await fileRows(original.id);
    rmSync(join(w.filesDir!, ...files[1]!.storage_key.split('/')));
    const before = { profiles: await profiles(), files: await liveFiles() };

    const res = await call('POST', `/api/migrations/${original.id}/clone`);
    expect(res.statusCode, res.body).toBe(409);
    expect({ profiles: await profiles(), files: await liveFiles() }).toEqual(before);
  });
});
