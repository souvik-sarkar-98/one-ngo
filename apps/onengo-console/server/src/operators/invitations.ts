import { conflict, notFound, validationFailed } from '@onengo/kernel/errors';
import type { SqlExecutor } from '@onengo/kernel/db';
import type { Database } from '@onengo/platform/operator';
import type { OperatorInvitationContract, OperatorInvitationListContract } from '@onengo/platform/contracts';
import { duplicate, iso, operatorActions, operatorId, text, writeAudit, type OperatorActor } from './directory.js';

/** How long an invitation can be taken. */
export const INVITATION_DAYS = 7;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

interface InvitationRow {
  id: string; email: string; display_name: string; actions: string[]; created_at: Date; created_by_name: string | null; expires_at: Date;
  accepted_at: Date | null; revoked_at: Date | null;
}

const COLUMNS = `i.id, i.email, i.display_name, i.actions, i.created_at, (select c.display_name from operator_account c where c.id = i.created_by) as created_by_name,
       i.expires_at, i.accepted_at, i.revoked_at`;

const invitationFrom = (row: InvitationRow): OperatorInvitationContract => ({
  id: row.id, email: row.email, displayName: row.display_name, actions: operatorActions(row.actions), createdAt: iso(row.created_at)!,
  createdBy: row.created_by_name ?? 'Unknown', expiresAt: iso(row.expires_at)!,
  status: row.accepted_at ? 'accepted' : row.revoked_at ? 'revoked' : new Date(row.expires_at).getTime() <= Date.now() ? 'expired' : 'open',
  acceptedAt: iso(row.accepted_at),
});

/**
 * Operators invited by email address. Nothing is sent from here: the invitation waits until someone signs in to the
 * console with a login whose email the provider has verified as this one (see `OperatorStore.createSession`).
 */
export class OperatorInvitations {
  constructor(private readonly db: Database) {}
  private tx<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> { return this.db.asSystem(fn); }

  async list(): Promise<OperatorInvitationListContract> {
    const rows = await this.tx((tx) => tx.query<InvitationRow>(
      `select ${COLUMNS} from operator_invitation i
        where i.accepted_at is null or i.accepted_at > now() - interval '30 days'
        order by i.created_at desc limit 100`,
    ));
    return { invitations: rows.map(invitationFrom) };
  }

  async create(actor: OperatorActor, input: { email: unknown; displayName: unknown; actions: unknown }, stepUpId?: string): Promise<OperatorInvitationContract> {
    const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
    if (!EMAIL.test(email) || email.length > 254) throw validationFailed('Enter a valid email address.');
    const displayName = text(input.displayName, 'display name', 200);
    const actions = operatorActions(input.actions);
    try {
      return await this.tx(async (tx) => {
        // An open invitation that has lapsed does not block a new one.
        await tx.query(`update operator_invitation set revoked_at = now(), revoked_by = $1 where email = $2 and accepted_at is null and revoked_at is null and expires_at <= now()`, [actor.operatorId, email]);
        const row = (await tx.query<{ id: string }>(
          `insert into operator_invitation(email, display_name, actions, created_by, expires_at)
           values($1,$2,$3::text[],$4, now() + ($5 || ' days')::interval) returning id`,
          [email, displayName, actions, actor.operatorId, String(INVITATION_DAYS)],
        ))[0]!;
        await writeAudit(tx, actor, { action: 'operator.invited', permission: 'operators', stepUpId, detail: { invitationId: row.id, email, displayName, actions } });
        return this.one(tx, row.id);
      });
    } catch (error) {
      if (duplicate(error)) throw conflict('That address already has an open invitation. Revoke it first.');
      throw error;
    }
  }

  private async one(tx: SqlExecutor, id: string): Promise<OperatorInvitationContract> {
    const row = (await tx.query<InvitationRow>(`select ${COLUMNS} from operator_invitation i where i.id = $1`, [id]))[0];
    if (!row) throw notFound('There is no such invitation.');
    return invitationFrom(row);
  }

  async revoke(actor: OperatorActor, id: string, stepUpId?: string): Promise<OperatorInvitationContract> {
    const invitationId = operatorId(id);
    return this.tx(async (tx) => {
      const changed = (await tx.query<{ email: string }>(
        `update operator_invitation set revoked_at = now(), revoked_by = $2 where id = $1 and accepted_at is null and revoked_at is null returning email`,
        [invitationId, actor.operatorId],
      ))[0];
      if (!changed) throw notFound('There is no open invitation with that id.');
      await writeAudit(tx, actor, { action: 'operator.invitation_revoked', permission: 'operators', stepUpId, detail: { invitationId, email: changed.email } });
      return this.one(tx, invitationId);
    });
  }
}
