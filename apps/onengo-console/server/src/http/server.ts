import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { forbidden, InfrastructureError, PlatformError, validationFailed } from '@onengo/kernel/errors';
import { safeEqual } from '@onengo/kernel/crypto';
import { clientAddressKey, MemoryRateLimiter } from '@onengo/kernel/http';
import { ALERT, silentLogger } from '@onengo/kernel/observability';
import type { Logger } from '@onengo/kernel/ports';
import type { OperatorControlPlane, OperatorPrincipal } from '@onengo/platform/operator';
import { verifiedOperatorPrincipal } from '@onengo/platform/operator';
import type {
  OperatorActionContract,
  OperatorCloseDecisionBody,
  OperatorCloseRequestBody,
  OperatorCreateRequest,
  OperatorDisableRequest,
  OperatorEnableRequest,
  OperatorGrantsRequest,
  OperatorInviteRequest,
  OperatorLifecycleRequest,
  OperatorModulesChange,
  OperatorNoteRequest,
  OperatorOnboardRequest,
  OperatorOnboardingDecisionBody,
  OperatorProviderPolicyRequest,
  OperatorProfileChange,
  OperatorProviderRequest,
  OperatorRelinkRequest,
  OperatorScheduleRequest,
  OperatorSignInBatchRequest,
  OperatorSignInChange,
  OperatorSignInPolicyRequest,
  OperatorStepUpActionContract,
  OperatorTagsRequest,
  OperatorAdministratorLinkContract,
  OperatorOnboardingOptionsContract,
} from '@onengo/platform/contracts';
import { SIGN_IN_BATCH_LIMIT } from '@onengo/platform/contracts';
import { OperatorDirectory, operatorActions, type OperatorActor } from '../operators/directory.js';
import { CloseApprovals } from '../operators/approvals.js';
import { OrganisationDesk, REGISTRATION_TYPE_SUGGESTIONS } from '../operators/desk.js';
import { OperatorInvitations } from '../operators/invitations.js';
import { isMultiFactor, OperatorAssuranceError, OperatorProvider, type MfaPolicy } from '../operators/provider.js';
import { SESSION_COOKIE, STEP_UP_ACTIONS, OperatorStore, canonicalTarget, type Session } from '../operators/security.js';
import type { ConsoleTickResult } from '../operators/tick.js';

const LIFECYCLE_ACTIONS = ['suspend', 'reactivate', 'close'] as const;
const PLATFORM_STATUS: Partial<Record<PlatformError['code'], number>> = { forbidden: 403, not_found: 404, conflict: 409, rate_limited: 429 };

/** Requests per client address per minute, for each sign-in route. */
export const SIGN_IN_LIMITS = { login: 20, callback: 30, stepUp: 20, refresh: 60 } as const;
const SIGN_IN_ROUTES: Record<string, keyof typeof SIGN_IN_LIMITS> = {
  '/op/auth/login': 'login', '/op/auth/callback': 'callback', '/op/auth/step-up': 'stepUp', '/op/auth/refresh': 'refresh',
};

export interface OperatorServerDeps {
  store: OperatorStore;
  provider: OperatorProvider;
  control: OperatorControlPlane;
  directory?: OperatorDirectory;
  approvals?: CloseApprovals;
  desk?: OrganisationDesk;
  invitations?: OperatorInvitations;
  /** Where the organisation app is reached, for set-password links. Empty leaves the links off. */
  memberBaseUrl?: string;
  webRoot?: string;
  logger?: Logger;
  rateLimits?: Partial<Record<keyof typeof SIGN_IN_LIMITS, number>>;
  /** Whether the database answers, for GET /ready. Without it there is no /ready. */
  ready?: () => Promise<boolean>;
  /** The scheduled work /internal/tick runs. Without it there is no tick route. */
  tick?: () => Promise<ConsoleTickResult>;
  /** Shared secret for POST /internal/tick from a scheduler other than App Engine cron. */
  tickSecret?: string;
  /** Accept App Engine's `X-Appengine-Cron` header (App Engine strips it from outside requests). */
  trustAppEngineCron?: boolean;
  /** Require a fresh, one-use MFA step-up for sensitive actions (default true). */
  requireStepUp?: boolean;
}

const routeOf = (req: FastifyRequest): string => req.url.split('?')[0] ?? '';
/** The Cloud trace id when the front end sent one, so a log line and the trace match; otherwise a fresh id. */
function requestId(req: IncomingMessage): string {
  const trace = req.headers['x-cloud-trace-context'];
  const fromTrace = typeof trace === 'string' ? trace.split('/')[0] : undefined;
  return fromTrace && /^[0-9a-f]{16,32}$/i.test(fromTrace) ? fromTrace : randomUUID().replace(/-/g, '');
}
/** A stable, non-reversible handle for a subject, so logs can correlate attempts without storing the identifier. */
const subjectHash = (identity: { issuer: string; subject: string }): string =>
  createHash('sha256').update(`${identity.issuer}\n${identity.subject}`).digest('hex').slice(0, 16);
const cookie = (req: FastifyRequest): string | undefined => req.headers.cookie?.split(';').map((v) => v.trim()).find((v) => v.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
const setCookie = (reply: FastifyReply, token: string, maxAge = 28_800) =>
  reply.header('set-cookie', `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`);
const clearCookie = (reply: FastifyReply) => setCookie(reply, '', 0);

function operatorPrincipal(session: Session, mfa: MfaPolicy | undefined): OperatorPrincipal {
  return verifiedOperatorPrincipal({
    operatorId: session.operatorId, issuer: session.issuer, subject: session.subject, display: session.display,
    authTime: session.authTime, amr: session.amr, acr: session.acr, assurance: isMultiFactor(session, mfa) ? 'mfa' : 'single_factor', sessionId: session.id,
    actions: session.actions,
  });
}

export function buildOperatorServer(deps: OperatorServerDeps) {
  const logger = deps.logger ?? silentLogger;
  const requireStepUp = deps.requireStepUp ?? true;
  const principal = (session: Session): OperatorPrincipal => operatorPrincipal(session, deps.provider.config.mfa);
  const limits = { ...SIGN_IN_LIMITS, ...deps.rateLimits };
  const limiters = {
    login: new MemoryRateLimiter(limits.login, 60_000),
    callback: new MemoryRateLimiter(limits.callback, 60_000),
    stepUp: new MemoryRateLimiter(limits.stepUp, 60_000),
    refresh: new MemoryRateLimiter(limits.refresh, 60_000),
  };
  const rateLimitNoted = new Map<string, number>();
  /** Keeps a security event for the Activity page. A failure to keep it is logged and never changes the response. */
  function recordSecurity(action: string, detail: Record<string, unknown>): void {
    void deps.directory?.recordSecurityEvent({ action, detail }).catch((error: unknown) => {
      logger.log('WARNING', 'A security event could not be recorded', { action }, error);
    });
  }
  // App Engine's front end appends the client address to X-Forwarded-For, so exactly one hop is trusted.
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024, trustProxy: (_address, hop) => hop < 1, genReqId: requestId });
  app.addHook('onRequest', async (req, reply) => {
    const route = SIGN_IN_ROUTES[routeOf(req)];
    if (!route) return;
    const client = clientAddressKey(req.ip);
    if (limiters[route].hit(`${route}:${client}`)) return;
    logger.log('WARNING', 'Operator sign-in rate limit reached', { alert: ALERT.operatorRateLimited, route, client });
    // One entry per client and route a minute, so a flood of refused requests cannot become a flood of rows.
    const noted = `${route}:${client}`;
    if (Date.now() - (rateLimitNoted.get(noted) ?? 0) >= 60_000) {
      rateLimitNoted.set(noted, Date.now());
      if (rateLimitNoted.size > 5000) rateLimitNoted.clear();
      recordSecurity('rate_limited', { route, client });
    }
    return reply.status(429).header('retry-after', '60').send({ code: 'rate_limited', message: 'Too many requests. Wait a minute and try again.' });
  });
  /** Records a refused sign-in with its reason and client address. The subject is hashed, never logged as-is. */
  function logRefusal(req: FastifyRequest, reason: string, identity?: { issuer: string; subject: string }): void {
    logger.log('WARNING', 'Operator sign-in refused', {
      alert: ALERT.operatorSignInRefused, reason, route: routeOf(req), client: clientAddressKey(req.ip),
      subject: identity ? subjectHash(identity) : undefined,
    });
    recordSecurity('sign_in_refused', {
      reason, route: routeOf(req), client: clientAddressKey(req.ip), subject: identity ? subjectHash(identity) : null,
    });
  }
  const uncached = (req: FastifyRequest): boolean => {
    const path = routeOf(req);
    return path.startsWith('/op/') || path.startsWith('/internal/') || path === '/health' || path === '/ready';
  };
  app.addHook('onSend', async (req, reply, payload) => {
    reply.headers({
      'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
      'strict-transport-security': 'max-age=31536000; includeSubDomains', 'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer', 'cache-control': uncached(req) ? 'no-store' : 'public, max-age=300',
      'x-request-id': req.id,
    });
    return payload;
  });
  /**
   * A refusal the console or the platform raised keeps its status, message and issues. Any other error may carry
   * database or provider detail, so it is logged and answered 500 with only the request id.
   */
  app.setErrorHandler((error, req, reply) => {
    const fields = { trace: req.id, method: req.method, path: routeOf(req) };
    if (error instanceof PlatformError || error instanceof InfrastructureError) {
      const status = PLATFORM_STATUS[error.code] ?? 400;
      logger.log('INFO', 'Operator request refused', { ...fields, code: error.code, status });
      return reply.status(status).send({ code: error.code, message: error.message, issues: error.issues });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      logger.log('INFO', 'Operator request refused', { ...fields, code: 'bad_request', status });
      return reply.status(status).send({ code: 'bad_request', message: 'The request is not valid.' });
    }
    logger.log('ERROR', 'Unhandled error', { alert: ALERT.httpUnhandledError, ...fields, client: clientAddressKey(req.ip) }, error);
    return reply.status(500).send({ code: 'internal', message: 'Something went wrong. Try again later.', requestId: req.id });
  });

  app.get('/health', async () => ({ status: 'ok' }));
  if (deps.ready) {
    const ready = deps.ready;
    app.get('/ready', async (_req, reply) => ((await ready()) ? { status: 'ready' } : reply.status(503).send({ status: 'unavailable' })));
  }

  // The scheduler tick, as on the organisation server: App Engine cron's header, or a bearer secret over POST.
  if (deps.tick) {
    const run = deps.tick;
    const fromCron = (req: FastifyRequest) => !!deps.trustAppEngineCron && req.headers['x-appengine-cron'] === 'true';
    const refuse = (req: FastifyRequest, reply: FastifyReply) => {
      logger.log('WARNING', 'Scheduler tick refused', { trace: req.id, client: clientAddressKey(req.ip) });
      return reply.status(403).send({ code: 'forbidden', message: 'Not allowed.' });
    };
    const tick = async (req: FastifyRequest) => {
      const result = await run();
      const total = (counts: Record<string, number>) => Object.values(counts).reduce((sum, n) => sum + n, 0);
      logger.log('INFO', 'Scheduler tick', {
        trace: req.id, schedules: result.schedules, deleted: total(result.retention.deleted), cleared: total(result.retention.cleared),
      });
      return result;
    };
    app.post('/internal/tick', async (req, reply) => {
      const auth = req.headers.authorization;
      const bySecret = !!deps.tickSecret && !!auth && safeEqual(auth, `Bearer ${deps.tickSecret}`);
      return fromCron(req) || bySecret ? tick(req) : refuse(req, reply);
    });
    // App Engine cron sends GET. The bearer secret stays POST-only so it is never sent on a cacheable request.
    app.get('/internal/tick', { exposeHeadRoute: false }, async (req, reply) => (fromCron(req) ? tick(req) : refuse(req, reply)));
  }

  app.get('/op/auth/login', async (req, reply) => {
    const next = (req.query as { next?: string }).next ?? '/home';
    const auth = await deps.provider.authorize(next);
    await deps.store.saveLogin(auth.login, deps.provider.config.issuer);
    return reply.redirect(auth.url);
  });
  app.get('/op/auth/callback', async (req, reply) => {
    const { code, state } = req.query as { code?: string; state?: string };
    if (!code || !state) throw forbidden('Authorization code and state are required.');
    const login = await deps.store.consumeLogin(state);
    if (!login) {
      logRefusal(req, 'state_invalid');
      throw forbidden('Authorization state is invalid or already used.');
    }
    let verified: Awaited<ReturnType<OperatorProvider['callback']>>;
    try {
      verified = await deps.provider.callback(code, login);
    } catch (error) {
      if (error instanceof OperatorAssuranceError) {
        logRefusal(req, 'mfa', error.identity);
        return reply.redirect('/sign-in?refused=mfa');
      }
      const message = error instanceof Error ? error.message : '';
      if (/Fresh operator/i.test(message)) {
        // The step-up needs a login in the last five minutes; the browser only sees "refused=reauth".
        logRefusal(req, 'reauth');
        return reply.redirect('/sign-in?refused=reauth');
      }
      if (/provider/i.test(message)) {
        logRefusal(req, 'provider');
        return reply.redirect('/sign-in?refused=provider');
      }
      throw error;
    }
    if (login.stepUp) {
      const current = await deps.store.session(cookie(req) ?? '');
      if (!current || current.id !== login.stepUp.sessionId || current.issuer !== verified.identity.issuer || current.subject !== verified.identity.subject) {
        logRefusal(req, 'step_up_mismatch', verified.identity);
        throw forbidden('Step-up identity does not match the operator session.');
      }
      const id = await deps.store.createStepUp(current.id, login.stepUp.action, login.stepUp.target, verified.identity.authTime!, verified.identity.amr);
      return reply.redirect(`${login.nextPath}${login.nextPath.includes('?') ? '&' : '?'}stepUpId=${encodeURIComponent(id)}`);
    }
    const created = await deps.store.createSession({
      ...verified.identity, display: verified.identity.email ?? verified.identity.subject,
      authTime: verified.identity.authTime!, provider: verified.tokens,
      verifiedEmail: verified.identity.emailVerified ? verified.identity.email : undefined,
    });
    if (!created) {
      const used = await deps.store.temporaryUsed(verified.identity.issuer, verified.identity.subject);
      logRefusal(req, used ? 'used' : 'unknown', verified.identity);
      const refused = new URLSearchParams({ refused: used ? 'used' : 'unknown', issuer: verified.identity.issuer, subject: verified.identity.subject });
      return reply.redirect(`/sign-in?${refused}`);
    }
    setCookie(reply, created.token);
    return reply.redirect(login.nextPath);
  });
  app.get('/op/auth/session', async (req, reply) => {
    const session = await deps.store.session(cookie(req) ?? '');
    return session
      ? {
          authenticated: true, display: session.display, operatorId: session.operatorId, actions: session.actions,
          csrfToken: session.csrf, expiresAt: session.expiresAt, stepUpRequired: requireStepUp,
        }
      : reply.status(401).send({ authenticated: false, actions: [] });
  });
  app.post('/op/auth/refresh', async (req, reply) => {
    const session = await authenticated(req, undefined, true);
    csrf(req, session);
    const next = await deps.store.rotate(session.token);
    if (!next) throw forbidden('Operator session cannot be refreshed.');
    setCookie(reply, next);
    return reply.status(204).send();
  });
  app.post('/op/auth/logout', async (req, reply) => {
    const token = cookie(req);
    if (token) {
      const session = await deps.store.session(token);
      if (session) csrf(req, session);
      await deps.store.revoke(token);
    }
    clearCookie(reply);
    return reply.status(204).send();
  });
  app.post('/op/auth/backchannel-logout', async (req, reply) => {
    const body = req.body as { logout_token?: string };
    if (!body?.logout_token) throw forbidden('Logout token is required.');
    let event: Awaited<ReturnType<OperatorProvider['verifyBackChannel']>>;
    try {
      event = await deps.provider.verifyBackChannel(body.logout_token);
    } catch (error) {
      logger.log('WARNING', 'Back-channel logout token refused', { trace: req.id, client: clientAddressKey(req.ip) }, error);
      throw validationFailed('Logout token is invalid.');
    }
    await deps.store.revokeSid(event.issuer, event.sid);
    return reply.status(204).send();
  });
  app.post('/op/auth/step-up', async (req, reply) => {
    const session = await authenticated(req, undefined, true);
    csrf(req, session);
    const body = req.body as { action?: OperatorStepUpActionContract; target?: string; returnPath?: string };
    if (!body.action || !STEP_UP_ACTIONS.includes(body.action) || !body.target) throw forbidden('A valid step-up action and target are required.');
    const auth = await deps.provider.authorize(body.returnPath ?? '/', { sessionId: session.id, action: body.action, target: canonicalTarget(body.target) });
    await deps.store.saveLogin(auth.login, deps.provider.config.issuer);
    return { redirect: auth.url };
  });

  async function authenticated(req: FastifyRequest, action?: OperatorActionContract, allowNoAction = false): Promise<Session> {
    const session = await deps.store.session(cookie(req) ?? '');
    if (!session) throw forbidden('An active operator session is required.');
    if (!allowNoAction && action && !session.actions.includes(action)) throw forbidden(`The ${action} grant is required.`);
    return session;
  }
  function csrf(req: FastifyRequest, session: Session): void {
    if (req.headers['x-csrf-token'] !== session.csrf) throw forbidden('CSRF token is invalid.');
  }
  app.post('/op/organisations/onboard', async (req) => {
    const session = await authenticated(req, 'onboard'); csrf(req, session);
    const body = (req.body ?? {}) as OperatorOnboardRequest;
    const who = principal(session);
    if (body.validateOnly === true) return deps.control.onboard(who, body.input, { validateOnly: true });
    // With two or more operators who can onboard, the request waits for a second one to approve it.
    if (await deps.control.onboardingNeedsApproval(who)) return deps.control.onboard(who, body.input);
    // Only one operator can onboard, so nobody else could approve. A reason and a fresh step-up stand in for the
    // second person, and both are kept in the audit. The input is checked first, so a typo does not spend the step-up.
    const reason = body.reason?.trim();
    if (!reason) throw validationFailed('Give the reason, which is kept in the audit.', [{ path: 'reason', message: 'Required.' }]);
    const checked = await deps.control.onboard(who, body.input, { validateOnly: true });
    const stepUpId = await spend(session, body, 'onboard', checked.code);
    return deps.control.onboard(who, body.input, { reason, stepUpId });
  });
  app.get('/op/organisations', async (req) => {
    await authenticated(req, 'status');
    const query = req.query as { q?: string; status?: string; tag?: string; limit?: string; offset?: string };
    return directory().listOrganisations(query);
  });
  /** The landing page. Any signed-in operator may open it; each section shows only what their actions allow. */
  app.get('/op/home', async (req) => {
    const session = await authenticated(req);
    return directory().home(session.actions, session.operatorId);
  });
  app.get('/op/onboarding', async (req) => {
    await authenticated(req, 'status');
    const query = req.query as { q?: string; state?: string; limit?: string; offset?: string };
    return directory().onboardingRequests(query);
  });
  app.get('/op/organisations/status', async (req) => {
    const session = await authenticated(req, 'status');
    const query = req.query as { code?: string; requestId?: string };
    if ((!query.code && !query.requestId) || (query.code && query.requestId)) throw validationFailed('Provide exactly one code or requestId.');
    return deps.control.status(principal(session), query);
  });
  app.post('/op/organisations/:requestId/retry', async (req) => {
    const session = await authenticated(req, 'retry'); csrf(req, session);
    return deps.control.retry(principal(session), (req.params as { requestId: string }).requestId);
  });
  for (const action of LIFECYCLE_ACTIONS) {
    app.post(`/op/organisations/:code/${action}`, async (req) => {
      const session = await authenticated(req, action); csrf(req, session);
      const code = canonicalTarget((req.params as { code: string }).code);
      const body = req.body as OperatorLifecycleRequest;
      if ((action === 'suspend' || action === 'close') && !body.reason?.trim()) throw forbidden('A reason is required.');
      if (action === 'close' && deps.approvals && (await deps.approvals.needsApproval())) {
        throw new PlatformError('conflict', 'Closing needs a second operator. Ask for the close, and another operator approves it.');
      }
      const stepUpId = await spend(session, body, action, code);
      return deps.control[action](principal(session), code, body.reason ?? '', stepUpId);
    });
  }

  app.get('/op/organisations/:code/sign-in', async (req) => {
    const session = await authenticated(req, 'sign_in');
    return deps.control.signIn.get(principal(session), canonicalTarget((req.params as { code: string }).code));
  });
  /** A sign-in change: the grant, CSRF, a one-use step-up for `sign_in` on this organisation (when enabled), and a reason. */
  async function signInChange(req: FastifyRequest): Promise<{ session: Session; code: string; body: OperatorSignInChange }> {
    const session = await authenticated(req, 'sign_in'); csrf(req, session);
    const code = canonicalTarget((req.params as { code: string }).code);
    const body = (req.body ?? {}) as OperatorSignInChange;
    if (!body.reason?.trim()) throw forbidden('A reason is required.');
    const stepUpId = await spend(session, body, 'sign_in', code);
    return { session, code, body: { ...body, stepUpId } };
  }
  const providerId = (req: FastifyRequest) => (req.params as { id: string }).id;
  app.put('/op/organisations/:code/sign-in/policy', async (req) => {
    const { session, code, body } = await signInChange(req);
    return deps.control.signIn.savePolicy(principal(session), code, (body as OperatorSignInPolicyRequest).policy, body.reason, body.stepUpId);
  });
  app.put('/op/organisations/:code/sign-in/providers/:id', async (req) => {
    const { session, code, body } = await signInChange(req);
    const provider = (body as OperatorProviderRequest).provider;
    return deps.control.signIn.saveProvider(principal(session), code, { ...provider, id: providerId(req) }, body.reason, body.stepUpId);
  });
  app.delete('/op/organisations/:code/sign-in/providers/:id', async (req) => {
    const { session, code, body } = await signInChange(req);
    return deps.control.signIn.removeProvider(principal(session), code, providerId(req), body.reason, body.stepUpId);
  });
  app.put('/op/organisations/:code/sign-in/providers/:id/policy', async (req) => {
    const { session, code, body } = await signInChange(req);
    return deps.control.signIn.setProviderPolicy(principal(session), code, providerId(req), (body as OperatorProviderPolicyRequest).policy, body.reason, body.stepUpId);
  });
  app.post('/op/organisations/:code/sign-in/providers/:id/test', async (req) => {
    const session = await authenticated(req, 'sign_in'); csrf(req, session);
    return deps.control.signIn.testProvider(principal(session), canonicalTarget((req.params as { code: string }).code), providerId(req));
  });

  const directory = (): OperatorDirectory => {
    if (!deps.directory) throw new Error('Operator directory is not configured.');
    return deps.directory;
  };
  const actor = (session: Session): OperatorActor => ({
    operatorId: session.operatorId, display: session.display, issuer: session.issuer, subject: session.subject,
    sessionId: session.id, authTime: session.authTime, amr: session.amr, acr: session.acr,
  });
  async function stepped(req: FastifyRequest, target: string): Promise<{ session: Session; stepUpId: string | undefined }> {
    const session = await authenticated(req, 'operators'); csrf(req, session);
    const stepUpId = await spend(session, (req.body ?? {}) as { stepUpId?: string }, 'operators', target);
    return { session, stepUpId };
  }
  app.get('/op/operators', async (req) => {
    await authenticated(req, 'operators');
    const query = req.query as { q?: string; status?: string; limit?: string; offset?: string };
    return directory().list(query);
  });
  app.get('/op/operators/:id', async (req) => {
    await authenticated(req, 'operators');
    return directory().get((req.params as { id: string }).id);
  });
  app.post('/op/operators', async (req) => {
    const body = req.body as OperatorCreateRequest;
    operatorActions(body.actions);
    const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
    const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : '';
    if (!subject) throw forbidden('A subject ID is required.');
    if (!displayName) throw forbidden('A display name is required.');
    const { session, stepUpId } = await stepped(req, subject);
    return directory().create(actor(session), body, deps.provider.config.issuer, stepUpId);
  });
  app.put('/op/operators/:id/grants', async (req) => {
    const id = (req.params as { id: string }).id;
    const actions = operatorActions((req.body as OperatorGrantsRequest).actions);
    const { session, stepUpId } = await stepped(req, id);
    return directory().saveGrants(actor(session), id, actions, stepUpId);
  });
  app.put('/op/operators/:id/login', async (req) => {
    const id = (req.params as { id: string }).id;
    const subject = typeof (req.body as OperatorRelinkRequest).subject === 'string' ? (req.body as OperatorRelinkRequest).subject.trim() : '';
    if (!subject) throw forbidden('A subject ID is required.');
    const { session, stepUpId } = await stepped(req, id);
    return directory().relink(actor(session), id, subject, deps.provider.config.issuer, stepUpId);
  });
  app.post('/op/operators/:id/disable', async (req) => {
    const id = (req.params as { id: string }).id;
    const reason = typeof (req.body as OperatorDisableRequest).reason === 'string' ? (req.body as OperatorDisableRequest).reason.trim() : '';
    if (!reason) throw forbidden('A reason is required.');
    const { session, stepUpId } = await stepped(req, id);
    return directory().disable(actor(session), id, reason, stepUpId);
  });
  app.post('/op/operators/:id/enable', async (req) => {
    const id = (req.params as { id: string }).id;
    const reason = typeof (req.body as OperatorEnableRequest).reason === 'string' ? (req.body as OperatorEnableRequest).reason.trim() : '';
    if (!reason) throw forbidden('A reason is required.');
    const { session, stepUpId } = await stepped(req, id);
    return directory().enable(actor(session), id, reason, stepUpId);
  });
  app.post('/op/operators/:id/sessions/end', async (req) => {
    const id = (req.params as { id: string }).id;
    const { sessionId } = (req.body ?? {}) as { sessionId?: unknown };
    if (sessionId !== undefined && typeof sessionId !== 'string') throw forbidden('The session is not recognised.');
    const { session, stepUpId } = await stepped(req, id);
    return directory().endSessions(actor(session), id, sessionId, stepUpId);
  });

  const activityQuery = (req: FastifyRequest, limit: number) => {
    const query = req.query as { q?: string; action?: string; organisation?: string; operator?: string; from?: string; to?: string; offset?: string; kind?: string };
    if (query.kind !== undefined && query.kind !== 'operator' && query.kind !== 'security') throw validationFailed('The kind is not recognised.');
    const kind: 'operator' | 'security' | undefined = query.kind;
    return {
      q: query.q, action: query.action, organisation: query.organisation, operator: query.operator, from: query.from, to: query.to, limit,
      offset: query.offset === undefined ? undefined : Number(query.offset), kind,
    };
  };
  app.get('/op/audit.csv', async (req, reply) => {
    await authenticated(req, 'audit');
    const csv = await directory().activityCsv(activityQuery(req, 5000));
    return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', 'attachment; filename="operator-activity.csv"').send(csv);
  });
  app.get('/op/audit', async (req) => {
    await authenticated(req, 'audit');
    const query = req.query as { limit?: string };
    const limit = query.limit ? Number(query.limit) : 50;
    if (!Number.isInteger(limit)) throw validationFailed('The limit is not a whole number.');
    return directory().activity(activityQuery(req, limit));
  });

  // ---- Closing needs a second operator ----------------------------------------------------------------------------
  const approvals = (): CloseApprovals => {
    if (!deps.approvals) throw new Error('Close approvals are not configured.');
    return deps.approvals;
  };
  const desk = (): OrganisationDesk => {
    if (!deps.desk) throw new Error('The organisation desk is not configured.');
    return deps.desk;
  };
  const invitations = (): OperatorInvitations => {
    if (!deps.invitations) throw new Error('Operator invitations are not configured.');
    return deps.invitations;
  };
  /** Spends the one-use step-up the body carries, for `action` on `target`, when step-up verification is required. */
  async function spend(session: Session, body: { stepUpId?: string }, action: OperatorStepUpActionContract, target: string): Promise<string | undefined> {
    if (!requireStepUp) return undefined;
    if (!body.stepUpId || !(await deps.store.consumeStepUp(body.stepUpId, session.id, action, canonicalTarget(target)))) {
      throw forbidden('A fresh, one-use MFA step-up is required.');
    }
    return body.stepUpId;
  }
  const idParam = (req: FastifyRequest): string => (req.params as { id: string }).id;
  const codeParam = (req: FastifyRequest): string => canonicalTarget((req.params as { code: string }).code);

  app.get('/op/approvals', async (req) => {
    await authenticated(req, 'close');
    return approvals().list();
  });
  app.post('/op/organisations/:code/close-request', async (req) => {
    const session = await authenticated(req, 'close'); csrf(req, session);
    const code = codeParam(req);
    const body = (req.body ?? {}) as OperatorCloseRequestBody;
    const stepUpId = await spend(session, body, 'close', code);
    return approvals().request(actor(session), code, body, stepUpId);
  });
  app.post('/op/approvals/:id/approve', async (req) => {
    const session = await authenticated(req, 'close'); csrf(req, session);
    const body = (req.body ?? {}) as OperatorCloseDecisionBody;
    const id = idParam(req);
    const stepUpId = await spend(session, body, 'close', await approvals().codeOf(id));
    return approvals().approve(actor(session), id, stepUpId, body.reason, (code, reason) => deps.control.close(principal(session), code, reason, stepUpId));
  });
  app.post('/op/approvals/:id/reject', async (req) => {
    const session = await authenticated(req, 'close'); csrf(req, session);
    return approvals().reject(actor(session), idParam(req), ((req.body ?? {}) as OperatorCloseDecisionBody).reason);
  });
  app.post('/op/approvals/:id/cancel', async (req) => {
    const session = await authenticated(req, 'close'); csrf(req, session);
    return approvals().cancel(actor(session), idParam(req));
  });

  // ---- One organisation at a glance --------------------------------------------------------------------------------
  app.get('/op/organisations/:code/insight', async (req) => {
    await authenticated(req, 'status');
    return desk().insight(codeParam(req));
  });
  app.get('/op/tags', async (req) => {
    await authenticated(req, 'status');
    return { tags: await desk().tagNames() };
  });
  app.post('/op/organisations/:code/notes', async (req) => {
    const session = await authenticated(req, 'status'); csrf(req, session);
    return desk().addNote(actor(session), codeParam(req), ((req.body ?? {}) as OperatorNoteRequest).body);
  });
  app.delete('/op/organisations/:code/notes/:id', async (req, reply) => {
    const session = await authenticated(req, 'status'); csrf(req, session);
    await desk().removeNote(actor(session), codeParam(req), idParam(req));
    return reply.status(204).send();
  });
  app.put('/op/organisations/:code/tags', async (req) => {
    const session = await authenticated(req, 'status'); csrf(req, session);
    return { tags: await desk().setTags(actor(session), codeParam(req), ((req.body ?? {}) as OperatorTagsRequest).tags) };
  });
  app.post('/op/organisations/:code/schedule', async (req) => {
    const body = (req.body ?? {}) as OperatorScheduleRequest;
    if (body.action !== 'suspend' && body.action !== 'reactivate') throw validationFailed('Only suspend and reactivate can be scheduled.');
    const session = await authenticated(req, body.action); csrf(req, session);
    const code = codeParam(req);
    const stepUpId = await spend(session, body, body.action, code);
    return desk().schedule(actor(session), code, body, stepUpId);
  });
  app.delete('/op/organisations/:code/schedule/:id', async (req) => {
    const session = await authenticated(req); csrf(req, session);
    if (!session.actions.includes('suspend') && !session.actions.includes('reactivate')) throw forbidden('The suspend or reactivate grant is required.');
    return desk().cancelSchedule(actor(session), codeParam(req), idParam(req));
  });

  // ---- Changes after onboarding ----------------------------------------------------------------------------------
  app.put('/op/organisations/:code/profile', async (req) => {
    const session = await authenticated(req, 'onboard'); csrf(req, session);
    await deps.control.updateProfile(principal(session), codeParam(req), (req.body ?? {}) as OperatorProfileChange);
    return deps.control.status(principal(session), { code: codeParam(req) });
  });
  app.post('/op/organisations/:code/modules', async (req) => {
    const session = await authenticated(req, 'onboard'); csrf(req, session);
    const body = (req.body ?? {}) as OperatorModulesChange;
    return deps.control.addModules(principal(session), codeParam(req), body.modules, body.reason);
  });
  /** The first administrator's one-use set-password link, for a new organisation that cannot send email yet. Shown once. */
  app.post('/op/organisations/:requestId/administrator-link', async (req): Promise<OperatorAdministratorLinkContract> => {
    const session = await authenticated(req, 'onboard'); csrf(req, session);
    const base = (deps.memberBaseUrl ?? '').trim().replace(/\/+$/, '');
    if (!base) throw new PlatformError('conflict', 'Links to the organisation app are not set up. Set PUBLIC_BASE_URL for the console.');
    const link = await deps.control.administratorLink(principal(session), (req.params as { requestId: string }).requestId);
    return { url: `${base}${link.path}`, expiresAt: new Date(Date.now() + link.expiresInMinutes * 60_000).toISOString(), administrator: link.administrator };
  });
  app.get('/op/onboarding/options', async (req): Promise<OperatorOnboardingOptionsContract> => {
    const session = await authenticated(req, 'onboard');
    const { modules, languages } = await deps.control.onboardingOptions(principal(session));
    return {
      modules, languages, registrationTypes: REGISTRATION_TYPE_SUGGESTIONS, regions: await desk().regions(),
      approvalRequired: await deps.control.onboardingNeedsApproval(principal(session)),
    };
  });
  // ---- A new organisation waits for a second operator ---------------------------------------------------------------
  const requestParam = (req: FastifyRequest): string => (req.params as { requestId: string }).requestId;
  /** Approving creates the organisation, so it needs the same one-use step-up as a close, for this organisation's code. */
  app.post('/op/onboarding/:requestId/approve', async (req) => {
    const session = await authenticated(req, 'onboard'); csrf(req, session);
    const body = (req.body ?? {}) as OperatorOnboardingDecisionBody;
    const requestId = requestParam(req);
    const stepUpId = await spend(session, body, 'onboard', await directory().onboardingCode(requestId));
    return deps.control.approveOnboarding(principal(session), requestId, body.reason, stepUpId);
  });
  app.post('/op/onboarding/:requestId/reject', async (req) => {
    const session = await authenticated(req, 'onboard'); csrf(req, session);
    return deps.control.rejectOnboarding(principal(session), requestParam(req), ((req.body ?? {}) as OperatorOnboardingDecisionBody).reason ?? '');
  });
  app.post('/op/onboarding/:requestId/cancel', async (req) => {
    const session = await authenticated(req, 'onboard'); csrf(req, session);
    return deps.control.cancelOnboarding(principal(session), requestParam(req));
  });
  app.get('/op/onboarding/check-code', async (req) => {
    const session = await authenticated(req, 'onboard');
    const query = req.query as { code?: string; requestId?: string };
    return deps.control.checkCode(principal(session), query.code ?? '', query.requestId);
  });

  // ---- Several sign-in changes, one verification ------------------------------------------------------------------
  app.put('/op/organisations/:code/sign-in/batch', async (req) => {
    const { session, code, body } = await signInChange(req);
    const changes = (body as OperatorSignInBatchRequest).changes;
    if (!Array.isArray(changes) || !changes.length || changes.length > SIGN_IN_BATCH_LIMIT) {
      throw validationFailed(`Send between 1 and ${SIGN_IN_BATCH_LIMIT} changes at once.`);
    }
    type ServiceChange = Parameters<typeof deps.control.signIn.applyBatch>[2][number];
    const batch = changes.map((change): ServiceChange => {
      switch (change.kind) {
        case 'policy': return { kind: 'policy', policy: change.policy };
        case 'provider': return { kind: 'provider', provider: { ...change.provider, id: change.id } };
        case 'provider_policy': return { kind: 'provider_policy', providerId: change.id, policy: change.policy };
        case 'remove_provider': return { kind: 'remove_provider', providerId: change.id };
        default: throw validationFailed('A sign-in change is not recognised.');
      }
    });
    // All of the changes or none: the platform runs them in one transaction and names a refused change in its message.
    return deps.control.signIn.applyBatch(principal(session), code, batch, body.reason, body.stepUpId);
  });

  // ---- Inviting operators by email -------------------------------------------------------------------------------
  app.get('/op/operator-invitations', async (req) => {
    await authenticated(req, 'operators');
    return invitations().list();
  });
  app.post('/op/operator-invitations', async (req) => {
    const body = (req.body ?? {}) as OperatorInviteRequest;
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!email) throw forbidden('An email address is required.');
    const { session, stepUpId } = await stepped(req, email);
    return invitations().create(actor(session), body, stepUpId);
  });
  app.post('/op/operator-invitations/:id/revoke', async (req) => {
    const id = idParam(req);
    const { session, stepUpId } = await stepped(req, id);
    return invitations().revoke(actor(session), id, stepUpId);
  });
  if (deps.webRoot) {
    app.register(fastifyStatic, { root: deps.webRoot, wildcard: false });
    app.setNotFoundHandler((req, reply) => req.url.startsWith('/op/') ? reply.status(404).send({ code: 'not_found' }) : reply.sendFile('index.html'));
  }
  return app;
}
