import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryLogger } from '@onengo/kernel/observability';
import { buildOperatorServer, type OperatorServerDeps } from '../../../apps/onengo-console/server/src/http/server.js';

const SECRET = 'console-tick-secret-0123456789abcdef';
const RESULT = { schedules: 2, retention: { deleted: { operator_session: 3, platform_audit: 1 }, cleared: { organisation_onboarding: 4 } } };

function server(options: Partial<OperatorServerDeps> = {}) {
  const logger = new MemoryLogger();
  const tick = vi.fn().mockResolvedValue(RESULT);
  const app = buildOperatorServer({
    store: {} as never,
    provider: { config: { issuer: 'https://id.example/' } } as never,
    control: {} as never,
    logger,
    tick,
    tickSecret: SECRET,
    ...options,
  });
  return { app, logger, tick };
}

let open: ReturnType<typeof server>['app'] | undefined;
afterEach(async () => { await open?.close(); open = undefined; });

describe('console /internal/tick', () => {
  it('refuses a call with neither the cron header nor the secret, and runs nothing', async () => {
    const { app, logger, tick } = server({ trustAppEngineCron: true });
    open = app;
    for (const method of ['GET', 'POST'] as const) {
      const res = await app.inject({ method, url: '/internal/tick' });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ code: 'forbidden', message: 'Not allowed.' });
    }
    expect(tick).not.toHaveBeenCalled();
    expect(logger.entries.filter((e) => e.message === 'Scheduler tick refused')).toHaveLength(2);
  });

  it('refuses a wrong secret, and the right secret over GET', async () => {
    const { app, tick } = server();
    open = app;
    expect((await app.inject({ method: 'POST', url: '/internal/tick', headers: { authorization: 'Bearer wrong' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/internal/tick', headers: { authorization: SECRET } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/internal/tick', headers: { authorization: `Bearer ${SECRET}` } })).statusCode).toBe(403);
    expect(tick).not.toHaveBeenCalled();
  });

  it('runs the tick over POST with the secret, uncached, and logs counts only', async () => {
    const { app, logger, tick } = server();
    open = app;
    const res = await app.inject({ method: 'POST', url: '/internal/tick', headers: { authorization: `Bearer ${SECRET}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(RESULT);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(tick).toHaveBeenCalledTimes(1);
    expect(logger.entries).toContainEqual(expect.objectContaining({
      severity: 'INFO', message: 'Scheduler tick', fields: expect.objectContaining({ schedules: 2, deleted: 4, cleared: 4 }),
    }));
  });

  it('runs the tick for App Engine cron, over GET or POST, only when it trusts the header', async () => {
    const trusted = server({ trustAppEngineCron: true, tickSecret: undefined });
    open = trusted.app;
    for (const method of ['GET', 'POST'] as const) {
      expect((await trusted.app.inject({ method, url: '/internal/tick', headers: { 'x-appengine-cron': 'true' } })).statusCode).toBe(200);
    }
    expect(trusted.tick).toHaveBeenCalledTimes(2);
    await trusted.app.close();

    const untrusted = server({ trustAppEngineCron: false });
    open = untrusted.app;
    expect((await untrusted.app.inject({ method: 'GET', url: '/internal/tick', headers: { 'x-appengine-cron': 'true' } })).statusCode).toBe(403);
    expect(untrusted.tick).not.toHaveBeenCalled();
  });

  it('refuses every bearer when no secret is set', async () => {
    const { app, tick } = server({ tickSecret: undefined });
    open = app;
    expect((await app.inject({ method: 'POST', url: '/internal/tick', headers: { authorization: 'Bearer ' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/internal/tick', headers: { authorization: 'Bearer undefined' } })).statusCode).toBe(403);
    expect(tick).not.toHaveBeenCalled();
  });

  it('has no HEAD route', async () => {
    const { app, tick } = server({ trustAppEngineCron: true });
    open = app;
    const res = await app.inject({ method: 'HEAD', url: '/internal/tick', headers: { 'x-appengine-cron': 'true' } });
    expect(res.statusCode).toBe(404);
    expect(tick).not.toHaveBeenCalled();
  });
});

describe('console /ready', () => {
  it('answers 200 when the database answers and 503 when it does not, uncached', async () => {
    const ready = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const { app } = server({ ready });
    open = app;
    const up = await app.inject({ method: 'GET', url: '/ready' });
    expect(up.statusCode).toBe(200);
    expect(up.json()).toEqual({ status: 'ready' });
    expect(up.headers['cache-control']).toBe('no-store');
    const down = await app.inject({ method: 'GET', url: '/ready' });
    expect(down.statusCode).toBe(503);
    expect(down.json()).toEqual({ status: 'unavailable' });
  });
});
