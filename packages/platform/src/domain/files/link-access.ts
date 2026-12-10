import type { Actor } from '../../shared/actor.js';
import { can } from '../permissions.js';

/** The kinds of thing a stored file can be linked to. */
export type LinkKind = 'record' | 'member' | 'money_account' | 'transfer';

/** One link of a file: the owner (a record id, a login account's user id, a money account's id, or a transfer's id) and the field or slot it fills. */
export interface FileLinkRef {
  kind: LinkKind;
  ownerId: string;
  fieldKey: string;
}

/**
 * Whether `actor` may read a file through one link. A record link is decided by `recordFieldReadable`, which
 * applies the record's visibility, sensitive fields and read permission. A login account's files are read by
 * that person and by anyone who may see the people directory; a money account's and a transfer's by anyone who may
 * read accounts.
 */
export async function linkReadable(
  actor: Actor,
  link: FileLinkRef,
  recordFieldReadable: (recordId: string, fieldKey: string) => Promise<boolean>,
): Promise<boolean> {
  switch (link.kind) {
    case 'record':
      return recordFieldReadable(link.ownerId, link.fieldKey);
    case 'member':
      return link.ownerId === actor.id || can(actor, 'people:read');
    case 'money_account':
    case 'transfer':
      return can(actor, 'money:accounts:read');
  }
}

/** Whether any of the links lets `actor` read the file. */
export async function anyLinkReadable(
  actor: Actor,
  links: readonly FileLinkRef[],
  recordFieldReadable: (recordId: string, fieldKey: string) => Promise<boolean>,
): Promise<boolean> {
  for (const link of links) if (await linkReadable(actor, link, recordFieldReadable)) return true;
  return false;
}
