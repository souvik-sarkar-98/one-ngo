import { describe, expect, it } from 'vitest';
import { OperatorProvider } from '../../../apps/onengo-console/server/src/operators/provider.js';
import { assertConsoleSettings, REQUIRED_SETTINGS } from '../../../apps/onengo-console/server/src/settings.js';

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
