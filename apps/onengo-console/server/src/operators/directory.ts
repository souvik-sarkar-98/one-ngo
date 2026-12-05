import { forbidden, notFound, validationFailed } from '@onengo/kernel/errors';
import type { Database } from '@onengo/platform/operator';
import {
  CONSOLE_ACTIONS, SECURITY_EVENT_PREFIX,
  type OperatorAccountContract, type OperatorActionContract, type OperatorActivityContract, type OperatorActivityEntryContract,
  type OperatorAttentionItem, type OperatorDetailContract, type OperatorHistoryEntry, type OperatorHomeContract,
  type OperatorListContract, type OperatorOnboardingListContract, type OperatorOnboardingSummary,
  type OperatorOrganisationListContract, type OperatorOrganisationSummary, type OperatorSessionSummary,
} from '@onengo/platform/contracts';
import type { SqlExecutor } from '@onengo/kernel/db';

export interface OperatorActor {
  operatorId: string;
  display: string;
  issuer: string;
  subject: string;
  sessionId: string;
  authTime: string;
  amr: string[];
  acr?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** A change the signed-in operator must not make to their own account. `undefined` means the change may proceed. */
export function refusedOwnChange(actorId: string, targetId: string, kind: 'disable' | 'relink' | 'grants', actions: readonly string[] = []): string | undefined {
  if (actorId !== targetId) return undefined;
  if (kind === 'disable') return 'Disabling your own account is refused.';
  if (kind === 'relink') return 'Changing your own login is refused.';
  if (!actions.includes('operators')) return 'Removing your own Manage operators action is refused.';
  return undefined;
}

/** The team always keeps this many active holders of Manage operators, so one lost account cannot lock everyone out. */
export const MINIMUM_ADMINISTRATORS = 2;

/**
 * A change that would leave too few active operators able to manage operators. `remaining` is the number of
 * active holders after the change. `undefined` means the change may proceed.
 */
export function refusedLastAdministrator(remaining: number): string | undefined {
  if (remaining >= MINIMUM_ADMINISTRATORS) return undefined;
  return `At least ${MINIMUM_ADMINISTRATORS} active operators must be able to manage operators. Make someone else an administrator first.`;
}

/** Console action groups on the Onboarding requests tab: the stored states they stand for. */
/** The filter names on the requests list, and the stored states each one covers. */
const ONBOARDING_STATES: Record<string, string[]> = {
  awaiting_approval: ['awaiting_approval'],
  in_progress: ['provisioning'],
  failed: ['provisioning_failed'],
  completed: ['active'],
  ended: ['rejected', 'cancelled', 'expired'],
};
/** A request that waited past its time reads as expired, even before anything has written that down. */
const EFFECTIVE_ONBOARDING_STATE = `(case when state = 'awaiting_approval' and approval_expires_at <= now() then 'expired' else state end)`;

/** Days a suspension may last before Home asks someone to look at it, and days before an unused temporary login is flagged. */
const LONG_SUSPENSION_DAYS = 30;
const UNUSED_TEMPORARY_DAYS = 7;
const SECURITY_WINDOW_DAYS = 7;

export const text = (value: unknown, label: string, max: number): string => {
  const clean = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  if (!clean) throw forbidden(`A ${label} is required.`);
  if (clean.length > max) throw validationFailed(`A ${label} is at most ${max} characters.`);
  return clean;
};

function subjectOf(value: unknown): string {
  const clean = typeof value === 'string' ? value.trim() : '';
  if (!clean) throw forbidden('A subject ID is required.');
  if (clean.length > 200) throw validationFailed('A subject ID is at most 200 characters.');
  return clean;
}

export function operatorActions(value: unknown): OperatorActionContract[] {
  if (!Array.isArray(value)) throw forbidden('The actions are required.');
  const seen = new Set<string>();
  for (const action of value) {
    if (typeof action !== 'string' || !(CONSOLE_ACTIONS as readonly string[]).includes(action)) throw validationFailed('An operator action is not recognised.');
    seen.add(action);
  }
  return [...seen] as OperatorActionContract[];
}

export const operatorId = (value: string): string => {
  const id = value.trim().toLowerCase();
  if (!UUID.test(id)) throw validationFailed('The operator id is not a UUID.');
  return id;
};

export const like = (value: string | undefined): string | null => {
  const clean = value?.trim();
  if (!clean) return null;
  if (clean.length > 200) throw validationFailed('The search is at most 200 characters.');
  return `%${clean.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
};

const moment = (value: string | undefined, label: string): string | null => {
  if (!value?.trim()) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw validationFailed(`The ${label} date is not a calendar date.`);
  return parsed.toISOString();
};

export const iso = (value: Date | string | null): string | null => (value ? new Date(value).toISOString() : null);

const identitiesOf = (value: unknown): OperatorAccountContract['identities'] => {
  const parsed = typeof value === 'string' ? JSON.parse(value) as unknown : value;
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((row) => {
    if (!row || typeof row !== 'object') return [];
    const issuer = (row as { issuer?: unknown }).issuer;
    const subject = (row as { subject?: unknown }).subject;
    return typeof issuer === 'string' && typeof subject === 'string' ? [{ issuer, subject }] : [];
  });
};

export const duplicate = (error: unknown): boolean => {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    if ('code' in current && (current as { code?: string }).code === '23505') return true;
    current = 'cause' in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
};

interface ActivityQuery {
  q?: string;
  action?: string;
  /** An organisation code. */
  organisation?: string;
  /** An operator account id. */
  operator?: string;
  from?: string;
  to?: string;
  limit: number;
  offset?: number;
  /** `security` lists refused sign-ins; the default lists what operators did. */
  kind?: 'operator' | 'security';
}

const CSV_LIMIT = 5000;

const ACTIVITY_FROM = `from platform_audit p
         left join tenant t on t.id = p.tenant_id
         left join organisation_onboarding o on o.request_id = p.request_id`;
/** $1 action, $2 search, $3 from, $4 to, $5 organisation code, $6 operator id, $7 security entries only, $8 their prefix. */
const ACTIVITY_WHERE = `where ($1::text is null or p.action = $1 or p.permission = $1)
          and ($2::text is null or p.operator ilike $2 escape '\\' or p.action ilike $2 escape '\\'
               or coalesce(p.display_snapshot, '') ilike $2 escape '\\' or coalesce(t.key, o.organisation_code, '') ilike $2 escape '\\')
          and ($3::timestamptz is null or p.at >= $3)
          and ($4::timestamptz is null or p.at < $4)
          and ($5::text is null or t.key = $5 or o.organisation_code = $5)
          and ($6::uuid is null or p.operator_account_id = $6)
          and ($7::boolean = starts_with(p.action, $8::text))`;

interface ActivityFilter { params: unknown[] }

/** Checks the filters once and returns the values for ACTIVITY_WHERE. */
function activityFilter(query: ActivityQuery): ActivityFilter {
  const action = query.action?.trim() || null;
  if (action && action.length > 120) throw validationFailed('The action filter is at most 120 characters.');
  const organisation = query.organisation?.trim().toLowerCase() || null;
  if (organisation && organisation.length > 100) throw validationFailed('The organisation filter is at most 100 characters.');
  const operator = query.operator?.trim() ? operatorId(query.operator) : null;
  return {
    params: [action, like(query.q), moment(query.from, 'from'), moment(query.to, 'to'), organisation, operator, query.kind === 'security', SECURITY_EVENT_PREFIX],
  };
}

function activityPage(limit: number, offset: number | undefined): { limit: number; offset: number } {
  const skip = offset ?? 0;
  if (!Number.isInteger(skip) || skip < 0) throw validationFailed('The offset is not a whole number.');
  return { limit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, CSV_LIMIT) : 50, offset: skip };
}

/** The operator columns every list and detail read selects, so the two cannot drift apart. */
const ACCOUNT_COLUMNS = `a.id, a.display_name, a.status, a.created_at, a.disabled_at, a.disabled_reason, a.temporary, a.first_signed_in_at,
              (select max(s.created_at) from operator_session s where s.operator_id = a.id) as last_sign_in_at,
              (select c.display_name from operator_account c where c.id = a.created_by) as created_by_name,
              coalesce(json_agg(distinct jsonb_build_object('issuer', i.issuer, 'subject', i.subject))
                filter (where i.operator_id is not null), '[]') as identities,
              coalesce(array_agg(distinct g.action) filter (where g.action is not null), '{}') as actions`;

interface AccountRow {
  id: string; display_name: string; status: 'active' | 'disabled'; created_at: Date; disabled_at: Date | null;
  disabled_reason: string | null; temporary: boolean; first_signed_in_at: Date | null; last_sign_in_at: Date | null;
  created_by_name: string | null; identities: unknown; actions: string[] | null;
}

const ORGANISATION_STATUSES = ['provisioning', 'active', 'provisioning_failed', 'suspended', 'closed'] as const;

export class OperatorDirectory {
  constructor(private readonly db: Database) {}
  private tx<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> { return this.db.asSystem(fn); }

  async listOrganisations(query: { q?: string; status?: string; tag?: string; limit?: unknown; offset?: unknown }): Promise<OperatorOrganisationListContract> {
    const status = query.status?.trim() || null;
    if (status && !(ORGANISATION_STATUSES as readonly string[]).includes(status)) throw validationFailed('The status filter is not recognised.');
    const tag = query.tag?.trim().toLowerCase() || null;
    if (tag && tag.length > 30) throw validationFailed('The tag filter is at most 30 characters.');
    const page = pageOf(query, 50, 200);
    const filter = `where ($1::text is null or t.key ilike $1 escape '\\' or t.name ilike $1 escape '\\' or t.legal_name ilike $1 escape '\\')
          and ($2::text is null or t.status = $2)
          and ($3::text is null or exists (select 1 from organisation_tag g where g.tenant_id = t.id and g.tag = $3))`;
    const params = [like(query.q), status, tag];
    return this.tx(async (tx) => {
      const rows = await tx.query<{
        key: string; name: string; legal_name: string | null; status: string; region: string | null; created_at: Date; tags: string[] | null;
      }>(
        `select t.key, t.name, t.legal_name, t.status, t.region, t.created_at,
                (select array_agg(g.tag order by g.tag) from organisation_tag g where g.tenant_id = t.id) as tags
           from tenant t ${filter}
          order by lower(t.name), t.key
          limit $4 offset $5`,
        [...params, page.limit, page.offset],
      );
      const total = Number((await tx.query<{ n: number }>(`select count(*)::int as n from tenant t ${filter}`, params))[0]?.n ?? 0);
      const counted = await tx.query<{ status: string; n: number }>('select status, count(*)::int as n from tenant group by status');
      const by = (name: string): number => Number(counted.find((row) => row.status === name)?.n ?? 0);
      const all = counted.reduce((sum, row) => sum + Number(row.n), 0);
      const organisations: OperatorOrganisationSummary[] = rows.map((row) => ({
        code: row.key, displayName: row.name, legalName: row.legal_name, status: row.status, region: row.region, createdAt: iso(row.created_at)!, tags: row.tags ?? [],
      }));
      return {
        organisations, total, ...page,
        counts: { all, active: by('active'), suspended: by('suspended'), closed: by('closed'), other: all - by('active') - by('suspended') - by('closed') },
      };
    });
  }

  async list(query: { q?: string; status?: string; limit?: unknown; offset?: unknown }): Promise<OperatorListContract> {
    const status = query.status?.trim() || null;
    if (status && status !== 'active' && status !== 'disabled') throw validationFailed('The status filter is not recognised.');
    const page = pageOf(query, 50, 200);
    const search = like(query.q);
    return this.tx(async (tx) => {
      const rows = await tx.query<AccountRow>(
        `select ${ACCOUNT_COLUMNS}
           from operator_account a
           left join operator_identity i on i.operator_id = a.id
           left join operator_grant g on g.operator_id = a.id and g.revoked_at is null
          where ($1::text is null or a.status = $1)
            and ($2::text is null or a.display_name ilike $2 escape '\\' or exists (
                  select 1 from operator_identity x where x.operator_id = a.id and x.subject ilike $2 escape '\\'))
          group by a.id
          order by a.display_name, a.id
          limit $3 offset $4`,
        [status, search, page.limit, page.offset],
      );
      const total = Number((await tx.query<{ n: number }>(
        `select count(*)::int as n from operator_account a
          where ($1::text is null or a.status = $1)
            and ($2::text is null or a.display_name ilike $2 escape '\\' or exists (
                  select 1 from operator_identity x where x.operator_id = a.id and x.subject ilike $2 escape '\\'))`,
        [status, search],
      ))[0]?.n ?? 0);
      const counted = await tx.query<{ status: string; n: number }>('select status, count(*)::int as n from operator_account group by status');
      const by = (name: string): number => Number(counted.find((row) => row.status === name)?.n ?? 0);
      return {
        operators: rows.map((row) => this.account(row)), total, ...page,
        counts: { active: by('active'), disabled: by('disabled') },
        coverage: { operators: await this.activeHolders(tx, 'operators'), close: await this.activeHolders(tx, 'close') },
      };
    });
  }

  /** The number of active operators who hold the Close action, which decides whether a close needs a second person. */
  closeHolders(): Promise<number> {
    return this.tx((tx) => this.activeHolders(tx, 'close'));
  }
  async get(id: string): Promise<OperatorDetailContract> {
    const target = operatorId(id);
    return this.tx(async (tx) => ({
      ...(await this.load(tx, target)),
      sessions: await this.sessions(tx, target),
      history: await this.history(tx, target),
    }));
  }

  /** How many active operators currently hold `action`. */
  private async activeHolders(tx: SqlExecutor, action: OperatorActionContract): Promise<number> {
    const rows = await tx.query<{ n: number }>(
      `select count(distinct a.id)::int as n
         from operator_account a join operator_grant g on g.operator_id = a.id and g.revoked_at is null
        where a.status = 'active' and g.action = $1`,
      [action],
    );
    return Number(rows[0]?.n ?? 0);
  }

  /** Refuses a change that would take Manage operators from one of the last holders. */
  private async keepAdministrators(tx: SqlExecutor, target: string): Promise<void> {
    const holds = await tx.query<{ n: number }>(
      `select count(*)::int as n
         from operator_account a join operator_grant g on g.operator_id = a.id and g.revoked_at is null
        where a.id = $1 and a.status = 'active' and g.action = 'operators'`,
      [target],
    );
    if (!Number(holds[0]?.n ?? 0)) return;
    const refused = refusedLastAdministrator((await this.activeHolders(tx, 'operators')) - 1);
    if (refused) throw validationFailed(refused);
  }

  private async sessions(tx: SqlExecutor, id: string): Promise<OperatorSessionSummary[]> {
    const rows = await tx.query<{ id: string; created_at: Date; expires_at: Date; issuer: string }>(
      `select id, created_at, expires_at, issuer from operator_session
        where operator_id = $1 and revoked_at is null and expires_at > now()
        order by created_at desc limit 20`,
      [id],
    );
    return rows.map((row) => ({ id: row.id, startedAt: iso(row.created_at)!, expiresAt: iso(row.expires_at)!, issuer: row.issuer }));
  }

  /** Changes made to this account, newest first, read from the audit rows the changes already write. */
  private async history(tx: SqlExecutor, id: string): Promise<OperatorHistoryEntry[]> {
    const rows = await tx.query<{ at: Date; operator: string; action: string; detail: unknown }>(
      `select at, operator, action, detail from platform_audit
        where action like 'operator.%' and detail->>'operatorId' = $1
        order by at desc, id desc limit 25`,
      [id],
    );
    return rows.map((row) => ({ at: iso(row.at)!, operator: row.operator, action: row.action, detail: row.detail }));
  }

  async create(actor: OperatorActor, input: { displayName: unknown; subject: unknown; actions: unknown }, issuer: string, stepUpId?: string): Promise<OperatorAccountContract> {
    const displayName = text(input.displayName, 'display name', 200);
    const subject = subjectOf(input.subject);
    const actions = operatorActions(input.actions);
    try {
      return await this.tx(async (tx) => {
        const created = (await tx.query<{ id: string }>(
          'insert into operator_account(display_name, created_by) values($1,$2) returning id',
          [displayName, actor.operatorId],
        ))[0];
        if (!created) throw new Error('The operator account was not stored.');
        await tx.query(
          'insert into operator_identity(operator_id, issuer, subject, linked_by) values($1,$2,$3,$4)',
          [created.id, issuer, subject, actor.operatorId],
        );
        await this.replaceGrants(tx, created.id, actions, actor.operatorId);
        await this.audit(tx, actor, 'operator.created', stepUpId, { operatorId: created.id, displayName, issuer, subject, actions });
        return this.load(tx, created.id);
      });
    } catch (error) {
      if (duplicate(error)) throw validationFailed('That login is already linked to an operator.');
      throw error;
    }
  }

  async saveGrants(actor: OperatorActor, id: string, actions: unknown, stepUpId?: string): Promise<OperatorAccountContract> {
    const target = operatorId(id);
    const next = operatorActions(actions);
    const refused = refusedOwnChange(actor.operatorId, target, 'grants', next);
    if (refused) throw forbidden(refused);
    return this.tx(async (tx) => {
      await this.load(tx, target);
      if (!next.includes('operators')) await this.keepAdministrators(tx, target);
      await this.replaceGrants(tx, target, next, actor.operatorId);
      await this.audit(tx, actor, 'operator.grants', stepUpId, { operatorId: target, actions: next });
      return this.load(tx, target);
    });
  }

  async relink(actor: OperatorActor, id: string, subject: unknown, issuer: string, stepUpId?: string): Promise<OperatorAccountContract> {
    const target = operatorId(id);
    const next = subjectOf(subject);
    const refused = refusedOwnChange(actor.operatorId, target, 'relink');
    if (refused) throw forbidden(refused);
    try {
      return await this.tx(async (tx) => {
        await this.load(tx, target);
        await tx.query('delete from operator_identity where operator_id=$1 and issuer=$2', [target, issuer]);
        await tx.query(
          'insert into operator_identity(operator_id, issuer, subject, linked_by) values($1,$2,$3,$4)',
          [target, issuer, next, actor.operatorId],
        );
        await tx.query('update operator_session set revoked_at=coalesce(revoked_at,now()) where operator_id=$1 and issuer=$2', [target, issuer]);
        await this.audit(tx, actor, 'operator.relink', stepUpId, { operatorId: target, issuer, subject: next });
        return this.load(tx, target);
      });
    } catch (error) {
      if (duplicate(error)) throw validationFailed('That login is already linked to an operator.');
      throw error;
    }
  }

  async disable(actor: OperatorActor, id: string, reason: unknown, stepUpId?: string): Promise<OperatorAccountContract> {
    const target = operatorId(id);
    const why = text(reason, 'reason', 500);
    const refused = refusedOwnChange(actor.operatorId, target, 'disable');
    if (refused) throw forbidden(refused);
    return this.tx(async (tx) => {
      const current = await this.load(tx, target);
      if (current.status === 'disabled') throw validationFailed('This operator is already disabled.');
      await this.keepAdministrators(tx, target);
      await tx.query(
        `update operator_account set status='disabled', disabled_at=now(), disabled_by=$2, disabled_reason=$3 where id=$1 and status='active'`,
        [target, actor.operatorId, why],
      );
      await tx.query('update operator_session set revoked_at=coalesce(revoked_at,now()) where operator_id=$1', [target]);
      await this.audit(tx, actor, 'operator.disabled', stepUpId, { operatorId: target, reason: why });
      return this.load(tx, target);
    });
  }

  /** Brings a disabled operator back with the actions they had. Their old sessions stay ended. */
  async enable(actor: OperatorActor, id: string, reason: unknown, stepUpId?: string): Promise<OperatorAccountContract> {
    const target = operatorId(id);
    const why = text(reason, 'reason', 500);
    return this.tx(async (tx) => {
      const current = await this.load(tx, target);
      if (current.status !== 'disabled') throw validationFailed('This operator is not disabled.');
      await tx.query(
        `update operator_account set status='active', disabled_at=null, disabled_by=null, disabled_reason=null where id=$1 and status='disabled'`,
        [target],
      );
      await this.audit(tx, actor, 'operator.enabled', stepUpId, { operatorId: target, reason: why, actions: current.actions });
      return this.load(tx, target);
    });
  }

  /** Ends one open session, or every open session when `sessionId` is omitted. Your own sessions end through Sign out. */
  async endSessions(actor: OperatorActor, id: string, sessionId: string | undefined, stepUpId?: string): Promise<OperatorDetailContract> {
    const target = operatorId(id);
    if (target === actor.operatorId) throw forbidden('Use Sign out to end your own session.');
    const session = sessionId === undefined ? undefined : operatorId(sessionId);
    return this.tx(async (tx) => {
      await this.load(tx, target);
      await tx.query(
        `update operator_session set revoked_at=coalesce(revoked_at,now())
          where operator_id=$1 and revoked_at is null and ($2::uuid is null or id=$2)`,
        [target, session ?? null],
      );
      await this.audit(tx, actor, 'operator.sessions_ended', stepUpId, { operatorId: target, sessionId: session ?? 'all' });
      return { ...(await this.load(tx, target)), sessions: await this.sessions(tx, target), history: await this.history(tx, target) };
    });
  }

  async activity(query: ActivityQuery): Promise<OperatorActivityContract> {
    return this.tx(async (tx) => {
      const filter = activityFilter(query);
      return { entries: await this.activityRows(tx, filter, activityPage(query.limit, query.offset)), total: await this.activityTotal(tx, filter) };
    });
  }

  /**
   * The matching entries as CSV, newest first, at most 5,000. When more match, the last line says the file is
   * cut short and by how much, so a reader never mistakes it for the whole record.
   */
  async activityCsv(query: ActivityQuery): Promise<string> {
    return this.tx(async (tx) => {
      const filter = activityFilter(query);
      const rows = await this.activityRows(tx, filter, { limit: CSV_LIMIT, offset: 0 });
      const total = await this.activityTotal(tx, filter);
      const header = ['at', 'operator', 'action', 'permission', 'organisation', 'requestId', 'issuer', 'subject', 'detail'];
      const lines = rows.map((row) => [
        row.at, row.operator, row.action, row.permission ?? '', row.organisation ?? '', row.requestId ?? '', row.issuer ?? '', row.subject ?? '',
        JSON.stringify(row.detail ?? null),
      ].map(csvCell).join(','));
      const note = total > rows.length ? [`# Truncated: the newest ${rows.length} of ${total} matching entries. Times are UTC.`] : ['# Times are UTC.'];
      return [header.join(','), ...lines, ...note].join('\n');
    });
  }

  private async activityTotal(tx: SqlExecutor, filter: ActivityFilter): Promise<number> {
    const rows = await tx.query<{ n: number }>(`select count(*)::int as n ${ACTIVITY_FROM} ${ACTIVITY_WHERE}`, filter.params);
    return Number(rows[0]?.n ?? 0);
  }

  private async activityRows(tx: SqlExecutor, filter: ActivityFilter, page: { limit: number; offset: number }): Promise<OperatorActivityEntryContract[]> {
    const rows = await tx.query<{
      id: string; at: Date; operator: string; action: string; permission: string | null; request_id: string | null;
      organisation: string | null; issuer: string | null; subject: string | null; detail: unknown;
    }>(
      `select p.id::text, p.at, p.operator, p.action, p.permission, p.request_id,
              coalesce(t.key, o.organisation_code) as organisation, p.issuer, p.subject, p.detail
         ${ACTIVITY_FROM} ${ACTIVITY_WHERE}
        order by p.at desc, p.id desc
        limit $9 offset $10`,
      [...filter.params, page.limit, page.offset],
    );
    return rows.map((row) => ({
      id: row.id, at: iso(row.at)!, operator: row.operator, action: row.action, permission: row.permission,
      requestId: row.request_id, organisation: row.organisation, issuer: row.issuer, subject: row.subject, detail: row.detail,
    }));
  }

  /** Records a refused console sign-in as a security entry. Only a hash of the subject is kept, never the subject. */
  async recordSecurityEvent(event: { action: string; issuer?: string; detail: Record<string, unknown> }): Promise<void> {
    await this.tx((tx) => tx.query(
      `insert into platform_audit(operator, action, detail, issuer) values($1,$2,$3::jsonb,$4)`,
      ['Console sign-in', `${SECURITY_EVENT_PREFIX}${event.action}`, JSON.stringify(event.detail), event.issuer ?? null],
    ).then(() => undefined));
  }

  /** The Home page: counts and the things that need an operator, limited to what the operator's actions allow. */
  async home(actions: readonly OperatorActionContract[], viewer = ''): Promise<OperatorHomeContract> {
    const can = (action: OperatorActionContract): boolean => actions.includes(action);
    return this.tx(async (tx) => {
      const attention: OperatorAttentionItem[] = [];
      let organisations: OperatorHomeContract['organisations'] = null;
      if (can('status')) {
        const counts = await tx.query<{ status: string; n: number }>('select status, count(*)::int as n from tenant group by status');
        const by = (status: string): number => Number(counts.find((row) => row.status === status)?.n ?? 0);
        const failed = await tx.query<{ request_id: string; organisation_code: string; step: string; failure_message: string | null; updated_at: Date }>(
          `select request_id, organisation_code, step, failure_message, updated_at
             from organisation_onboarding where state = 'provisioning_failed' order by updated_at desc limit 20`,
        );
        organisations = { active: by('active'), suspended: by('suspended'), closed: by('closed'), failed: failed.length };
        for (const row of failed) {
          attention.push({
            kind: 'onboarding_failed', title: `${row.organisation_code}: onboarding failed at "${row.step}"`,
            detail: row.failure_message ?? 'No reason was recorded.', at: iso(row.updated_at)!, code: row.organisation_code, requestId: row.request_id,
          });
        }
        const suspended = await tx.query<{ key: string; status_changed_at: Date; reason: string | null }>(
          `select t.key, t.status_changed_at,
                  (select p.detail->>'reason' from platform_audit p
                    where p.tenant_id = t.id and p.action = 'organisation.suspended' order by p.at desc, p.id desc limit 1) as reason
             from tenant t
            where t.status = 'suspended' and t.status_changed_at < now() - ($1 || ' days')::interval
            order by t.status_changed_at limit 20`,
          [String(LONG_SUSPENSION_DAYS)],
        );
        for (const row of suspended) {
          attention.push({
            kind: 'suspended_long', title: `${row.key} has been suspended for over ${LONG_SUSPENSION_DAYS} days`,
            detail: row.reason ? `Reason: ${row.reason}` : 'No reason was recorded.', at: iso(row.status_changed_at)!, code: row.key,
          });
        }
      }
      if (can('operators')) {
        const unused = await tx.query<{ id: string; display_name: string; created_at: Date }>(
          `select id, display_name, created_at from operator_account
            where temporary and status = 'active' and first_signed_in_at is null and created_at < now() - ($1 || ' days')::interval
            order by created_at limit 20`,
          [String(UNUSED_TEMPORARY_DAYS)],
        );
        for (const row of unused) {
          attention.push({
            kind: 'temporary_unused', title: `Temporary operator "${row.display_name}" has not signed in`,
            detail: `Created over ${UNUSED_TEMPORARY_DAYS} days ago and still unused.`, at: iso(row.created_at)!, operatorId: row.id,
          });
        }
      }
      if (can('status')) {
        const unusable = await tx.query<{ key: string; label: string; secret_set: boolean; domain_count: number; changed: Date }>(
          `select t.key, h.label, h.secret_set, h.domain_count, t.status_changed_at as changed
             from operator_oidc_health h join tenant t on t.id = h.tenant_id
            where t.status = 'active' and (not h.secret_set or h.domain_count = 0)
            order by t.key limit 20`,
        );
        for (const row of unusable) {
          const why = !row.secret_set && !row.domain_count ? 'has no client secret and no allowed email domain' : !row.secret_set ? 'has no client secret stored' : 'has no allowed email domain';
          attention.push({
            kind: 'provider_secret_missing', title: `${row.key}: sign-in provider "${row.label}" cannot be used`,
            detail: `It is switched on but ${why}, so sign-in skips it without a word.`, at: iso(row.changed) ?? new Date().toISOString(), code: row.key,
          });
        }
        const failedRuns = await tx.query<{ key: string; action: string; failure: string | null; ran_at: Date }>(
          `select t.key, s.action, s.failure, s.ran_at
             from organisation_schedule s join tenant t on t.id = s.tenant_id
            where s.status = 'failed' and s.ran_at > now() - interval '14 days' order by s.ran_at desc limit 20`,
        );
        for (const row of failedRuns) {
          attention.push({
            kind: 'schedule_failed', title: `${row.key}: the scheduled ${row.action} did not run`,
            detail: row.failure ?? 'No reason was recorded.', at: iso(row.ran_at)!, code: row.key,
          });
        }
      }
      if (can('onboard')) {
        const waitingNew = await tx.query<{ request_id: string; organisation_code: string; requested_by: string; requested_by_operator_id: string | null; created_at: Date }>(
          `select request_id, organisation_code, requested_by, requested_by_operator_id, created_at
             from organisation_onboarding
            where state = 'awaiting_approval' and approval_expires_at > now() order by created_at limit 20`,
        );
        for (const row of waitingNew) {
          const mine = viewer !== '' && row.requested_by_operator_id === viewer;
          attention.push({
            kind: 'onboarding_pending', title: `${row.organisation_code}: a new organisation is waiting for approval`,
            detail: mine ? 'You asked for it. A different operator has to approve it.' : `Requested by ${row.requested_by}. You can approve or reject it.`,
            at: iso(row.created_at)!, code: row.organisation_code, requestId: row.request_id,
          });
        }
      }
      let approvals: OperatorHomeContract['approvals'] = null;
      if (can('close')) {
        const waiting = await tx.query<{ key: string; requested_by_name: string; requested_at: Date; requested_by: string }>(
          `select t.key, r.requested_by_name, r.requested_at, r.requested_by
             from organisation_close_request r join tenant t on t.id = r.tenant_id
            where r.status = 'pending' and r.expires_at > now() order by r.requested_at`,
        );
        approvals = { pending: waiting.length, mine: waiting.filter((row) => row.requested_by === viewer).length };
        for (const row of waiting.slice(0, 20)) {
          attention.push({
            kind: 'close_pending', title: `${row.key}: a close is waiting for a second operator`,
            detail: `Requested by ${row.requested_by_name}.`, at: iso(row.requested_at)!, code: row.key,
          });
        }
      }
      if (can('operators')) {
        const stale = await tx.query<{ email: string; created_at: Date }>(
          `select email, created_at from operator_invitation
            where accepted_at is null and revoked_at is null
              and (expires_at < now() or created_at < now() - ($1 || ' days')::interval)
            order by created_at limit 20`,
          [String(UNUSED_TEMPORARY_DAYS)],
        );
        for (const row of stale) {
          attention.push({
            kind: 'invitation_unused', title: `The operator invitation for ${row.email} has not been used`,
            detail: `Sent over ${UNUSED_TEMPORARY_DAYS} days ago or expired. Revoke it or invite again.`, at: iso(row.created_at)!,
          });
        }
      }
      let security: OperatorHomeContract['security'] = null;
      if (can('audit')) {
        const refused = await tx.query<{ n: number }>(
          `select count(*)::int as n from platform_audit where action = $1 and at > now() - ($2 || ' days')::interval`,
          [`${SECURITY_EVENT_PREFIX}sign_in_refused`, String(SECURITY_WINDOW_DAYS)],
        );
        security = { refusedSignIns: Number(refused[0]?.n ?? 0), days: SECURITY_WINDOW_DAYS };
      }
      return { organisations, attention, security, approvals };
    });
  }

  /** Every onboarding request, newest first, so a failed one can be found without knowing its request ID. */
  async onboardingRequests(query: { q?: string; state?: string; limit?: unknown; offset?: unknown }): Promise<OperatorOnboardingListContract> {
    const group = query.state?.trim() || '';
    if (group && !(group in ONBOARDING_STATES)) throw validationFailed('The state filter is not recognised.');
    const page = pageOf(query, 50, 200);
    const filter = `where ($1::text[] is null or ${EFFECTIVE_ONBOARDING_STATE} = any($1::text[]))
            and ($2::text is null or request_id ilike $2 escape '\\' or organisation_code ilike $2 escape '\\' or requested_by ilike $2 escape '\\')`;
    const params = [group ? ONBOARDING_STATES[group]! : null, like(query.q)];
    return this.tx(async (tx) => {
      const rows = await tx.query<{
        request_id: string; organisation_code: string; display_name: string | null; state: string; step: string; invitation: string;
        failure_message: string | null; requested_by: string; requested_by_operator_id: string | null; approval_expires_at: Date | null; created_at: Date;
      }>(
        `select request_id, organisation_code, input->'organisation'->>'displayName' as display_name, ${EFFECTIVE_ONBOARDING_STATE} as state, step, invitation,
                failure_message, requested_by, requested_by_operator_id, approval_expires_at, created_at
           from organisation_onboarding ${filter}
          order by created_at desc, request_id
          limit $3 offset $4`,
        [...params, page.limit, page.offset],
      );
      const total = Number((await tx.query<{ n: number }>(`select count(*)::int as n from organisation_onboarding ${filter}`, params))[0]?.n ?? 0);
      const counts = await tx.query<{ state: string; n: number }>(
        `select ${EFFECTIVE_ONBOARDING_STATE} as state, count(*)::int as n from organisation_onboarding group by 1`,
      );
      const n = (...states: string[]): number => counts.filter((row) => states.includes(row.state)).reduce((sum, row) => sum + Number(row.n), 0);
      const requests: OperatorOnboardingSummary[] = rows.map((row) => ({
        requestId: row.request_id, code: row.organisation_code, displayName: row.display_name, state: row.state, step: row.step,
        invitation: row.invitation, failureMessage: row.failure_message, requestedBy: row.requested_by,
        requestedById: row.requested_by_operator_id,
        approvalExpiresAt: row.state === 'awaiting_approval' ? iso(row.approval_expires_at) : null,
        createdAt: iso(row.created_at)!,
      }));
      return {
        requests, total, ...page,
        counts: {
          all: counts.reduce((sum, row) => sum + Number(row.n), 0),
          awaitingApproval: n('awaiting_approval'), inProgress: n('provisioning'), failed: n('provisioning_failed'), completed: n('active'),
          ended: n('rejected', 'cancelled', 'expired'),
        },
      };
    });
  }

  /** The organisation code a request is for, so an approval's step-up can be tied to that code. */
  async onboardingCode(requestId: string): Promise<string> {
    return this.tx(async (tx) => {
      const rows = await tx.query<{ organisation_code: string }>('select organisation_code from organisation_onboarding where request_id = $1', [requestId]);
      const code = rows[0]?.organisation_code;
      if (!code) throw notFound('There is no such onboarding request.');
      return code;
    });
  }
  private async replaceGrants(tx: SqlExecutor, id: string, actions: readonly OperatorActionContract[], actorId: string): Promise<void> {
    await tx.query(
      `update operator_grant set revoked_at=now(), revoked_by=$3
        where operator_id=$1 and revoked_at is null and not (action = any($2::text[]))`,
      [id, actions, actorId],
    );
    for (const action of actions) {
      await tx.query(
        `insert into operator_grant(operator_id, action, granted_by) values($1,$2,$3)
         on conflict(operator_id, action) do update set granted_at=now(), granted_by=$3, revoked_at=null, revoked_by=null`,
        [id, action, actorId],
      );
    }
  }

  private async load(tx: SqlExecutor, id: string): Promise<OperatorAccountContract> {
    const row = (await tx.query<AccountRow>(
      `select ${ACCOUNT_COLUMNS}
         from operator_account a
         left join operator_identity i on i.operator_id = a.id
         left join operator_grant g on g.operator_id = a.id and g.revoked_at is null
        where a.id=$1
        group by a.id`,
      [id],
    ))[0];
    if (!row) throw notFound('There is no such operator.');
    return this.account(row);
  }

  private account(row: AccountRow): OperatorAccountContract {
    const actions = (row.actions ?? []).filter((action): action is OperatorActionContract => (CONSOLE_ACTIONS as readonly string[]).includes(action));
    return {
      id: row.id, displayName: row.display_name, status: row.status, createdAt: iso(row.created_at)!,
      disabledAt: iso(row.disabled_at), disabledReason: row.disabled_reason, temporary: row.temporary,
      firstSignedInAt: iso(row.first_signed_in_at), lastSignInAt: iso(row.last_sign_in_at), createdByName: row.created_by_name,
      identities: identitiesOf(row.identities), actions,
    };
  }

  private audit(tx: SqlExecutor, actor: OperatorActor, action: string, stepUpId: string | undefined, detail: unknown): Promise<void> {
    return writeAudit(tx, actor, { action, permission: 'operators', stepUpId: stepUpId ?? null, detail });
  }
}

/** What one platform audit row says about the operator's action. */
export interface AuditInput {
  action: string;
  /** The console action that allowed it, kept so the Activity page can filter by it. */
  permission: string;
  detail: unknown;
  /** The organisation the entry concerns, so the organisation filter finds it. */
  tenantId?: string | null;
  stepUpId?: string | null;
}

/** Appends an entry to the platform audit under the verified operator's name. */
export async function writeAudit(tx: SqlExecutor, actor: OperatorActor, input: AuditInput): Promise<void> {
  await tx.query(
    `insert into platform_audit(operator, operator_account_id, display_snapshot, action, detail, issuer, subject, permission, auth_time, assurance, amr, acr, operator_session_id, step_up_id, tenant_id)
     values($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9::timestamptz,case when 'mfa'=any($10::text[]) then 'mfa' else 'single_factor' end,$10,$11,$12,$13,$14)`,
    [actor.display, actor.operatorId, actor.display, input.action, JSON.stringify(input.detail), actor.issuer, actor.subject, input.permission, actor.authTime, actor.amr,
      actor.acr ?? null, actor.sessionId, input.stepUpId ?? null, input.tenantId ?? null],
  );
}

/** A page of a list: the caller's offset and limit, kept inside what the server allows. */
export function pageOf(query: { limit?: unknown; offset?: unknown }, fallback = 50, max = 200): { limit: number; offset: number } {
  const whole = (value: unknown, label: string): number | undefined => {
    if (value === undefined || value === '') return undefined;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 0) throw validationFailed(`The ${label} is not a whole number.`);
    return n;
  };
  const limit = whole(query.limit, 'limit');
  return { limit: limit ? Math.min(limit, max) : fallback, offset: whole(query.offset, 'offset') ?? 0 };
}

function csvCell(value: string): string {
  const safe = /^[=+\-@]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}
