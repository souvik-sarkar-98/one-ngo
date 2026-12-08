import type { Tx } from '../../../domain/ports/transaction.js';
import type { FileLinkRef, LinkKind } from '../../../domain/files/link-access.js';

export type { FileLinkRef, LinkKind } from '../../../domain/files/link-access.js';

/** The owner a file is linked to: a record, a login account (its user id), a money account (its id), or a transfer (its id). */
export interface LinkOwner {
  kind: LinkKind;
  id: string;
}

/** A file held in one field or slot of an owner. */
export interface OwnerSlotFile {
  fileId: string;
  fieldKey: string;
}

/**
 * Links between stored files and their owners, in the open transaction. A file may have many links. The links
 * of records made before `file_link` also count, from the legacy columns on `file_object`.
 */
export interface FileLinks {
  /** Every link of each file, once each; a file with none is absent from the map. */
  linksOf(tx: Tx, fileIds: string[]): Promise<Map<string, FileLinkRef[]>>;
  /** The files an owner holds, by field or slot. */
  ownerFiles(tx: Tx, owner: LinkOwner): Promise<OwnerSlotFile[]>;
  /** Links the files to one field or slot of the owner. A file already there stays. */
  link(tx: Tx, owner: LinkOwner, fieldKey: string, fileIds: string[], actorId: string): Promise<void>;
  /** Unlinks the owner's files in these fields that are not among `keep`; returns the ids that lost a link. */
  unlink(tx: Tx, owner: LinkOwner, fieldKeys: string[], keep: string[]): Promise<string[]>;
  /** The user id of a login account in this organisation, or undefined. */
  memberId(tx: Tx, userId: string): Promise<string | undefined>;
  /** The id of a money account by its key, or undefined. */
  moneyAccountId(tx: Tx, key: string): Promise<string | undefined>;
}
