import { validationFailed } from '@onengo/kernel/errors';
import type { TenantContext } from '../../domain/ports/tenant-context.js';
import type { AuditTrail } from '../../domain/ports/audit-trail.js';
import type { Tx } from '../../domain/ports/transaction.js';
import type { TransferEvidenceFiles } from '../../domain/accounts/money-account-service.js';
import { anyLinkReadable } from '../../domain/files/link-access.js';
import { fileFitProblem } from '../../runtime/records/file-kinds.js';
import type { FileCatalog } from './ports/file-catalog.js';
import type { FileLinks } from './ports/file-links.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What a transfer's evidence file may be: one receipt, bank screenshot or statement page, at most 5 MB. */
export const TRANSFER_EVIDENCE = { label: 'Transfer evidence', accept: ['image', 'pdf'], maxSizeMb: 5 } as const;

/**
 * The file a money transfer may carry as evidence. The file is checked before the transfer is posted and linked to
 * the transfer in the same transaction, so it stays with that transfer.
 */
export class TransferEvidence implements TransferEvidenceFiles {
  constructor(
    private readonly catalog: FileCatalog,
    private readonly links: FileLinks,
    private readonly audit: AuditTrail,
    private readonly recordFieldReadable: (tx: Tx, ctx: TenantContext, recordId: string, fieldKey: string) => Promise<boolean>,
  ) {}

  /**
   * Checks a transfer's evidence before it is posted: none, or one file that exists, fits the evidence rules, and
   * is either unheld and uploaded by the person sending the money or held by something they can read.
   */
  async check(tx: Tx, ctx: TenantContext, raw: unknown): Promise<string[]> {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || raw.some((id) => typeof id !== 'string' || !UUID.test(id)) || raw.length > 1) {
      throw validationFailed('evidenceFileIds must be one file id.', [{ path: '/evidenceFileIds', message: 'One file id.' }]);
    }
    const ids = [...new Set(raw as string[])];
    const issues: { path: string; message: string }[] = [];
    for (const id of ids) {
      const row = await this.catalog.file(tx, id);
      if (!row) {
        issues.push({ path: '/evidenceFileIds', message: `${id} refers to a file that was not found` });
        continue;
      }
      const held = (await this.links.linksOf(tx, [id])).get(id) ?? [];
      if (!held.length && row.created_by !== ctx.actor.id) {
        issues.push({ path: '/evidenceFileIds', message: `${id} refers to a file that was not found` });
        continue;
      }
      if (held.some((link) => link.kind === 'transfer')) {
        issues.push({ path: '/evidenceFileIds', message: `${id} is already the evidence of another transfer` });
        continue;
      }
      if (held.length && !(await anyLinkReadable(ctx.actor, held, (recordId, fieldKey) => this.recordFieldReadable(tx, ctx, recordId, fieldKey)))) {
        issues.push({ path: '/evidenceFileIds', message: `${id} refers to a file you cannot share` });
        continue;
      }
      const problem = fileFitProblem(row, TRANSFER_EVIDENCE);
      if (problem) issues.push({ path: '/evidenceFileIds', message: `${TRANSFER_EVIDENCE.label} ${problem}` });
    }
    if (issues.length) throw validationFailed('The evidence file cannot be attached.', issues);
    return ids;
  }

  /** Links the checked evidence to the transfer it belongs to, in the transaction that posts the transfer. */
  async attach(tx: Tx, ctx: TenantContext, transferId: string, ids: string[]): Promise<void> {
    if (!ids.length) return;
    await this.links.link(tx, { kind: 'transfer', id: transferId }, 'evidence', ids, ctx.actor.id);
    await this.audit.audit(tx, { actorId: ctx.actor.id, action: 'transfer.evidence.set', entity: 'transfer', entityId: transferId, after: { fileIds: ids } });
  }
}
