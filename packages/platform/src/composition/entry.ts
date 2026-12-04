import { fileAuditArchiver, gcsAuditArchiver } from '../infrastructure/audit/audit-archive.js';
import { parseKey, parseKeys } from '@onengo/kernel/crypto';
import { gcsJsonClient, metadataServerToken } from '@onengo/kernel/files';
import { checkMemory, JsonLogger } from '@onengo/kernel/observability';
import type { EmailTransport, Logger } from '@onengo/kernel/ports';
import { connectSupportedDatabase, databaseUnreachable, unsupportedFields } from '../infrastructure/postgres/database-support.js';
import type { Database } from '../infrastructure/postgres/db.js';
import { connectorAllowedHosts, fetchConnectorHttp, type ConnectorHttp } from '../infrastructure/connectors/http.js';
import { CASHFREE_HOSTS, CashfreeProvider, RAZORPAY_API_BASE, RazorpayProvider, type PaymentProvider } from '../infrastructure/payments/providers.js';
import { PgDatabase } from '../infrastructure/postgres/pg-database.js';
import type { OperatorRetentionPolicy, RetentionPolicy } from '../infrastructure/postgres/retention.js';
import type { OidcProviderConfig } from '../application/identity/oidc.js';
import type { Environment } from '@onengo/kernel/env';
export type { Environment } from '@onengo/kernel/env';

/**
 * What the process entry points (main, deploy, organisation) need that belongs to the installation:
 * its logger, database and keys, read from the environment. Organisation files use the storage connector chosen in Settings. The entry points
 * import these instead of the adapters. Outgoing email is the organisation's email connector, not SMTP.
 */
export type { Database, Logger, EmailTransport };

export const createLogger = (): Logger => new JsonLogger();

/** The fields of a start-up database failure that are safe to log. */
export const databaseFailureFields = (error: unknown) => unsupportedFields(error);

/** Whether an error means the database could not be reached, rather than that a statement failed. */
export const isDatabaseUnreachable = (error: unknown) => databaseUnreachable(error);

function targetEnvironment(env: Environment, connectionString: string): NodeJS.ProcessEnv {
  return { ...env, DATABASE_URL: connectionString };
}

function requiredDatabaseUrl(env: Environment, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Set ${name} to a PostgreSQL connection string.`);
  return value;
}

/** The server's PostgreSQL pool. */
export function openServerDatabase(env: Environment): Promise<Database> {
  const connectionString = requiredDatabaseUrl(env, 'SYSTEM_DATABASE_URL');
  const runtimeConnectionString = requiredDatabaseUrl(env, 'RUNTIME_DATABASE_URL');
  const ca = getCaFromEnv();
  return connectSupportedDatabase(targetEnvironment(env, connectionString), (url) =>
    PgDatabase.connect({
      connectionString: ca ? stripSslMode(url) : url,
      runtimeConnectionString: ca ? stripSslMode(runtimeConnectionString) : runtimeConnectionString,
      maxConnections: Number(env.DATABASE_POOL_SIZE ?? 3),
      ...(ca ? { caCertificate: ca } : {})
    })
  ).then(({ db }) => db);
}

/** `CONNECTOR_ALLOWED_HOSTS`: the connector transport, refusing non-public addresses except for the listed hosts. */
export function connectorHttpFromEnvironment(env: Environment): ConnectorHttp {
  return fetchConnectorHttp({ allowedHosts: connectorAllowedHosts(env.CONNECTOR_ALLOWED_HOSTS) });
}

function httpsBase(env: Environment, name: string): string | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name} is not an address: ${raw}`);
  }
  if (url.protocol !== 'https:') throw new Error(`${name} must be an https:// address.`);
  return raw;
}

/** An https origin: no user, path, query, or fragment. A trailing slash is accepted and dropped. */
function httpsOrigin(env: Environment, name: string): string | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name} is not an address: ${raw}`);
  }
  if (url.protocol !== 'https:') throw new Error(`${name} must be an https:// address.`);
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new Error(`${name} must be an https origin, with no path.`);
  }
  return url.origin;
}

/** `PWNED_PASSWORDS_API_BASE` replaces `https://api.pwnedpasswords.com`. Unset keeps Have I Been Pwned. */
export function pwnedPasswordsApiBaseFromEnvironment(env: Environment): string | undefined {
  return httpsOrigin(env, 'PWNED_PASSWORDS_API_BASE');
}

/**
 * The payment gateways. `RAZORPAY_API_BASE` replaces `https://api.razorpay.com`; `CASHFREE_API_BASE`, when set,
 * replaces both the Cashfree sandbox and production hosts. Unset keeps the real hosts.
 */
export function paymentProvidersFromEnvironment(env: Environment): PaymentProvider[] {
  const razorpay = httpsBase(env, 'RAZORPAY_API_BASE') ?? RAZORPAY_API_BASE;
  const cashfree = httpsBase(env, 'CASHFREE_API_BASE');
  return [
    new RazorpayProvider(undefined, razorpay),
    new CashfreeProvider(undefined, undefined, cashfree ? { sandbox: cashfree, production: cashfree } : CASHFREE_HOSTS),
  ];
}

/** Reads the CA from env. Supports raw PEM, PEM with literal "\n", or base64. */
export function getCaFromEnv(): string | undefined {
  const raw = process.env.DB_CA_CERT?.trim();
  if (!raw) return undefined;
  if (raw.includes("BEGIN CERTIFICATE")) {
    console.log('Certificate found in environment variable. Encoding Type: raw');
    return raw.replace(/\\n/g, "\n"); // handles single-line "\n" escaped values
  }
  console.log('Certificate found in environment variable. Encoding Type: base64');
  // otherwise assume base64-encoded PEM
  return Buffer.from(raw, "base64").toString("utf8");
}

/** Removes sslmode so it can't override the ssl object below. */
export function stripSslMode(connectionString: string): string {
  const url = new URL(connectionString);
  if (url.searchParams.has("sslmode")) {
    url.searchParams.delete("sslmode");
    console.warn("SSL mode set. This will be ignored because we are using SSL certificates.");
  }
  return url.toString();
}

/** The deploy step's database, after the supported-version check. */
export async function openDeployDatabase(env: Environment): Promise<Database> {
  const connectionString = requiredDatabaseUrl(env, 'OWNER_DATABASE_URL');
  const ca = getCaFromEnv();
  return (await connectSupportedDatabase(targetEnvironment(env, connectionString), (url) =>
    PgDatabase.connect({
      connectionString: ca ? stripSslMode(url) : url,
      maxConnections: 2,
      ...(ca ? { caCertificate: ca } : {})
    }))).db;
}

/** The operator control-plane database. */
export function openOperatorDatabase(env: Environment = process.env): Promise<Database> {
  const connectionString = requiredDatabaseUrl(env, 'CONSOLE_SYSTEM_DATABASE_URL');
  const runtimeConnectionString = requiredDatabaseUrl(env, 'CONSOLE_RUNTIME_DATABASE_URL');
  const ca = getCaFromEnv();

  return connectSupportedDatabase(targetEnvironment(env, connectionString), (url) =>
    PgDatabase.connect({
      connectionString: ca ? stripSslMode(url) : url,
      runtimeConnectionString: ca ? stripSslMode(runtimeConnectionString) : runtimeConnectionString,
      maxConnections: 2,
      ...(ca ? { caCertificate: ca } : {})
    }),
  ).then(({ db }) => db);
}

const GOOGLE_ISSUER = 'https://accounts.google.com';

/**
 * `OIDC_*`: the sign-in provider every NGO on this installation may opt into; none when `OIDC_CLIENT_ID` is
 * not set. Any OpenID Connect issuer works; Google is the default. Each `OIDC_*` name falls back to the older
 * `GOOGLE_*` one, and the provider id stays `google` for the Google issuer so existing opt-ins keep working.
 */
export function installationOidcFromEnvironment(env: Environment): OidcProviderConfig[] {
  const clientSecret = oidcSetting(env, 'CLIENT_SECRET');
  return installationOidcSummaryFromEnvironment(env).map(({ allowedDomains, ...provider }) => {
    if (!clientSecret) throw new Error('Set OIDC_CLIENT_SECRET.');
    return { ...provider, clientSecret, ...(allowedDomains.length ? { allowedDomains } : {}) };
  });
}

/**
 * The shared provider without its secret, for the operator console, which shows and configures each NGO's
 * opt-in but never signs anyone in. It reads the same `OIDC_*` (or `GOOGLE_*`) settings as the main server.
 */
export function installationOidcSummaryFromEnvironment(env: Environment): { id: string; label: string; issuer: string; clientId: string; allowedDomains: string[] }[] {
  const clientId = oidcSetting(env, 'CLIENT_ID');
  if (!clientId) return [];
  const issuer = oidcSetting(env, 'ISSUER') ?? GOOGLE_ISSUER;
  const legacyGoogle = !env.OIDC_ISSUER?.trim() && !env.OIDC_CLIENT_ID?.trim();
  const google = legacyGoogle || issuer === GOOGLE_ISSUER;
  const id = env.OIDC_PROVIDER_ID?.trim() || (google ? 'google' : 'sso');
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(id)) throw new Error('OIDC_PROVIDER_ID must be lowercase letters, digits, or -.');
  const allowedDomains = oidcSetting(env, 'ALLOWED_DOMAINS')?.split(',').map((d) => d.trim().toLowerCase()).filter(Boolean) ?? [];
  return [{ id, label: env.OIDC_PROVIDER_LABEL?.trim() || (google ? 'Google' : 'Single sign-on'), issuer, clientId, allowedDomains }];
}

const oidcSetting = (env: Environment, name: string) => env[`OIDC_${name}`]?.trim() || env[`GOOGLE_${name}`]?.trim() || undefined;

/** `ENCRYPTION_KEY` and `ENCRYPTION_KEY_PREVIOUS`. */
export function encryptionKeysFromEnvironment(env: Environment, required: (name: string) => string): { encryptionKey: Buffer; previousEncryptionKeys: Buffer[] | undefined } {
  return { encryptionKey: parseKey(required('ENCRYPTION_KEY')), previousEncryptionKeys: parseKeys(env.ENCRYPTION_KEY_PREVIOUS) };
}

/** Days audit rows stay in the database before they are archived, when `AUDIT_RETENTION_DAYS` is not set. */
export const AUDIT_RETENTION_DAYS_DEFAULT = 548; // one and a half years

/**
 * Audit rows older than `AUDIT_RETENTION_DAYS` (default 548, one and a half years) are archived before they are
 * deleted: to the Cloud Storage bucket `AUDIT_ARCHIVE_BUCKET` (under `AUDIT_ARCHIVE_PREFIX`, default
 * `audit-archive/`), else to the folder `AUDIT_ARCHIVE_DIR`. With neither set nothing is archived or deleted, so
 * the audit log is never lost by default. The bucket is used on App Engine, whose local disk does not persist.
 */
export function auditArchiveFromEnvironment(
  env: Environment,
  accessToken: () => Promise<string> = metadataServerToken(),
): Pick<RetentionPolicy, 'auditDays' | 'archiveAudit'> {
  const bucket = env.AUDIT_ARCHIVE_BUCKET?.trim();
  const dir = env.AUDIT_ARCHIVE_DIR?.trim();
  if (!bucket && !dir) return {};
  const raw = env.AUDIT_RETENTION_DAYS?.trim();
  const auditDays = raw ? Number(raw) : AUDIT_RETENTION_DAYS_DEFAULT;
  if (!Number.isInteger(auditDays) || auditDays < 1) {
    throw new Error(`AUDIT_RETENTION_DAYS must be a whole number of days, at least 1 (got '${raw}').`);
  }
  const archiveAudit = bucket
    ? gcsAuditArchiver(gcsJsonClient({ bucket, accessToken }), env.AUDIT_ARCHIVE_PREFIX ?? 'audit-archive/')
    : fileAuditArchiver(dir!);
  return { auditDays, archiveAudit };
}

function wholeNumber(env: Environment, name: string, minimum = 1): number | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < minimum) throw new Error(`${name} must be a whole number, at least ${minimum} (got '${raw}').`);
  return n;
}

/**
 * How long the main server's tick keeps short-lived data, PENDING CONFIRMATION (review open question 6). Each
 * unset name keeps its RETENTION_DEFAULTS value: PASSKEY_CHALLENGE_RETENTION_DAYS (1), NOTIFICATION_RETENTION_DAYS
 * (180, read or not in-app), NOTIFICATION_UNREAD_RETENTION_DAYS (365), JOB_RETENTION_DAYS (90),
 * IMPORT_RETENTION_DAYS (90), CONNECTOR_DELIVERY_RETENTION_DAYS (90) and TENANT_BIND_KEY_IDLE_HOURS (168, at least 24).
 */
export function retentionPeriodsFromEnvironment(env: Environment): Omit<RetentionPolicy, 'auditDays' | 'archiveAudit' | 'financialRetentionYears' | 'batchSize'> {
  return {
    passkeyChallengeDays: wholeNumber(env, 'PASSKEY_CHALLENGE_RETENTION_DAYS'),
    notificationDays: wholeNumber(env, 'NOTIFICATION_RETENTION_DAYS'),
    unreadNotificationDays: wholeNumber(env, 'NOTIFICATION_UNREAD_RETENTION_DAYS'),
    jobDays: wholeNumber(env, 'JOB_RETENTION_DAYS'),
    importDays: wholeNumber(env, 'IMPORT_RETENTION_DAYS'),
    connectorDeliveryDays: wholeNumber(env, 'CONNECTOR_DELIVERY_RETENTION_DAYS'),
    bindKeyIdleHours: wholeNumber(env, 'TENANT_BIND_KEY_IDLE_HOURS', 24),
  };
}

/**
 * How long the console's tick keeps its short-lived data, PENDING CONFIRMATION (review open question 6). Each unset
 * name keeps its OPERATOR_RETENTION_DEFAULTS value: CONSOLE_LOGIN_STATE_RETENTION_DAYS (1),
 * CONSOLE_STEP_UP_RETENTION_DAYS (1), CONSOLE_SESSION_RETENTION_DAYS (30), CONSOLE_SECURITY_EVENT_RETENTION_DAYS
 * (90, at least 7) and CONSOLE_ONBOARDING_INPUT_RETENTION_DAYS (90).
 */
export function operatorRetentionFromEnvironment(env: Environment): OperatorRetentionPolicy {
  return {
    loginStateDays: wholeNumber(env, 'CONSOLE_LOGIN_STATE_RETENTION_DAYS'),
    stepUpDays: wholeNumber(env, 'CONSOLE_STEP_UP_RETENTION_DAYS'),
    sessionDays: wholeNumber(env, 'CONSOLE_SESSION_RETENTION_DAYS'),
    securityEventDays: wholeNumber(env, 'CONSOLE_SECURITY_EVENT_RETENTION_DAYS', 7),
    onboardingInputDays: wholeNumber(env, 'CONSOLE_ONBOARDING_INPUT_RETENTION_DAYS'),
  };
}

/** Each serving instance checks its own memory; cron ticks reach one instance and can be an hour apart. */
export function watchMemory(logger: Logger, memoryAlertMb: number | undefined, everyMs: number): void {
  setInterval(() => checkMemory(logger, memoryAlertMb), everyMs).unref();
}
