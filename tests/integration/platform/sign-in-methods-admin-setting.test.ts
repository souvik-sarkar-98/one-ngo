import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '@onengo/server/http/server.js';
import type { Actor } from '../../../packages/platform/src/infrastructure/postgres/db.js';
import { admin, clerk, createWorld, type TestWorld } from '../../support/platform/helpers.js';

let w: TestWorld;
let app: FastifyInstance;

/** Holds `auth:configure` and nothing else. */
const authAdmin: Actor = { id: 'auth-admin-1', roles: ['auth-admin'], permissions: ['auth:configure'] };

type Method = 'GET' | 'PATCH';
const call = (method: Method, url: string, payload?: unknown, actor: Actor = admin, tenant = w.ngoA) =>
  app.inject({
    method,
    url,
    headers: { 'x-dev-tenant': tenant, 'x-dev-actor': JSON.stringify(actor) },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
const available = async (tenant: string) => (await app.inject({ method: 'GET', url: `/api/auth/passkey/available?tenant=${tenant}` })).json() as { enabled: boolean };
const policy = async () => (await call('GET', '/api/admin/sign-in')).json() as Record<string, unknown>;
const auditOf = async () =>
  ((await call('GET', '/api/admin/audit?area=organisation&limit=50')).json() as { items: { action: string; before: unknown; after: unknown }[] }).items.filter(
    (e) => e.action === 'auth.policy_saved',
  );

beforeAll(async () => {
  w = await createWorld();
  app = buildServer(w.platform, { devAuth: true, rateLimits: { api: 100_000, auth: 100_000 } });
});
afterAll(async () => {
  await app.close();
  await w.close();
});

describe('an organisation switches passkey and email-code sign-in from settings', () => {
  it('starts with passkeys off and email codes on', async () => {
    const res = await call('GET', '/api/admin/sign-in');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ passwordEnabled: true, emailCodeEnabled: true, passkeyEnabled: false, minimumAssurance: 'aal1' });
    expect(await available('asha')).toEqual({ enabled: false });
  });

  it('turns email codes off and on again, leaving passkeys and passwords as they were', async () => {
    const off = await call('PATCH', '/api/admin/sign-in', { emailCodeEnabled: false });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json()).toEqual({ passwordEnabled: true, emailCodeEnabled: false, passkeyEnabled: false, minimumAssurance: 'aal1' });
    expect(await policy()).toMatchObject({ emailCodeEnabled: false, passwordEnabled: true });

    const on = await call('PATCH', '/api/admin/sign-in', { emailCodeEnabled: true });
    expect(on.json()).toMatchObject({ emailCodeEnabled: true, passkeyEnabled: false });
  });

  it('turns passkeys on without touching email codes, and /api/auth/passkey/available follows', async () => {
    const res = await call('PATCH', '/api/admin/sign-in', { passkeyEnabled: true });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ passwordEnabled: true, emailCodeEnabled: true, passkeyEnabled: true, minimumAssurance: 'aal1' });
    expect(await available('asha')).toEqual({ enabled: true });
    expect(await available('ASHA')).toEqual({ enabled: true });
  });

  it('changes both switches in one request', async () => {
    const res = await call('PATCH', '/api/admin/sign-in', { passkeyEnabled: false, emailCodeEnabled: false });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ passkeyEnabled: false, emailCodeEnabled: false });
    expect(await available('asha')).toEqual({ enabled: false });
    await call('PATCH', '/api/admin/sign-in', { emailCodeEnabled: true });
  });

  it('leaves every other organisation as it was', async () => {
    expect(await available('bodhi')).toEqual({ enabled: false });
    expect((await call('GET', '/api/admin/sign-in', undefined, admin, w.ngoB)).json()).toMatchObject({ passkeyEnabled: false, emailCodeEnabled: true });
    expect(await available('no-such-organisation')).toEqual({ enabled: false });
  });

  it('keeps the rest of the policy when a switch changes', async () => {
    await w.platform.identity.saveAuthPolicy(w.as(w.ngoA), { passwordEnabled: true, emailCodeEnabled: true, passkeyEnabled: true, minimumAssurance: 'aal2' });
    const res = await call('PATCH', '/api/admin/sign-in', { emailCodeEnabled: false });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ passwordEnabled: true, emailCodeEnabled: false, passkeyEnabled: true, minimumAssurance: 'aal2' });
    await w.platform.identity.saveAuthPolicy(w.as(w.ngoA), { passwordEnabled: true, emailCodeEnabled: true, passkeyEnabled: false, minimumAssurance: 'aal1' });
  });

  it('audits each change with the policy before and after, and nothing for a request that changes nothing', async () => {
    await call('PATCH', '/api/admin/sign-in', { emailCodeEnabled: true });
    const before = (await auditOf()).length;
    const again = await call('PATCH', '/api/admin/sign-in', { emailCodeEnabled: true, passkeyEnabled: false });
    expect(again.statusCode).toBe(200);
    expect(await auditOf()).toHaveLength(before);

    await call('PATCH', '/api/admin/sign-in', { emailCodeEnabled: false });
    const [latest] = await auditOf();
    expect(latest).toMatchObject({ before: { emailCodeEnabled: true }, after: { emailCodeEnabled: false } });
    expect(await auditOf()).toHaveLength(before + 1);
    await call('PATCH', '/api/admin/sign-in', { emailCodeEnabled: true });
  });

  it('is open to a role with auth:configure and refused to everyone else, who also cannot read the policy', async () => {
    expect((await call('PATCH', '/api/admin/sign-in', { passkeyEnabled: true }, authAdmin)).statusCode).toBe(200);
    expect(await available('asha')).toEqual({ enabled: true });
    expect((await call('GET', '/api/admin/sign-in', undefined, authAdmin)).statusCode).toBe(200);
    for (const actor of [clerk, { id: 'nobody', roles: [], permissions: [] } satisfies Actor]) {
      expect((await call('GET', '/api/admin/sign-in', undefined, actor)).statusCode).toBe(403);
      const refused = await call('PATCH', '/api/admin/sign-in', { emailCodeEnabled: false }, actor);
      expect(refused.statusCode).toBe(403);
      expect(refused.json()).toMatchObject({ code: 'forbidden' });
    }
    expect(await policy()).toMatchObject({ emailCodeEnabled: true, passkeyEnabled: true });
    await call('PATCH', '/api/admin/sign-in', { passkeyEnabled: false }, authAdmin);
  });

  it('refuses a signed-out caller', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/admin/sign-in' })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PATCH', url: '/api/admin/sign-in', payload: { emailCodeEnabled: false } })).statusCode).toBe(403);
    expect(await policy()).toMatchObject({ emailCodeEnabled: true });
  });

  it('accepts only the two switches, each as a boolean, and at least one of them', async () => {
    const bodies = [
      {},
      { emailCodeEnabled: 'no' },
      { emailCodeEnabled: null },
      { passkeyEnabled: null },
      { emailCodeEnabled: false, passwordEnabled: false },
      { passwordEnabled: false },
      { minimumAssurance: 'aal2' },
    ];
    for (const body of bodies) {
      const res = await call('PATCH', '/api/admin/sign-in', body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
    expect(await policy()).toMatchObject({ passwordEnabled: true, emailCodeEnabled: true });
  });

  it('reports the capability so the settings screen knows whether to offer the switches', async () => {
    const me = async (actor: Actor) => (await call('GET', '/api/people/me', undefined, actor)).json() as { capabilities: { signIn: boolean } };
    expect((await me(authAdmin)).capabilities.signIn).toBe(true);
    expect((await me(admin)).capabilities.signIn).toBe(true);
    expect((await me(clerk)).capabilities.signIn).toBe(false);
  });
});
