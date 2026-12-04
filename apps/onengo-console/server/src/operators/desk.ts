import { conflict, forbidden, notFound, validationFailed } from '@onengo/kernel/errors';
import type { SqlExecutor } from '@onengo/kernel/db';
import type { Logger } from '@onengo/kernel/ports';
import { verifiedOperatorPrincipal, type Database, type OperatorControlPlane } from '@onengo/platform/operator';
import type {
  OperatorInsightContract, OperatorNoteContract, OperatorScheduleAction, OperatorScheduleContract,
} from '@onengo/platform/contracts';
import { impactOf, pendingCloseRequest, APPROVAL_THRESHOLD } from './approvals.js';
import { iso, operatorId, text, writeAudit, type OperatorActor } from './directory.js';

const TAG = /^[a-z0-9][a-z0-9 _-]{0,29}$/;
const MAX_TAGS = 10;
const MAX_SCHEDULES = 5;
/** A scheduled change can be set at most this far ahead, and no sooner than a minute from now. */
const SCHEDULE_HORIZON_DAYS = 365;
const SCHEDULE_ACTIONS: readonly OperatorScheduleAction[] = ['suspend', 'reactivate'];

/** Registration types organisations commonly hold; suggestions only. */
export const REGISTRATION_TYPE_SUGGESTIONS = ['80g', '12a', 'fcra', 'pan', 'tan', 'csr-1', 'trust', 'society', 'section-8'];

interface ScheduleRow {
  id: string; key: string; action: OperatorScheduleAction; run_at: Date; reason: string; scheduled_by_name: string; scheduled_at: Date;
  status: OperatorScheduleContract['status']; failure: string | null; ran_at: Date | null;
}

const SCHEDULE_COLUMNS = `s.id, t.key, s.action, s.run_at, s.reason, s.scheduled_by_name, s.scheduled_at, s.status, s.failure, s.ran_at`;

const scheduleFrom = (row: ScheduleRow): OperatorScheduleContract => ({
  id: row.id, code: row.key, action: row.action, runAt: iso(row.run_at)!, reason: row.reason, scheduledBy: row.scheduled_by_name,
  scheduledAt: iso(row.scheduled_at)!, status: row.status, failure: row.failure, ranAt: iso(row.ran_at),
});

/** The evidence kept with a schedule: who scheduled it, how they signed in, and the step-up that allowed it (when enabled). */
interface Evidence {
  operatorId: string; issuer: string; subject: string; display: string; authTime: string; amr: string[]; acr?: string; sessionId: string; stepUpId?: string;
}

/** What support keeps beside an organisation: its numbers, notes, tags and the changes scheduled for it. */
export class OrganisationDesk {
  constructor(private readonly db: Database, private readonly logger?: Logger) {}
  private tx<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> { return this.db.asSystem(fn); }

  private async organisation(tx: SqlExecutor, code: string): Promise<{ id: string; key: string; status: string }> {
    const org = (await tx.query<{ id: string; key: string; status: string }>('select id, key, status from tenant where key = $1', [code.trim().toLowerCase()]))[0];
    if (!org) throw notFound('There is no such organisation.');
    return org;
  }

  async insight(code: string): Promise<OperatorInsightContract> {
    return this.tx(async (tx) => {
      const org = await this.organisation(tx, code);
      const administrator = (await tx.query<{ name: string; email: string }>('select name, email from operator_tenant_administrator where tenant_id = $1', [org.id]))[0];
      const modules = (await tx.query<{ modules: string[] }>('select modules from operator_tenant_insight where tenant_id = $1', [org.id]))[0]?.modules ?? [];
      const tags = await tx.query<{ tag: string }>('select tag from organisation_tag where tenant_id = $1 order by tag', [org.id]);
      const notes = await tx.query<{ id: string; body: string; author_name: string; created_at: Date }>(
        `select id, body, author_name, created_at from organisation_note where tenant_id = $1 and removed_at is null order by created_at desc limit 50`, [org.id],
      );
      const schedules = await tx.query<ScheduleRow>(
        `select ${SCHEDULE_COLUMNS} from organisation_schedule s join tenant t on t.id = s.tenant_id
          where s.tenant_id = $1 and (s.status = 'scheduled' or s.ran_at > now() - interval '30 days' or s.status = 'cancelled' and s.scheduled_at > now() - interval '30 days')
          order by s.run_at desc limit 20`,
        [org.id],
      );
      const holders = await tx.query<{ n: number }>(
        `select count(distinct a.id)::int as n from operator_account a join operator_grant g on g.operator_id = a.id and g.revoked_at is null
          where a.status = 'active' and g.action = 'close'`,
      );
      return {
        administrator: administrator ?? null,
        impact: await impactOf(tx, org.id),
        modules,
        tags: tags.map((row) => row.tag),
        notes: notes.map((row): OperatorNoteContract => ({ id: row.id, body: row.body, author: row.author_name, at: iso(row.created_at)! })),
        closeRequest: await pendingCloseRequest(tx, org.id),
        closeNeedsApproval: Number(holders[0]?.n ?? 0) >= APPROVAL_THRESHOLD,
        schedules: schedules.map(scheduleFrom),
      };
    });
  }

  // ---- notes and tags ----------------------------------------------------------------------------------------------

  async addNote(actor: OperatorActor, code: string, body: unknown): Promise<OperatorNoteContract> {
    const clean = typeof body === 'string' ? body.trim() : '';
    if (!clean) throw forbidden('A note is required.');
    if (clean.length > 1000) throw validationFailed('A note is at most 1000 characters.');
    return this.tx(async (tx) => {
      const org = await this.organisation(tx, code);
      const row = (await tx.query<{ id: string; created_at: Date }>(
        'insert into organisation_note(tenant_id, body, author_id, author_name) values($1,$2,$3,$4) returning id, created_at',
        [org.id, clean, actor.operatorId, actor.display],
      ))[0]!;
      await writeAudit(tx, actor, { action: 'organisation.note_added', permission: 'status', tenantId: org.id, detail: { noteId: row.id } });
      return { id: row.id, body: clean, author: actor.display, at: iso(row.created_at)! };
    });
  }

  /** Only the author takes a note away. The text stays in the table, marked removed, so the audit entry still points at something. */
  async removeNote(actor: OperatorActor, code: string, noteId: string): Promise<void> {
    const id = operatorId(noteId);
    await this.tx(async (tx) => {
      const org = await this.organisation(tx, code);
      const changed = await tx.queryWithRowCount(
        'update organisation_note set removed_at = now(), removed_by = $3 where id = $1 and tenant_id = $2 and author_id = $3 and removed_at is null',
        [id, org.id, actor.operatorId],
      );
      if (changed.affectedRows !== 1) throw notFound('There is no such note of yours on this organisation.');
      await writeAudit(tx, actor, { action: 'organisation.note_removed', permission: 'status', tenantId: org.id, detail: { noteId: id } });
    });
  }

  async setTags(actor: OperatorActor, code: string, tags: unknown): Promise<string[]> {
    if (!Array.isArray(tags)) throw forbidden('The tags are required.');
    const next = [...new Set(tags.map((tag) => (typeof tag === 'string' ? tag.trim().toLowerCase().replace(/\s+/g, ' ') : '')))].filter(Boolean);
    if (next.length > MAX_TAGS) throw validationFailed(`An organisation has at most ${MAX_TAGS} tags.`);
    if (next.some((tag) => !TAG.test(tag))) throw validationFailed('A tag is 1 to 30 lowercase letters, digits, spaces, _ or -.');
    return this.tx(async (tx) => {
      const org = await this.organisation(tx, code);
      const current = (await tx.query<{ tag: string }>('select tag from organisation_tag where tenant_id = $1', [org.id])).map((row) => row.tag);
      const added = next.filter((tag) => !current.includes(tag));
      const removed = current.filter((tag) => !next.includes(tag));
      if (removed.length) await tx.query('delete from organisation_tag where tenant_id = $1 and tag = any($2::text[])', [org.id, removed]);
      for (const tag of added) {
        await tx.query('insert into organisation_tag(tenant_id, tag, added_by) values($1,$2,$3)', [org.id, tag, actor.operatorId]);
      }
      if (added.length || removed.length) {
        await writeAudit(tx, actor, { action: 'organisation.tags_changed', permission: 'status', tenantId: org.id, detail: { added, removed } });
      }
      return next.sort();
    });
  }

  /** Tags in use, for the filter on the organisation list. */
  async tagNames(): Promise<string[]> {
    return (await this.tx((tx) => tx.query<{ tag: string }>('select distinct tag from organisation_tag order by tag'))).map((row) => row.tag);
  }

  /** Regions organisations already use, for the onboarding pick-list. */
  async regions(): Promise<string[]> {
    return (await this.tx((tx) => tx.query<{ region: string }>('select distinct region from tenant where region is not null order by region'))).map((row) => row.region);
  }

  // ---- scheduled suspend and reactivate ---------------------------------------------------------------------------

  /**
   * Keeps a suspend or reactivate for later. The step-up was spent now; the run is audited as this operator's,
   * and happens only if they still hold the action and are still active.
   */
  async schedule(
    actor: OperatorActor, code: string, input: { action: unknown; runAt: unknown; reason: unknown }, stepUpId?: string,
  ): Promise<OperatorScheduleContract> {
    if (typeof input.action !== 'string' || !(SCHEDULE_ACTIONS as readonly string[]).includes(input.action)) throw validationFailed('Only suspend and reactivate can be scheduled.');
    const action = input.action as OperatorScheduleAction;
    const reason = text(input.reason, 'reason', 500);
    const at = new Date(String(input.runAt));
    if (Number.isNaN(at.getTime())) throw validationFailed('The run time is not a date and time.');
    const now = Date.now();
    if (at.getTime() < now + 60_000) throw validationFailed('Schedule at least a minute ahead.');
    if (at.getTime() > now + SCHEDULE_HORIZON_DAYS * 86_400_000) throw validationFailed(`Schedule at most ${SCHEDULE_HORIZON_DAYS} days ahead.`);
    const evidence: Evidence = {
      operatorId: actor.operatorId, issuer: actor.issuer, subject: actor.subject, display: actor.display, authTime: actor.authTime, amr: actor.amr,
      ...(actor.acr ? { acr: actor.acr } : {}), sessionId: actor.sessionId, ...(stepUpId ? { stepUpId } : {}),
    };
    return this.tx(async (tx) => {
      const org = await this.organisation(tx, code);
      if (org.status === 'closed') throw conflict('A closed organisation cannot be changed.');
      const open = (await tx.query<{ n: number }>("select count(*)::int as n from organisation_schedule where tenant_id = $1 and status = 'scheduled'", [org.id]))[0];
      if (Number(open?.n ?? 0) >= MAX_SCHEDULES) throw conflict(`At most ${MAX_SCHEDULES} changes can wait for one organisation.`);
      const row = (await tx.query<{ id: string }>(
        `insert into organisation_schedule(tenant_id, action, run_at, reason, scheduled_by, scheduled_by_name, evidence)
         values($1,$2,$3::timestamptz,$4,$5,$6,$7::jsonb) returning id`,
        [org.id, action, at.toISOString(), reason, actor.operatorId, actor.display, JSON.stringify(evidence)],
      ))[0]!;
      await writeAudit(tx, actor, { action: 'organisation.schedule_added', permission: action, tenantId: org.id, stepUpId, detail: { scheduleId: row.id, change: action, runAt: at.toISOString(), reason } });
      return this.scheduleOne(tx, row.id);
    });
  }

  private async scheduleOne(tx: SqlExecutor, id: string): Promise<OperatorScheduleContract> {
    const row = (await tx.query<ScheduleRow>(`select ${SCHEDULE_COLUMNS} from organisation_schedule s join tenant t on t.id = s.tenant_id where s.id = $1`, [id]))[0];
    if (!row) throw notFound('There is no such scheduled change.');
    return scheduleFrom(row);
  }

  /** Anyone who may do the scheduled action can cancel it; a cancellation needs no step-up because it only withholds a change. */
  async cancelSchedule(actor: OperatorActor, code: string, scheduleId: string): Promise<OperatorScheduleContract> {
    const id = operatorId(scheduleId);
    return this.tx(async (tx) => {
      const org = await this.organisation(tx, code);
      const row = (await tx.query<{ action: string }>(
        `update organisation_schedule set status = 'cancelled', cancelled_by = $3 where id = $1 and tenant_id = $2 and status = 'scheduled' returning action`,
        [id, org.id, actor.operatorId],
      ))[0];
      if (!row) throw notFound('There is no such waiting scheduled change.');
      await writeAudit(tx, actor, { action: 'organisation.schedule_cancelled', permission: row.action, tenantId: org.id, detail: { scheduleId: id } });
      return this.scheduleOne(tx, id);
    });
  }

  /** Runs every change that has come due, one at a time. Safe to call from several processes at once. */
  async runDue(control: OperatorControlPlane): Promise<number> {
    let ran = 0;
    for (let i = 0; i < 20; i += 1) {
      const claimed = await this.claimDue();
      if (!claimed) break;
      ran += 1;
      await this.run(control, claimed);
    }
    return ran;
  }

  /**
   * Takes the oldest due change. It is marked failed ("interrupted") before it runs, and corrected after, so a crash in
   * between shows as a failure on Home rather than as a change that never happened and says it did.
   */
  private async claimDue(): Promise<{ id: string; tenantId: string; code: string; action: OperatorScheduleAction; reason: string; evidence: Evidence } | undefined> {
    return this.tx(async (tx) => {
      const row = (await tx.query<{ id: string; tenant_id: string; key: string; action: OperatorScheduleAction; reason: string; evidence: unknown }>(
        `update organisation_schedule s set status = 'failed', ran_at = now(), failure = 'The run started and did not finish.'
          where s.id = (select x.id from organisation_schedule x where x.status = 'scheduled' and x.run_at <= now() order by x.run_at limit 1 for update skip locked)
        returning s.id, s.tenant_id, (select t.key from tenant t where t.id = s.tenant_id) as key, s.action, s.reason, s.evidence`,
      ))[0];
      if (!row) return undefined;
      const evidence = (typeof row.evidence === 'string' ? JSON.parse(row.evidence) : row.evidence) as Evidence;
      return { id: row.id, tenantId: row.tenant_id, code: row.key, action: row.action, reason: row.reason, evidence };
    });
  }

  private async run(control: OperatorControlPlane, job: { id: string; tenantId: string; code: string; action: OperatorScheduleAction; reason: string; evidence: Evidence }): Promise<void> {
    const e = job.evidence;
    const asOperator: OperatorActor = { operatorId: e.operatorId, display: e.display, issuer: e.issuer, subject: e.subject, sessionId: e.sessionId, authTime: e.authTime, amr: e.amr, acr: e.acr };
    try {
      const allowed = await this.tx(async (tx) => (await tx.query(
        `select 1 from operator_account a join operator_grant g on g.operator_id = a.id and g.revoked_at is null
          where a.id = $1 and a.status = 'active' and g.action = $2`, [e.operatorId, job.action],
      )).length > 0);
      if (!allowed) throw new Error(`${e.display} is no longer an active operator who may ${job.action}.`);
      const principal = verifiedOperatorPrincipal({
        operatorId: e.operatorId, issuer: e.issuer, subject: e.subject, display: e.display, authTime: e.authTime, amr: e.amr, acr: e.acr,
        assurance: e.amr.includes('mfa') ? 'mfa' : 'single_factor', sessionId: e.sessionId, actions: [job.action],
      });
      await control[job.action](principal, job.code, `${job.reason} (scheduled)`, e.stepUpId);
      await this.tx(async (tx) => {
        await tx.query(`update organisation_schedule set status = 'done', failure = null, ran_at = now() where id = $1`, [job.id]);
        await writeAudit(tx, asOperator, { action: 'organisation.schedule_ran', permission: job.action, tenantId: job.tenantId, stepUpId: e.stepUpId, detail: { scheduleId: job.id, change: job.action } });
      });
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 500) : 'The change did not run.';
      this.logger?.log('WARNING', 'A scheduled organisation change did not run', { scheduleId: job.id, action: job.action }, error);
      await this.tx(async (tx) => {
        await tx.query(`update organisation_schedule set status = 'failed', failure = $2, ran_at = now() where id = $1`, [job.id, message]);
        await writeAudit(tx, asOperator, { action: 'organisation.schedule_failed', permission: job.action, tenantId: job.tenantId, detail: { scheduleId: job.id, change: job.action, failure: message } });
      }).catch((inner: unknown) => this.logger?.log('ERROR', 'A failed scheduled change could not be recorded', { scheduleId: job.id }, inner));
    }
  }
}
