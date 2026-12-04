import { conflict, forbidden, notFound, validationFailed } from '@onengo/kernel/errors';
import type { SqlExecutor } from '@onengo/kernel/db';
import type { Database } from '@onengo/platform/operator';
import {
  CLOSE_EXPORT_CHOICES,
  type OperatorApprovalsContract, type OperatorCloseExportChoice, type OperatorCloseImpact, type OperatorCloseRequestContract,
  type OperatorCloseRequestStatus,
} from '@onengo/platform/contracts';
import { duplicate, iso, operatorId, text, writeAudit, type OperatorActor } from './directory.js';

/** How long a close request waits for a second operator before it lapses. */
export const CLOSE_REQUEST_HOURS = 72;
/** At least this many active operators must hold Close before a close needs a second person. */
export const APPROVAL_THRESHOLD = 2;

interface RequestRow {
  id: string; key: string; name: string; status: OperatorCloseRequestStatus; reason: string; export_choice: OperatorCloseExportChoice;
  impact: unknown; requested_by: string; requested_by_name: string; requested_at: Date; expires_at: Date;
  decided_by_name: string | null; decided_at: Date | null; decision_reason: string | null;
}

const REQUEST_COLUMNS = `r.id, t.key, t.name, r.status, r.reason, r.export_choice, r.impact, r.requested_by, r.requested_by_name,
       r.requested_at, r.expires_at, r.decided_by_name, r.decided_at, r.decision_reason`;
const REQUEST_FROM = 'from organisation_close_request r join tenant t on t.id = r.tenant_id';

/** What closing would end, read from the organisation's own numbers. */
export async function impactOf(tx: SqlExecutor, tenantId: string): Promise<OperatorCloseImpact> {
  const row = (await tx.query<{
    members: number; active_members: number; active_api_keys: number; open_sessions: number; last_activity_at: Date | null; last_export_at: Date | null;
  }>(
    `select members, active_members, active_api_keys, open_sessions, last_activity_at, last_export_at from operator_tenant_insight where tenant_id = $1`,
    [tenantId],
  ))[0];
  return {
    members: Number(row?.members ?? 0), activeMembers: Number(row?.active_members ?? 0), activeApiKeys: Number(row?.active_api_keys ?? 0),
    openSessions: Number(row?.open_sessions ?? 0), lastActivityAt: iso(row?.last_activity_at ?? null), lastExportAt: iso(row?.last_export_at ?? null),
  };
}

const impactFrom = (value: unknown): OperatorCloseImpact => {
  const stored = (typeof value === 'string' ? JSON.parse(value) : value) as Partial<OperatorCloseImpact> | null;
  return {
    members: Number(stored?.members ?? 0), activeMembers: Number(stored?.activeMembers ?? 0), activeApiKeys: Number(stored?.activeApiKeys ?? 0),
    openSessions: Number(stored?.openSessions ?? 0), lastActivityAt: stored?.lastActivityAt ?? null, lastExportAt: stored?.lastExportAt ?? null,
  };
};

export const closeRequestFrom = (row: RequestRow): OperatorCloseRequestContract => ({
  id: row.id, code: row.key, displayName: row.name, status: row.status, reason: row.reason, exportChoice: row.export_choice,
  impact: impactFrom(row.impact), requestedBy: row.requested_by_name, requestedById: row.requested_by, requestedAt: iso(row.requested_at)!,
  expiresAt: iso(row.expires_at)!, decidedBy: row.decided_by_name, decidedAt: iso(row.decided_at), decisionReason: row.decision_reason,
});

/** A pending close request for the organisation, if one is waiting. */
export async function pendingCloseRequest(tx: SqlExecutor, tenantId: string): Promise<OperatorCloseRequestContract | null> {
  const row = (await tx.query<RequestRow>(
    `select ${REQUEST_COLUMNS} ${REQUEST_FROM} where r.tenant_id = $1 and r.status = 'pending' and r.expires_at > now()`, [tenantId],
  ))[0];
  return row ? closeRequestFrom(row) : null;
}

/** Closing an organisation can never be undone, so with two or more operators able to close, a second one must agree. */
export class CloseApprovals {
  constructor(private readonly db: Database) {}
  private tx<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> { return this.db.asSystem(fn); }

  /** True when a close needs a second operator: enough active operators hold Close that one can ask and another decide. */
  async needsApproval(): Promise<boolean> {
    return this.tx((tx) => this.holders(tx).then((n) => n >= APPROVAL_THRESHOLD));
  }

  private async holders(tx: SqlExecutor): Promise<number> {
    const rows = await tx.query<{ n: number }>(
      `select count(distinct a.id)::int as n from operator_account a join operator_grant g on g.operator_id = a.id and g.revoked_at is null
        where a.status = 'active' and g.action = 'close'`,
    );
    return Number(rows[0]?.n ?? 0);
  }

  /** Requests that waited past their time become expired, so they never read as pending. */
  private async lapse(tx: SqlExecutor): Promise<void> {
    await tx.query(`update organisation_close_request set status = 'expired', decided_at = now() where status = 'pending' and expires_at <= now()`);
  }

  async list(): Promise<OperatorApprovalsContract> {
    return this.tx(async (tx) => {
      await this.lapse(tx);
      const pending = await tx.query<RequestRow>(`select ${REQUEST_COLUMNS} ${REQUEST_FROM} where r.status = 'pending' order by r.requested_at`);
      const recent = await tx.query<RequestRow>(
        `select ${REQUEST_COLUMNS} ${REQUEST_FROM}
          where r.status <> 'pending' and r.decided_at > now() - interval '30 days' order by r.decided_at desc limit 50`,
      );
      return { pending: pending.map(closeRequestFrom), recent: recent.map(closeRequestFrom) };
    });
  }

  /**
   * Asks for a close. The organisation must be one a close can apply to (suspended, or onboarding failed), have no
   * request waiting, and the requester says what became of its data first.
   */
  async request(actor: OperatorActor, code: string, input: { reason: unknown; exportChoice: unknown }, stepUpId?: string): Promise<OperatorCloseRequestContract> {
    const reason = text(input.reason, 'reason', 500);
    if (typeof input.exportChoice !== 'string' || !(CLOSE_EXPORT_CHOICES as readonly string[]).includes(input.exportChoice)) {
      throw validationFailed('Say whether the organisation\'s data was exported, is not needed, or the organisation declined it.');
    }
    const exportChoice = input.exportChoice as OperatorCloseExportChoice;
    try {
      return await this.tx(async (tx) => {
        await this.lapse(tx);
        const org = (await tx.query<{ id: string; key: string; status: string }>('select id, key, status from tenant where key = $1', [code]))[0];
        if (!org) throw notFound('There is no such organisation.');
        if (!['suspended', 'provisioning_failed'].includes(org.status)) throw conflict('Suspend the organisation before asking to close it.');
        if ((await this.holders(tx)) < APPROVAL_THRESHOLD) throw conflict('Fewer than two operators can close, so close the organisation directly.');
        const impact = await impactOf(tx, org.id);
        const created = (await tx.query<{ id: string }>(
          `insert into organisation_close_request(tenant_id, reason, export_choice, impact, requested_by, requested_by_name, request_step_up_id, expires_at)
           values($1,$2,$3,$4::jsonb,$5,$6,$7, now() + ($8 || ' hours')::interval) returning id`,
          [org.id, reason, exportChoice, JSON.stringify(impact), actor.operatorId, actor.display, stepUpId ?? null, String(CLOSE_REQUEST_HOURS)],
        ))[0]!;
        await writeAudit(tx, actor, { action: 'organisation.close_requested', permission: 'close', tenantId: org.id, stepUpId, detail: { requestId: created.id, reason, exportChoice, impact } });
        return this.one(tx, created.id);
      });
    } catch (error) {
      if (duplicate(error)) throw conflict('A close request for this organisation is already waiting.');
      throw error;
    }
  }

  /** The code of the organisation a request is about, so the right step-up can be checked before it is decided. */
  async codeOf(id: string): Promise<string> {
    const row = (await this.tx((tx) => tx.query<{ key: string }>(`select t.key ${REQUEST_FROM} where r.id = $1`, [operatorId(id)])))[0];
    if (!row) throw notFound('There is no such close request.');
    return row.key;
  }
  private async one(tx: SqlExecutor, id: string): Promise<OperatorCloseRequestContract> {
    const row = (await tx.query<RequestRow>(`select ${REQUEST_COLUMNS} ${REQUEST_FROM} where r.id = $1`, [operatorId(id)]))[0];
    if (!row) throw notFound('There is no such close request.');
    return closeRequestFrom(row);
  }

  /**
   * Takes a pending request for approval. A different operator than the requester claims it first, so two clicks cannot
   * both run the close; `close` then really closes the organisation, and a failure puts the request back to pending.
   */
  async approve(
    actor: OperatorActor, id: string, stepUpId: string | undefined, note: unknown,
    close: (code: string, reason: string) => Promise<unknown>,
  ): Promise<OperatorCloseRequestContract> {
    const requestId = operatorId(id);
    const decisionReason = typeof note === 'string' && note.trim() ? text(note, 'note', 500) : null;
    const claimed = await this.tx(async (tx) => {
      await this.lapse(tx);
      const row = (await tx.query<{ id: string; tenant_id: string; key: string; reason: string; requested_by: string; status: string }>(
        `select r.id, r.tenant_id, t.key, r.reason, r.requested_by, r.status ${REQUEST_FROM} where r.id = $1 for update of r`, [requestId],
      ))[0];
      if (!row) throw notFound('There is no such close request.');
      if (row.status !== 'pending') throw conflict(`This request is already ${row.status}.`);
      if (row.requested_by === actor.operatorId) throw forbidden('A close must be approved by a different operator than the one who asked.');
      await tx.query(
        `update organisation_close_request set status = 'approved', decided_by = $2, decided_by_name = $3, decided_at = now(), decision_reason = $4 where id = $1`,
        [requestId, actor.operatorId, actor.display, decisionReason],
      );
      await writeAudit(tx, actor, { action: 'organisation.close_approved', permission: 'close', tenantId: row.tenant_id, stepUpId, detail: { requestId, requestedBy: row.requested_by, note: decisionReason } });
      return row;
    });
    try {
      await close(claimed.key, `${claimed.reason} (approved by ${actor.display})`);
    } catch (error) {
      await this.tx((tx) => tx.query(
        `update organisation_close_request set status = 'pending', decided_by = null, decided_by_name = null, decided_at = null, decision_reason = null where id = $1 and status = 'approved'`,
        [requestId],
      ));
      throw error;
    }
    return this.tx((tx) => this.one(tx, requestId));
  }

  /** Turns a pending request down. The reason is kept; the organisation stays as it is. */
  async reject(actor: OperatorActor, id: string, reason: unknown): Promise<OperatorCloseRequestContract> {
    const requestId = operatorId(id);
    const why = text(reason, 'reason', 500);
    return this.tx(async (tx) => {
      await this.lapse(tx);
      const row = (await tx.query<{ tenant_id: string; requested_by: string; status: string }>(
        'select tenant_id, requested_by, status from organisation_close_request where id = $1 for update', [requestId],
      ))[0];
      if (!row) throw notFound('There is no such close request.');
      if (row.status !== 'pending') throw conflict(`This request is already ${row.status}.`);
      if (row.requested_by === actor.operatorId) throw forbidden('Cancel your own request instead of rejecting it.');
      await tx.query(
        `update organisation_close_request set status = 'rejected', decided_by = $2, decided_by_name = $3, decided_at = now(), decision_reason = $4 where id = $1`,
        [requestId, actor.operatorId, actor.display, why],
      );
      await writeAudit(tx, actor, { action: 'organisation.close_rejected', permission: 'close', tenantId: row.tenant_id, detail: { requestId, reason: why } });
      return this.one(tx, requestId);
    });
  }

  /** The requester withdraws a pending request. */
  async cancel(actor: OperatorActor, id: string): Promise<OperatorCloseRequestContract> {
    const requestId = operatorId(id);
    return this.tx(async (tx) => {
      await this.lapse(tx);
      const row = (await tx.query<{ tenant_id: string; requested_by: string; status: string }>(
        'select tenant_id, requested_by, status from organisation_close_request where id = $1 for update', [requestId],
      ))[0];
      if (!row) throw notFound('There is no such close request.');
      if (row.status !== 'pending') throw conflict(`This request is already ${row.status}.`);
      if (row.requested_by !== actor.operatorId) throw forbidden('Only the operator who asked can withdraw a close request.');
      await tx.query(
        `update organisation_close_request set status = 'cancelled', decided_by = $2, decided_by_name = $3, decided_at = now() where id = $1`,
        [requestId, actor.operatorId, actor.display],
      );
      await writeAudit(tx, actor, { action: 'organisation.close_cancelled', permission: 'close', tenantId: row.tenant_id, detail: { requestId } });
      return this.one(tx, requestId);
    });
  }
}
