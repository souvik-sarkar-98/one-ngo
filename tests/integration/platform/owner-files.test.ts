import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '@onengo/server/http/server.js';
import type { Actor } from '../../../packages/platform/src/infrastructure/postgres/db.js';
import { admin, completeIdentity, createWorld, type TestWorld } from '../../support/platform/helpers.js';

/**
 * Files held by login accounts (people) and money accounts: the slots each takes, who may change them, and
 * one file shared between a person and an account.
 */

let w: TestWorld;
let app: FastifyInstance;
let ravi: string;
let raviActor: Actor;

const stranger: Actor = { id: 'stranger-2', roles: [], permissions: [] };
const reader: Actor = { id: 'reader-1', roles: [], permissions: ['people:read'] };
const hr: Actor = { id: 'hr-1', roles: [], permissions: ['members:manage', 'people:read'] };
const ACCOUNT = 'statements';

function png(): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr.writeUInt8(8, 8);
  ihdr.writeUInt8(6, 9);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([0, 0, 0, 13]), Buffer.from('IHDR'), ihdr, Buffer.alloc(4)]);
}
const pdf = () => Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n', 'latin1');

const headers = (actor: Actor, tenant: 'ngoA' | 'ngoB' = 'ngoA') => ({ 'x-dev-tenant': tenant === 'ngoA' ? w.ngoA : w.ngoB, 'x-dev-actor': JSON.stringify(actor) });

async function upload(actor: Actor, body: Buffer, name: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/files',
    headers: { ...headers(actor), 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(name) },
    payload: body,
  });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string };
}

const get = (actor: Actor, url: string, tenant?: 'ngoA' | 'ngoB') => app.inject({ method: 'GET', url, headers: headers(actor, tenant) });
const put = (actor: Actor, url: string, fileIds: unknown) =>
  app.inject({ method: 'PUT', url, headers: { ...headers(actor), 'content-type': 'application/json' }, payload: JSON.stringify({ fileIds }) });

interface SlotBody { slots: { key: string; files: { id: string }[] }[] }
const slot = (body: SlotBody, key: string) => body.slots.find((s) => s.key === key)!.files.map((f) => f.id);

async function deletedAt(id: string) {
  const [row] = await w.platform.db.withTenant(w.ngoA, (tx) => tx.query<{ deleted_at: Date | null }>(`select deleted_at from file_object where id = $1`, [id]));
  return row!.deleted_at;
}

beforeAll(async () => {
  w = await createWorld({ autoRunJobs: false });
  app = buildServer(w.platform, { devAuth: true });
  await completeIdentity(w, w.ngoA);
  await w.platform.moneyAccounts.open(w.as(w.ngoA), { key: ACCOUNT, name: 'Statements bank', kind: 'bank' });
  ravi = (await w.platform.people.add(w.as(w.ngoA), { email: 'ravi.files@example.org', displayName: 'Ravi Files', roles: [] })).userId;
  raviActor = { id: ravi, roles: [], permissions: [] };
}, 120_000);

afterAll(async () => {
  await app.close();
  await w.close();
});

describe('login account files', () => {
  it('lets a person set their own photo, and keeps the photo slot to images', async () => {
    const photo = await upload(raviActor, png(), 'me.png');
    const res = await put(raviActor, `/api/people/${ravi}/files/photo`, [photo.id]);
    expect(res.statusCode).toBe(200);
    expect(slot(res.json(), 'photo')).toEqual([photo.id]);
    expect(slot((await get(raviActor, `/api/people/${ravi}/files`)).json(), 'photo')).toEqual([photo.id]);

    const doc = await upload(raviActor, pdf(), 'me.pdf');
    const refused = await put(raviActor, `/api/people/${ravi}/files/photo`, [doc.id]);
    expect(refused.statusCode).toBe(422);
    expect(refused.json().code).toBe('validation_failed');
    expect(slot((await get(raviActor, `/api/people/${ravi}/files`)).json(), 'photo')).toEqual([photo.id]);
  });

  it('refuses a change by someone who is neither the person nor manages members, and a listing without people:read', async () => {
    const mine = await upload(raviActor, png(), 'mine2.png');
    expect((await put(stranger, `/api/people/${ravi}/files/photo`, [mine.id])).statusCode).toBe(403);
    expect((await get(stranger, `/api/people/${ravi}/files`)).statusCode).toBe(403);
    expect((await get(reader, `/api/people/${ravi}/files`)).statusCode).toBe(200);
    expect((await put(reader, `/api/people/${ravi}/files/photo`, [mine.id])).statusCode).toBe(403);
    expect((await put(hr, `/api/people/${ravi}/files/photo`, [mine.id])).statusCode).toBe(422);
  });

  it('refuses a file the caller did not upload and nothing holds yet', async () => {
    const adminFile = await upload(admin, png(), 'admin.png');
    const res = await put(raviActor, `/api/people/${ravi}/files/photo`, [adminFile.id]);
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe('Some files cannot be attached.');
  });

  it('answers an unknown person and an unknown slot clearly, and hides people from another organisation', async () => {
    const unknown = '00000000-0000-4000-8000-000000000000';
    expect((await get(admin, `/api/people/${unknown}/files`)).json().message).toBe('Member not found.');
    expect((await put(raviActor, `/api/people/${ravi}/files/passport`, [])).json().message).toBe('Unknown file slot.');
    expect((await get(admin, `/api/people/${ravi}/files`, 'ngoB')).statusCode).toBe(404);
  });
});

describe('money account files', () => {
  it('shares one file between a person and an account, and keeps it while either holds it', async () => {
    const doc = await upload(admin, pdf(), 'statement-jan.pdf');
    expect((await put(admin, `/api/people/${ravi}/files/idProof`, [doc.id])).statusCode).toBe(200);
    const account = await put(admin, `/api/money/accounts/${ACCOUNT}/files/statement`, [doc.id]);
    expect(account.statusCode).toBe(200);
    expect(slot(account.json(), 'statement')).toEqual([doc.id]);

    expect((await put(admin, `/api/people/${ravi}/files/idProof`, [])).statusCode).toBe(200);
    expect(slot((await get(admin, `/api/money/accounts/${ACCOUNT}/files`)).json(), 'statement')).toEqual([doc.id]);
    expect(await deletedAt(doc.id)).toBeNull();
    expect((await get(admin, `/api/files/${doc.id}`)).statusCode).toBe(200);
  });

  it('needs money account permissions to read or change an account', async () => {
    expect((await get(stranger, `/api/money/accounts/${ACCOUNT}/files`)).statusCode).toBe(403);
    expect((await put(hr, `/api/money/accounts/${ACCOUNT}/files/statement`, [])).statusCode).toBe(403);
  });

  it('answers an unknown account clearly', async () => {
    expect((await get(admin, '/api/money/accounts/no-such-account/files')).json().message).toBe('Account not found.');
  });
});

describe('erasure', () => {
  it("removes a person's file links with the person; a file an account still holds keeps its bytes", async () => {
    const eraser: Actor = { id: 'dpo-2', roles: ['privacy'], permissions: ['privacy:erase'] };
    const photo = await upload(raviActor, png(), 'erase-me.png');
    expect((await put(raviActor, `/api/people/${ravi}/files/photo`, [photo.id])).statusCode).toBe(200);
    const doc = await upload(admin, pdf(), 'statement-feb.pdf');
    await put(admin, `/api/money/accounts/${ACCOUNT}/files/statement`, [doc.id]);
    await put(admin, `/api/people/${ravi}/files/idProof`, [doc.id]);

    await w.platform.people.suspend(w.as(w.ngoA), ravi);
    await w.platform.privacy.erase(w.as(w.ngoA, eraser), { subjectKind: 'member', subjectId: ravi });

    const [left] = await w.platform.db.withTenant(w.ngoA, (tx) =>
      tx.query<{ n: number }>(`select count(*)::int as n from file_link where member_user_id = $1`, [ravi]),
    );
    expect(left!.n).toBe(0);
    const [photoRow] = await w.platform.db.withTenant(w.ngoA, (tx) => tx.query<{ name: string }>(`select name from file_object where id = $1`, [photo.id]));
    expect(photoRow!.name).toBe('erased');
    expect(slot((await get(admin, `/api/money/accounts/${ACCOUNT}/files`)).json(), 'statement')).toEqual([doc.id]);
    expect(await deletedAt(doc.id)).toBeNull();
  });
});
