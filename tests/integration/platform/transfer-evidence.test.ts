import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '@onengo/server/http/server.js';
import type { Actor } from '../../../packages/platform/src/infrastructure/postgres/db.js';
import { admin, completeIdentity, createWorld, today, type TestWorld } from '../../support/platform/helpers.js';

/**
 * A money transfer's evidence file: one receipt or screenshot, checked before the transfer posts and kept with it.
 * It is read by whoever may read money accounts, and a file already evidencing a transfer is refused.
 */

let w: TestWorld;
let app: FastifyInstance;

const stranger: Actor = { id: 'stranger-evidence', roles: [], permissions: [] };

function png(): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr.writeUInt8(8, 8);
  ihdr.writeUInt8(6, 9);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([0, 0, 0, 13]), Buffer.from('IHDR'), ihdr, Buffer.alloc(4)]);
}

const pdf = () => Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n', 'latin1');

const headers = (actor: Actor) => ({ 'x-dev-tenant': w.ngoA, 'x-dev-actor': JSON.stringify(actor) });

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

const transfer = (actor: Actor, extra: Record<string, unknown> = {}) =>
  app.inject({
    method: 'POST',
    url: '/api/money/transfers',
    headers: { ...headers(actor), 'content-type': 'application/json' },
    payload: JSON.stringify({ from: 'ev-bank', to: 'ev-cash', amount: '500', date: today(), ...extra }),
  });

const linksOf = (fileId: string) =>
  w.platform.db.withTenant(w.ngoA, (tx) =>
    tx.query<{ transfer_id: string | null; field_key: string }>(`select transfer_id, field_key from file_link where file_id = $1`, [fileId]),
  );

beforeAll(async () => {
  w = await createWorld({ autoRunJobs: false });
  app = buildServer(w.platform, { devAuth: true });
  await completeIdentity(w, w.ngoA);
  await w.platform.moneyAccounts.open(w.as(w.ngoA), { key: 'ev-bank', name: 'Evidence bank', kind: 'bank', allowNegative: true });
  await w.platform.moneyAccounts.open(w.as(w.ngoA), { key: 'ev-cash', name: 'Evidence cash', kind: 'cash' });
}, 120_000);

afterAll(async () => {
  await app.close();
  await w.close();
});

describe('a transfer with its evidence file', () => {
  it('posts the transfer and keeps the receipt with it, readable by whoever reads accounts', async () => {
    const receipt = await upload(admin, png(), 'utr-receipt.png');
    const res = await transfer(admin, { evidenceFileIds: [receipt.id] });
    expect(res.statusCode).toBe(201);

    const links = await linksOf(receipt.id);
    expect(links).toEqual([{ transfer_id: res.json().transferId, field_key: 'evidence' }]);

    const ledger = await app.inject({ method: 'GET', url: '/api/money/accounts/ev-bank/ledger', headers: headers(admin) });
    expect(ledger.statusCode).toBe(200);
    expect(ledger.json().lines.find((l: { transferId: string | null }) => l.transferId === res.json().transferId)).toMatchObject({
      kind: 'transfer',
      evidenceFileId: receipt.id,
    });
    expect((await app.inject({ method: 'GET', url: `/api/files/${receipt.id}`, headers: headers(admin) })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/api/files/${receipt.id}`, headers: headers(stranger) })).statusCode).not.toBe(200);
  });

  it('refuses a file that is not an image or PDF, one nobody uploaded for it, and more than one file', async () => {
    const sheet = await upload(admin, Buffer.from('date,amount\n2026-12-08,500\n'), 'ledger.csv');
    const refusedKind = await transfer(admin, { evidenceFileIds: [sheet.id] });
    expect(refusedKind.statusCode).toBe(422);
    expect(refusedKind.json().code).toBe('validation_failed');

    const theirs = await upload(stranger, png(), 'theirs.png');
    const refusedOwner = await transfer(admin, { evidenceFileIds: [theirs.id] });
    expect(refusedOwner.statusCode).toBe(422);
    expect(refusedOwner.json().message).toBe('The evidence file cannot be attached.');

    const a = await upload(admin, png(), 'one.png');
    const b = await upload(admin, png(), 'two.png');
    expect((await transfer(admin, { evidenceFileIds: [a.id, b.id] })).statusCode).not.toBe(201);
  });

  it('does not let one receipt evidence two transfers', async () => {
    const receipt = await upload(admin, pdf(), 'once.pdf');
    expect((await transfer(admin, { evidenceFileIds: [receipt.id] })).statusCode).toBe(201);
    const again = await transfer(admin, { evidenceFileIds: [receipt.id] });
    expect(again.statusCode).toBe(422);
    expect(again.json().message).toBe('The evidence file cannot be attached.');
  });

  it('posts a transfer without evidence as before', async () => {
    const res = await transfer(admin);
    expect(res.statusCode).toBe(201);
    expect(res.json().transferId).toEqual(expect.any(String));
  });
});
