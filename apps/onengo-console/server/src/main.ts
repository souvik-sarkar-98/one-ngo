import { join } from 'node:path';
import {
  PATHS, connectorHttpFromEnvironment, createLogger, createOperatorRuntime, databaseReady, encryptionKeysFromEnvironment,
  installationOidcSummaryFromEnvironment, openOperatorDatabase, operatorRetentionFromEnvironment,
} from '@onengo/platform/operator';
import { buildOperatorServer } from './http/server.js';
import { isLocalAddress, OperatorProvider } from './operators/provider.js';
import { CloseApprovals } from './operators/approvals.js';
import { OrganisationDesk } from './operators/desk.js';
import { OperatorDirectory } from './operators/directory.js';
import { OperatorInvitations } from './operators/invitations.js';
import { OperatorStore, SecretBox } from './operators/security.js';
import { runConsoleTick } from './operators/tick.js';
import { assertConsoleSettings, consoleMfaEnabled, consoleMfaPolicy } from './settings.js';

const required = (name: string): string => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Set ${name}.`);
  return value;
};
const key = (): Buffer => {
  const value = required('CONSOLE_ENCRYPTION_KEY');
  const decoded = /^[0-9a-f]{64}$/i.test(value) ? Buffer.from(value, 'hex') : Buffer.from(value, 'base64');
  if (decoded.length !== 32) throw new Error('CONSOLE_ENCRYPTION_KEY must be 32 bytes encoded as hex or base64.');
  return decoded;
};

assertConsoleSettings(process.env);
const mfaEnabled = consoleMfaEnabled(process.env);
const retention = operatorRetentionFromEnvironment(process.env);
const logger = createLogger();
const db = await openOperatorDatabase(process.env);
const encryptionKey = key();
const publicBaseUrl = required('CONSOLE_PUBLIC_BASE_URL').replace(/\/$/, '');
const connectorHttp = connectorHttpFromEnvironment(process.env);
// Organisation secrets the console writes (sign-in client secrets) are read by the main server, so they use
// its ENCRYPTION_KEY. CONSOLE_ENCRYPTION_KEY stays for the console's own sessions and sign-in state.
const runtime = await createOperatorRuntime(db, {
  tokenSecret: required('CONSOLE_INTERNAL_TOKEN_SECRET'),
  ...encryptionKeysFromEnvironment(process.env, required),
  logger, publicBaseUrl, paths: PATHS, connectorHttp,
}, {
  sharedProviders: installationOidcSummaryFromEnvironment(process.env),
  http: connectorHttp,
}, {
  requireStepUp: mfaEnabled,
});
const mfa = consoleMfaPolicy(process.env);
if (!mfaEnabled) {
  logger.log('INFO', 'Operator MFA and step-up verification are disabled (CONSOLE_MFA_ENABLED=false).', {});
} else if (!mfa) {
  logger.log('WARNING', 'Operator sign-in does not require a second factor. Set CONSOLE_OIDC_MFA_AMR or CONSOLE_OIDC_MFA_ACR.', {});
}
const provider = new OperatorProvider({
  issuer: required('CONSOLE_OIDC_ISSUER'),
  clientId: required('CONSOLE_OIDC_CLIENT_ID'),
  clientSecret: process.env.CONSOLE_OIDC_CLIENT_SECRET,
  redirectUri: `${publicBaseUrl}/op/auth/callback`,
  audience: required('CONSOLE_OIDC_AUDIENCE'),
  mfa,
});
await provider.check().catch(async (error: unknown) => {
  logger.log('CRITICAL', 'Start-up failed: the operator identity provider could not be reached or is misconfigured', {}, error);
  await runtime.close();
  process.exit(1);
});
const desk = new OrganisationDesk(db, logger);
const app = buildOperatorServer({
  store: new OperatorStore(db, new SecretBox(encryptionKey)),
  directory: new OperatorDirectory(db),
  approvals: new CloseApprovals(db),
  desk,
  invitations: new OperatorInvitations(db),
  // The organisation app's address, where a first administrator opens their set-password link. The same PUBLIC_BASE_URL the organisation app reads.
  memberBaseUrl: (process.env.PUBLIC_BASE_URL?.trim() ?? '').replace(/\/+$/, ''),
  provider, control: runtime.control,
  webRoot: process.env.CONSOLE_WEB_ROOT ?? join(process.cwd(), 'dist', 'web'),
  logger,
  ready: () => databaseReady(db),
  tick: () => runConsoleTick({ desk, control: runtime.control, db, retention }),
  tickSecret: process.env.CONSOLE_TICK_SECRET?.trim() || undefined,
  trustAppEngineCron: !!process.env.GAE_SERVICE,
  requireStepUp: mfaEnabled,
});
// Suspends and reactivations that were scheduled run when they come due, as the operator who scheduled them. This
// check runs only while an instance is up; with none, the scheduler's /internal/tick (cron.yaml) runs them.
const runSchedules = () => desk.runDue(runtime.control).catch((error: unknown) => logger.log('ERROR', 'Scheduled organisation changes could not be run', {}, error));
const schedules = setInterval(() => void runSchedules(), 60_000);
schedules.unref();
let closing = false;
const close = async () => {
  if (closing) return;
  closing = true;
  clearInterval(schedules);
  const sweep = setInterval(() => app.server.closeIdleConnections(), 100);
  try {
    await app.close();
  } finally {
    clearInterval(sweep);
  }
  await runtime.close();
  process.exit(0);
};
process.once('SIGTERM', () => void close());
process.once('SIGINT', () => void close());
await app.listen({ host: isLocalAddress(publicBaseUrl) ? '127.0.0.1' : '0.0.0.0', port: Number(process.env.PORT ?? 8081) });
logger.log('INFO', 'console server listening', { port: Number(process.env.PORT ?? 8081) });