import type { TenantContext } from '../../domain/ports/tenant-context.js';
import type { TransactionManager, Tx } from '../../domain/ports/transaction.js';
import type { AuditTrail } from '../../domain/ports/audit-trail.js';
import { demand } from '../../domain/permissions.js';
import { anyLinkReadable } from '../../domain/files/link-access.js';
import { notFound, validationFailed } from '@onengo/kernel/errors';
import { fileFitProblem } from '../../runtime/records/file-kinds.js';
import type { FileCatalog } from './ports/file-catalog.js';
import type { FileLinks, LinkOwner } from './ports/file-links.js';
import { toView, type FileView } from './file-service.js';
import { slotsOf, type OwnerKind } from './owner-slots.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_FILES_PER_REQUEST = 50;

export interface OwnerSlotView {
  key: string;
  label: string;
  multiple: boolean;
  files: FileView[];
}

export interface OwnerFilesView {
  slots: OwnerSlotView[];
}

/**
 * Files on login accounts and money accounts: the slots they hold and who may change them. A login account's
 * files can be changed by that person or by someone who manages members; a money account's by someone who
 * manages accounts. Reading follows the same rule, widened to the people directory and account reading.
 */
export class OwnerFiles {
  constructor(
    private readonly tm: TransactionManager,
    private readonly catalog: FileCatalog,
    private readonly links: FileLinks,
    private readonly audit: AuditTrail,
    private readonly recordFieldReadable: (tx: Tx, ctx: TenantContext, recordId: string, fieldKey: string) => Promise<boolean>,
  ) {}

  /** The slots of a login account (`member`, keyed by user id) or money account (keyed by its key) and their files. */
  async list(ctx: TenantContext, kind: OwnerKind, key: string): Promise<OwnerFilesView> {
    if (kind === 'member') {
      if (key !== ctx.actor.id) demand(ctx.actor, 'people:read');
    } else {
      demand(ctx.actor, 'money:accounts:read');
    }
    return this.tm.withTenant(ctx.tenantId, async (tx) => this.viewOf(tx, await this.resolve(tx, kind, key)), { readOnly: true });
  }

  /**
   * Replaces the files of one slot with `fileIds` (none empties it). Each file must exist, fit the slot, and be
   * either not held anywhere yet and uploaded by the person saving, or held by something the person can read.
   */
  async attach(ctx: TenantContext, kind: OwnerKind, key: string, slot: string, fileIds: unknown): Promise<OwnerFilesView> {
    const spec = slotsOf(kind)[slot];
    if (!spec) throw notFound('Unknown file slot.');
    if (kind === 'member') {
      if (key !== ctx.actor.id) demand(ctx.actor, 'members:manage');
    } else {
      demand(ctx.actor, 'money:accounts:manage');
    }
    const ids = idsOf(fileIds, spec.multiple);
    return this.tm.withTenant(ctx.tenantId, async (tx) => {
      const owner = await this.resolve(tx, kind, key);
      const issues: { path: string; message: string }[] = [];
      for (const id of ids) {
        const row = await this.catalog.file(tx, id);
        if (!row) {
          issues.push({ path: '/fileIds', message: `${id} refers to a file that was not found` });
          continue;
        }
        const held = (await this.links.linksOf(tx, [id])).get(id) ?? [];
        if (!held.length && row.created_by !== ctx.actor.id) {
          issues.push({ path: '/fileIds', message: `${id} refers to a file that was not found` });
          continue;
        }
        if (held.length && !(await anyLinkReadable(ctx.actor, held, (recordId, fieldKey) => this.recordFieldReadable(tx, ctx, recordId, fieldKey)))) {
          issues.push({ path: '/fileIds', message: `${id} refers to a file you cannot share` });
          continue;
        }
        const problem = fileFitProblem(row, spec);
        if (problem) issues.push({ path: '/fileIds', message: `${spec.label} ${problem}` });
      }
      if (issues.length) throw validationFailed('Some files cannot be attached.', issues);
      await this.links.unlink(tx, owner, [slot], ids);
      await this.links.link(tx, owner, slot, ids, ctx.actor.id);
      await this.audit.audit(tx, {
        actorId: ctx.actor.id,
        action: 'file.slot.set',
        entity: kind === 'member' ? 'member' : 'money_account',
        entityId: owner.id,
        after: { slot, fileIds: ids },
      });
      return this.viewOf(tx, owner);
    });
  }

  private async resolve(tx: Tx, kind: OwnerKind, key: string): Promise<LinkOwner> {
    if (kind === 'member') {
      const id = UUID.test(key) ? await this.links.memberId(tx, key) : undefined;
      if (!id) throw notFound('Member not found.');
      return { kind: 'member', id };
    }
    const id = await this.links.moneyAccountId(tx, key);
    if (!id) throw notFound('Account not found.');
    return { kind: 'money_account', id };
  }

  private async viewOf(tx: Tx, owner: LinkOwner): Promise<OwnerFilesView> {
    const held = await this.links.ownerFiles(tx, owner);
    const byId = new Map<string, FileView>();
    for (const id of new Set(held.map((h) => h.fileId))) {
      const row = await this.catalog.file(tx, id);
      if (row) byId.set(id, toView(row));
    }
    return {
      slots: Object.entries(slotsOf(owner.kind === 'member' ? 'member' : 'money_account')).map(([key, spec]) => ({
        key,
        label: spec.label,
        multiple: spec.multiple,
        files: [...new Set(held.filter((h) => h.fieldKey === key).map((h) => h.fileId))].flatMap((id) => (byId.has(id) ? [byId.get(id)!] : [])),
      })),
    };
  }
}

/** The file ids of a request: a list of ids, one of them for a slot that holds one file. */
function idsOf(raw: unknown, multiple: boolean): string[] {
  if (!Array.isArray(raw) || raw.some((id) => typeof id !== 'string' || !UUID.test(id))) {
    throw validationFailed('fileIds must be a list of file ids.', [{ path: '/fileIds', message: 'A list of file ids.' }]);
  }
  const ids = [...new Set(raw as string[])];
  if (ids.length > MAX_FILES_PER_REQUEST) throw validationFailed(`A slot takes at most ${MAX_FILES_PER_REQUEST} files at once.`);
  if (!multiple && ids.length > 1) throw validationFailed('This slot holds one file.', [{ path: '/fileIds', message: 'One file.' }]);
  return ids;
}
