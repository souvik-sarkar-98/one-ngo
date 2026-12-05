import { afterEach, describe, expect, it, vi } from 'vitest';
import { InfrastructureError, validationFailed } from '@onengo/kernel/errors';
import { ALERT, MemoryLogger } from '@onengo/kernel/observability';
import { buildOperatorServer } from '../../../apps/onengo-console/server/src/http/server.js';
import { SESSION_COOKIE } from '../../../apps/onengo-console/server/src/operators/security.js';

const session = {
  id: '20000000-0000-4000-8000-000000000002', token: 't', operatorId: '10000000-0000-4000-8000-000000000001',
  issuer: 'https://id.example/', subject: 'ops-1', display: 'Ops', authTime: new Date().toISOString(), amr: ['mfa'],
  actions: ['status', 'onboard'], csrf: 'csrf-1',
};
const TRACE = 'abcdef0123456789abcdef0123456789';

function server(status: (...args: unknown[]) => Promise<unknown>, signedIn = true) {
  const logger = new MemoryLogger();
  const app = buildOperatorServer({
    store: { session: vi.fn().mockResolvedValue(signedIn ? session : undefined) } as never,
    provider: { config: { issuer: 'https://id.example/' } } as never,
    control: { status: vi.fn(status) } as never,
    logger,
  });
  return { app, logger };
}
const lookUp = (app: ReturnType<typeof server>['app'], headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url: '/op/organisations/status?code=riverbank', headers: { cookie: `${SESSION_COOKIE}=t`, ...headers } });

let open: ReturnType<typeof server>['app'] | undefined;
afterEach(async () => { await open?.close(); open = undefined; });

describe('console error handler', () => {
  it('answers an unexpected error 500 with only the request id, and logs it with the error', async () => {
    const failure = new Error('relation "organisation_onboarding" does not exist; host=db.internal');
    const { app, logger } = server(async () => { throw failure; });
    open = app;
    const res = await lookUp(app, { 'x-cloud-trace-context': `${TRACE}/1;o=1` });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ code: 'internal', message: 'Something went wrong. Try again later.', requestId: TRACE });
    expect(res.headers['x-request-id']).toBe(TRACE);
    expect(res.body).not.toMatch(/organisation_onboarding|db\.internal/);
    expect(logger.entries).toContainEqual(expect.objectContaining({
      severity: 'ERROR',
      message: 'Unhandled error',
      fields: expect.objectContaining({ alert: ALERT.httpUnhandledError, trace: TRACE, method: 'GET', path: '/op/organisations/status' }),
      error: failure.message,
    }));
  });

  it('gives each request its own id when the front end sent no trace', async () => {
    const { app } = server(async () => { throw new Error('boom'); });
    open = app;
    const first = (await lookUp(app)).json() as { requestId: string };
    const second = (await lookUp(app)).json() as { requestId: string };
    expect(first.requestId).toMatch(/^[0-9a-f]{32}$/);
    expect(second.requestId).not.toBe(first.requestId);
  });

  it('keeps a refusal at its status, with its message and issues, and logs it with the request id', async () => {
    const issues = [{ path: 'organisation.code', message: 'Required.' }];
    const { app, logger } = server(async () => { throw validationFailed('The form has problems.', issues); });
    open = app;
    const res = await lookUp(app, { 'x-cloud-trace-context': `${TRACE}/1` });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ code: 'validation_failed', message: 'The form has problems.', issues });
    expect(logger.entries).toContainEqual(expect.objectContaining({
      severity: 'INFO', message: 'Operator request refused', fields: expect.objectContaining({ trace: TRACE, code: 'validation_failed', status: 400 }),
    }));
  });

  it('keeps an infrastructure refusal at its status', async () => {
    const { app } = server(async () => { throw new InfrastructureError('conflict', 'That code is taken.'); });
    open = app;
    const res = await lookUp(app);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ code: 'conflict', message: 'That code is taken.', issues: [] });
  });

  it('refuses a request without a session with 403 and its message', async () => {
    const { app } = server(async () => ({}), false);
    open = app;
    const res = await lookUp(app);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'forbidden', message: 'An active operator session is required.' });
  });

  it('answers a body that cannot be read 400, without the parser detail', async () => {
    const { app } = server(async () => ({}));
    open = app;
    const res = await app.inject({
      method: 'POST', url: '/op/organisations/onboard', payload: '{"input":',
      headers: { cookie: `${SESSION_COOKIE}=t`, 'x-csrf-token': 'csrf-1', 'content-type': 'application/json' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ code: 'bad_request', message: 'The request is not valid.' });
  });
});
