import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { OperatorProvider } from '../../../apps/onengo-console/server/src/operators/provider.js';
import { assertConsoleSettings, consoleMfaEnabled, consoleMfaPolicy, MFA_REQUIRED_IN_PRODUCTION, REQUIRED_SETTINGS } from '../../../apps/onengo-console/server/src/settings.js';

const complete = Object.fromEntries(REQUIRED_SETTINGS.map((name) => [name, 'set']));
const ISSUER = 'https://idp.example';
const config = { issuer: ISSUER, clientId: 'console', redirectUri: 'https://console.example/op/auth/callback', audience: 'console' };
const discovery = { issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks` };
const answering = (...bodies: (object | number)[]): typeof fetch => {
  let call = 0;
  return (async () => {
    const body = bodies[Math.min(call++, bodies.length - 1)]!;
    return typeof body === 'number' ? new Response('', { status: body }) : Response.json(body);
  }) as typeof fetch;
};

describe('console start-up settings', () => {
  it('requires the operator identity provider and names every missing setting at once', () => {
    expect(() => assertConsoleSettings(complete)).not.toThrow();
    expect(() => assertConsoleSettings({ ...complete, CONSOLE_OIDC_ISSUER: ' ', CONSOLE_OIDC_CLIENT_ID: '', CONSOLE_OIDC_AUDIENCE: undefined }))
      .toThrow('Set CONSOLE_OIDC_ISSUER, CONSOLE_OIDC_CLIENT_ID, CONSOLE_OIDC_AUDIENCE.');
    expect(() => assertConsoleSettings({})).toThrow(new RegExp(REQUIRED_SETTINGS.join(', ')));
  });

  it('refuses to start in production without a second factor, and only warns elsewhere', () => {
    const production = { ...complete, NODE_ENV: 'production' };
    expect(() => assertConsoleSettings(production)).toThrow(MFA_REQUIRED_IN_PRODUCTION);
    expect(() => assertConsoleSettings({ ...production, CONSOLE_OIDC_MFA_AMR: ' , ', CONSOLE_OIDC_MFA_ACR: '' })).toThrow(/CONSOLE_OIDC_MFA_AMR or CONSOLE_OIDC_MFA_ACR/);
    expect(() => assertConsoleSettings({ ...production, CONSOLE_OIDC_MFA_AMR: 'mfa' })).not.toThrow();
    expect(() => assertConsoleSettings({ ...production, CONSOLE_OIDC_MFA_ACR: 'http://schemas.openid.net/pape/policies/2007/06/multi-factor' })).not.toThrow();
    for (const NODE_ENV of [undefined, 'development', 'test']) expect(() => assertConsoleSettings({ ...complete, NODE_ENV })).not.toThrow();
  });

  it('names the missing settings and the missing second factor in one error', () => {
    expect(() => assertConsoleSettings({ ...complete, NODE_ENV: 'production', CONSOLE_OIDC_ISSUER: '' }))
      .toThrow(`Set CONSOLE_OIDC_ISSUER. ${MFA_REQUIRED_IN_PRODUCTION}`);
  });

  it('keeps the production app.yaml placeholder for the second factor', async () => {
    const yaml = await readFile(new URL('../../../apps/onengo-console/server/app.yaml', import.meta.url), 'utf8');
    expect(yaml).toMatch(/^ {2}NODE_ENV: production$/m);
    expect(yaml).toMatch(/^ {2}CONSOLE_OIDC_MFA_AMR: REPLACE_WITH_CONSOLE_OIDC_MFA_AMR$/m);
  });

  it('allows turning operator MFA off with CONSOLE_MFA_ENABLED=false', () => {
    expect(consoleMfaEnabled(complete)).toBe(true);
    expect(consoleMfaEnabled({ ...complete, CONSOLE_MFA_ENABLED: 'false' })).toBe(false);
    expect(consoleMfaEnabled({ ...complete, CONSOLE_MFA_ENABLED: 'off' })).toBe(false);
    expect(() => assertConsoleSettings({ ...complete, NODE_ENV: 'production', CONSOLE_MFA_ENABLED: 'false' })).not.toThrow();
    expect(consoleMfaPolicy({ ...complete, CONSOLE_MFA_ENABLED: 'false', CONSOLE_OIDC_MFA_AMR: 'mfa' })).toBeUndefined();
    expect(() => assertConsoleSettings({ ...complete, CONSOLE_MFA_ENABLED: 'maybe' })).toThrow(/CONSOLE_MFA_ENABLED/);
  });
});

describe('operator identity provider check', () => {
  it('accepts a matching discovery document', async () => {
    await expect(new OperatorProvider(config, answering(discovery)).check()).resolves.toBeUndefined();
  });

  it('refuses an unreachable provider, a different issuer and a document without endpoints', async () => {
    await expect(new OperatorProvider(config, answering(503)).check()).rejects.toThrow(/unavailable/);
    await expect(new OperatorProvider(config, answering({ ...discovery, issuer: 'https://other.example' })).check()).rejects.toThrow(/issuer mismatch/);
    await expect(new OperatorProvider(config, answering({ ...discovery, jwks_uri: '' })).check()).rejects.toThrow(/jwks_uri/);
  });

  it('tries the provider again after a failed read', async () => {
    const provider = new OperatorProvider(config, answering(503, discovery));
    await expect(provider.check()).rejects.toThrow();
    await expect(provider.check()).resolves.toBeUndefined();
  });
});
