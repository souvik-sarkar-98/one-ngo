import { sql, type RawBuilder, type SqlBool } from 'kysely';
import type { Database } from './db.js';
import { typed, type DB, type TypedDb } from './kysely.js';
import { allowLongRunning, LONG_RUNNING } from './long-running.js';

export interface RetentionPolicy {
  /** Processed background events. */
  outboxDoneDays?: number;
  outboxFailedDays?: number;
  automationRunDays?: number;
  scriptRunDays?: number;
  /**
   * Audit events older than this are archived and then deleted. Unset keeps
   * the audit log in the database forever.
   */
  auditDays?: number;
  /** Must durably store the rows before it resolves; deletion happens only after. */
  archiveAudit?: (tenantId: string, rows: Record<string, unknown>[]) => Promise<void>;
  batchSize?: number;
  /**
   * PENDING CONFIRMATION (review open question 6), like every period below: the defaults are in
   * RETENTION_DEFAULTS. Days after it expired that a passkey challenge is removed.
   */
  passkeyChallengeDays?: number;
  /** Notifications read in the app, and those sent by email or another channel. */
  notificationDays?: number;
  /** In-app notifications nobody read. */
  unreadNotificationDays?: number;
  /** Days after it finished that a job and its items go, unless an import or a data migration still shows it. */
  jobDays?: number;
  /** Days after it finished that an import goes. Its file was already removed with other unlinked uploads. */
  importDays?: number;
  connectorDeliveryDays?: number;
  /** Hours without a refresh after which a process's tenant bind key is taken as dead; at least 24. */
  bindKeyIdleHours?: number;
  /**
   * Whole years financial records are kept after their date; at least 1.
   * PENDING COUNSEL CONFIRMATION: defaults to FINANCIAL_RETENTION_YEARS_DEFAULT.
   */
  financialRetentionYears?: number;
}

export interface RetentionResult {
  deleted: Record<string, number>;
  auditArchived: number;
}

/**
 * PENDING CONFIRMATION (review open question 6): how long short-lived data is kept, until the product owner and
 * counsel agree the periods. Each installation can set its own (retentionPeriodsFromEnvironment).
 */
export const RETENTION_DEFAULTS = {
  passkeyChallengeDays: 1,
  notificationDays: 180,
  unreadNotificationDays: 365,
  jobDays: 90,
  importDays: 90,
  connectorDeliveryDays: 90,
  bindKeyIdleHours: 168,
} as const satisfies Partial<Record<keyof RetentionPolicy, number>>;

export interface OperatorRetentionPolicy {
  /** PENDING CONFIRMATION (review open question 6), like every period here; defaults in OPERATOR_RETENTION_DEFAULTS. */
  loginStateDays?: number;
  stepUpDays?: number;
  /** Days after it expired that a session goes, unless the audit points at it or it is the operator's latest. */
  sessionDays?: number;
  /** Anonymous console security events (refused sign-ins, rate limits); at least 7. Operator actions are never purged. */
  securityEventDays?: number;
  /** Days after an onboarding request ended that its contents (the administrator's name and email) are cleared. */
  onboardingInputDays?: number;
  batchSize?: number;
}

export const OPERATOR_RETENTION_DEFAULTS = {
  loginStateDays: 1,
  stepUpDays: 1,
  sessionDays: 30,
  securityEventDays: 90,
  onboardingInputDays: 90,
} as const satisfies Partial<Record<keyof OperatorRetentionPolicy, number>>;

export interface OperatorRetentionResult {
  deleted: Record<string, number>;
  /** Rows kept with their sensitive column cleared: ended sessions' provider tokens, ended onboarding requests' input. */
  cleared: Record<string, number>;
}

/**
 * PENDING COUNSEL CONFIRMATION. Eight years after their date, the common
 * Indian statutory practice for books of account; counsel has not confirmed
 * the period. Each installation can set its own (FINANCIAL_RETENTION_YEARS).
 */
export const FINANCIAL_RETENTION_YEARS_DEFAULT = 8;

/**
 * Financial records: journals, receipts and payments, and what they point at.
 * Retention never deletes them, and erasure keeps them; the database already
 * refuses to delete posted journals and issued receipts.
 */
export const FINANCIAL_TABLES = [
  'ledger_account',
  'fiscal_period',
  'journal_entry',
  'journal_line',
  'money_account',
  'bank_statement_line',
  'bank_reconciliation',
  'transfer',
  'receipt_series',
  'receipt',
  'receipt_issuer',
  'receipt_signatory_file',
  'receipt_content',
  'payment_intent',
  'payment_event',
] as const satisfies readonly (keyof DB)[];

/** The financial retention period in years this installation uses (pending counsel confirmation). */
export function financialRetentionYears(policy: Pick<RetentionPolicy, 'financialRetentionYears'> = {}): number {
  return days(policy.financialRetentionYears, FINANCIAL_RETENTION_YEARS_DEFAULT);
}

function days(value: number | undefined, fallback: number): number {
  const n = Math.trunc(Number(value ?? fallback));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

/** Removes data that has served its purpose, in bounded batches so a tick stays short. */
export async function applyRetention(db: Database, policy: RetentionPolicy = {}): Promise<RetentionResult> {
  const limit = days(policy.batchSize, 5000);
  const d = RETENTION_DEFAULTS;
  const age = (column: string, n: number) => sql<SqlBool>`${sql.ref(column)} < now() - make_interval(days => ${n})`;
  // An import's results and a data migration's failed rows are read from the job's items, so those jobs stay with them.
  const finishedJobs = sql`select j.id from job j
    where j.status in ('done', 'failed', 'cancelled') and ${age('j.finished_at', days(policy.jobDays, d.jobDays))}
      and not exists (select 1 from record_import i where i.job_id = j.id)
      and not exists (select 1 from migration_profile p where p.job_id = j.id)`;
  const rules: [keyof DB, RawBuilder<SqlBool>][] = [
    ['outbox_event', sql`status = 'done' and processed_at < now() - make_interval(days => ${days(policy.outboxDoneDays, 7)})`],
    ['outbox_event', sql`status = 'failed' and created_at < now() - make_interval(days => ${days(policy.outboxFailedDays, 30)})`],
    ['automation_run', sql`done_at < now() - make_interval(days => ${days(policy.automationRunDays, 90)})`],
    ['script_run', sql`at < now() - make_interval(days => ${days(policy.scriptRunDays, 90)})`],
    ['email_code', sql`expires_at < now() - interval '1 day'`],
    ['password_token', sql`expires_at < now() - interval '7 days'`],
    ['oidc_login', sql`expires_at < now() - interval '1 day'`],
    ['connector_oauth_state', sql`expires_at < now() - interval '1 day'`],
    ['refresh_token', sql`expires_at < now() - interval '7 days'`],
    ['auth_throttle', sql`window_started_at < now() - interval '1 day' and (locked_until is null or locked_until < now())`],
    ['rate_limit', sql`window_started_at < now() - interval '1 day'`],
    ['idempotency_key', sql`created_at < now() - interval '24 hours'`],
    ['passkey_challenge', age('expires_at', days(policy.passkeyChallengeDays, d.passkeyChallengeDays))],
    ['notification', sql`${age('created_at', days(policy.notificationDays, d.notificationDays))} and (channel <> 'inApp' or read_at is not null)`],
    ['notification', age('created_at', days(policy.unreadNotificationDays, d.unreadNotificationDays))],
    ['connector_delivery', age('created_at', days(policy.connectorDeliveryDays, d.connectorDeliveryDays))],
    // Imports first, then items, then jobs: each frees the next, a batch per tick.
    ['record_import', sql`status in ('done', 'failed') and ${age('updated_at', days(policy.importDays, d.importDays))}`],
    ['job_item', sql`job_id in (${finishedJobs})`],
    ['job', sql`id in (${finishedJobs}) and not exists (select 1 from job_item i where i.job_id = job.id)`],
  ];
  const financial = new Set<string>(FINANCIAL_TABLES);
  if (rules.some(([table]) => financial.has(table))) throw new Error('Retention never deletes financial records.');
  const deleted: Record<string, number> = {};
  for (const [table, where] of rules) {
    const result = await db.asSystem(async (tx) => {
      const k = typed(tx);
      await allowLongRunning(k, LONG_RUNNING.retention);
      const batch = k.selectFrom(table).select(sql`ctid`.as('ctid')).where(where).limit(limit);
      return k.deleteFrom(table).where(sql<SqlBool>`ctid = any(array(${batch}))`).executeTakeFirstOrThrow();
    });
    deleted[table] = (deleted[table] ?? 0) + Number(result.numDeletedRows);
  }
  const idleHours = days(policy.bindKeyIdleHours, d.bindKeyIdleHours);
  deleted.tenant_bind_key = await db.asSystem(async (tx) =>
    Number((await sql<{ n: number }>`select app_purge_tenant_bind_keys(${idleHours}) as n`.execute(typed(tx))).rows[0]?.n ?? 0),
  );

  let auditArchived = 0;
  if (policy.auditDays !== undefined && policy.archiveAudit) {
    const tenants = await db.asSystem((tx) => typed(tx).selectFrom('tenant').select('id').execute());
    for (const { id } of tenants) {
      const rows = await db.asSystem(async (tx) => {
        const k = typed(tx);
        await allowLongRunning(k, LONG_RUNNING.retention);
        return k
          .selectFrom('audit_event')
          .selectAll()
          .where('tenant_id', '=', id)
          .where('at', '<', sql<Date>`now() - make_interval(days => ${policy.auditDays})`)
          .orderBy('id')
          .limit(limit)
          .execute();
      });
      if (!rows.length) continue;
      // Archived outside any transaction: the upload can be slow, and the rows go only once it has succeeded.
      await policy.archiveAudit(id, rows);
      const ids = rows.map((r) => r.id);
      await db.asSystem(async (tx) => {
        const k = typed(tx);
        await allowLongRunning(k, LONG_RUNNING.retention);
        await k
          .deleteFrom('audit_event')
          .where('id', '=', sql<string>`any(${ids}::bigint[])`)
          .execute();
      });
      auditArchived += rows.length;
    }
  }
  return { deleted, auditArchived };
}

/**
 * The console's share of retention, run by its tick as ngo_operator, in the same bounded batches. A session or
 * step-up stays while the platform audit or a waiting scheduled change points at it, and the platform audit
 * loses only anonymous security events (app_purge_security_events).
 */
export async function applyOperatorRetention(db: Database, policy: OperatorRetentionPolicy = {}): Promise<OperatorRetentionResult> {
  const limit = days(policy.batchSize, 5000);
  const d = OPERATOR_RETENTION_DEFAULTS;
  const age = (column: string, n: number) => sql<SqlBool>`${sql.ref(column)} < now() - make_interval(days => ${n})`;
  // A scheduled change runs later with its operator's session and step-up, and its audit row names both.
  const waiting = (column: 'sessionId' | 'stepUpId', id: string) =>
    sql`exists (select 1 from organisation_schedule s where s.status = 'scheduled' and s.evidence->>${column} = ${sql.ref(id)}::text)`;
  const rules: [keyof DB, RawBuilder<SqlBool>][] = [
    ['operator_login_state', age('expires_at', days(policy.loginStateDays, d.loginStateDays))],
    ['operator_step_up', sql`${age('expires_at', days(policy.stepUpDays, d.stepUpDays))}
      and not exists (select 1 from platform_audit a where a.step_up_id = operator_step_up.id)
      and not exists (select 1 from organisation_close_request r where r.request_step_up_id = operator_step_up.id)
      and not ${waiting('stepUpId', 'operator_step_up.id')}`],
    // The operator's latest session stays: the operator list shows when each last signed in.
    ['operator_session', sql`${age('expires_at', days(policy.sessionDays, d.sessionDays))}
      and not exists (select 1 from operator_step_up u where u.session_id = operator_session.id)
      and not exists (select 1 from platform_audit a where a.operator_session_id = operator_session.id)
      and not ${waiting('sessionId', 'operator_session.id')}
      and exists (select 1 from operator_session n where n.operator_id = operator_session.operator_id and n.created_at > operator_session.created_at)`],
  ];
  const deleted: Record<string, number> = {};
  const cleared: Record<string, number> = {};
  const batched = <T>(fn: (k: TypedDb) => Promise<T>) =>
    db.asSystem(async (tx) => {
      const k = typed(tx);
      await allowLongRunning(k, LONG_RUNNING.retention);
      return fn(k);
    });
  for (const [table, where] of rules) {
    const result = await batched((k) => {
      const batch = k.selectFrom(table).select(sql`ctid`.as('ctid')).where(where).limit(limit);
      return k.deleteFrom(table).where(sql<SqlBool>`ctid = any(array(${batch}))`).executeTakeFirstOrThrow();
    });
    deleted[table] = (deleted[table] ?? 0) + Number(result.numDeletedRows);
  }
  const securityDays = days(policy.securityEventDays, d.securityEventDays);
  deleted.platform_audit = await batched(async (k) =>
    Number((await sql<{ n: number }>`select app_purge_security_events(${securityDays}, ${limit}) as n`.execute(k)).rows[0]?.n ?? 0),
  );

  // An ended session is never opened again, so the provider tokens it holds have no further use.
  const tokens = await batched((k) => {
    const batch = k
      .selectFrom('operator_session')
      .select(sql`ctid`.as('ctid'))
      .where('provider_tokens_ciphertext', 'is not', null)
      .where((eb) => eb.or([eb('expires_at', '<', sql<Date>`now()`), eb('revoked_at', 'is not', null)]))
      .limit(limit);
    return k.updateTable('operator_session').set({ provider_tokens_ciphertext: null }).where(sql<SqlBool>`ctid = any(array(${batch}))`).executeTakeFirstOrThrow();
  });
  cleared.operator_session = Number(tokens.numUpdatedRows);

  // A request that waited past its time is ended even before anyone records it as expired.
  const inputDays = days(policy.onboardingInputDays, d.onboardingInputDays);
  const inputs = await batched((k) => {
    const batch = k
      .selectFrom('organisation_onboarding')
      .select(sql`ctid`.as('ctid'))
      .where('input', 'is not', null)
      .where(sql<SqlBool>`(state in ('active', 'rejected', 'cancelled', 'expired')
          and coalesce(completed_at, decided_at, updated_at) < now() - make_interval(days => ${inputDays}))
        or (state = 'awaiting_approval' and ${age('approval_expires_at', inputDays)})`)
      .limit(limit);
    return k.updateTable('organisation_onboarding').set({ input: null }).where(sql<SqlBool>`ctid = any(array(${batch}))`).executeTakeFirstOrThrow();
  });
  cleared.organisation_onboarding = Number(inputs.numUpdatedRows);
  return { deleted, cleared };
}
