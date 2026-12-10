import { sql } from 'kysely';
import type { Tx } from '../../../domain/ports/transaction.js';
import type { FileLinkRef, FileLinks, LinkKind, LinkOwner, OwnerSlotFile } from '../../../application/files/ports/file-links.js';
import { pg } from '../tx.js';

const APP_TENANT = sql<string>`app_tenant()`;

/** The column of `file_link` that holds each kind of owner. Constants only: never user input. */
const OWNER_COLUMN: Record<LinkKind, string> = { record: 'record_id', member: 'member_user_id', money_account: 'money_account_id', transfer: 'transfer_id' };

/**
 * Every link of each file: its rows in `file_link`, and a record link still held in the legacy columns of
 * `file_object`. A link present in both is reported once.
 */
export async function linksOfFiles(tx: Tx, fileIds: string[]): Promise<Map<string, FileLinkRef[]>> {
  const out = new Map<string, FileLinkRef[]>();
  if (!fileIds.length) return out;
  const { rows } = await sql<{ file_id: string; kind: LinkKind; owner_id: string; field_key: string }>`
    select l.file_id, l.kind, l.owner_id, l.field_key
      from (
        select f.id as file_id, 'record' as kind, f.record_id::text as owner_id, f.field_key
          from file_object f
         where f.tenant_id = ${APP_TENANT} and f.id = any(${fileIds}::uuid[])
           and f.record_id is not null and f.field_key is not null and f.deleted_at is null
        union
        select l.file_id,
               case when l.record_id is not null then 'record' when l.member_user_id is not null then 'member' when l.money_account_id is not null then 'money_account' else 'transfer' end,
               coalesce(l.record_id, l.member_user_id, l.money_account_id, l.transfer_id)::text,
               l.field_key
          from file_link l
         where l.tenant_id = ${APP_TENANT} and l.file_id = any(${fileIds}::uuid[])
      ) l`.execute(pg(tx));
  for (const r of rows) {
    const list = out.get(r.file_id) ?? [];
    list.push({ kind: r.kind, ownerId: r.owner_id, fieldKey: r.field_key });
    out.set(r.file_id, list);
  }
  return out;
}

/** Links each file to one field or slot of the owner. A link that already exists is left as it is. */
export async function linkFilesTo(tx: Tx, owner: LinkOwner, fieldKey: string, fileIds: string[], actorId: string): Promise<void> {
  if (!fileIds.length) return;
  const column = sql.raw(OWNER_COLUMN[owner.kind]);
  await sql`
    insert into file_link (tenant_id, file_id, ${column}, field_key, created_by)
    select ${APP_TENANT}, f, ${owner.id}::uuid, ${fieldKey}, ${actorId}
      from unnest(${fileIds}::uuid[]) as f
    on conflict on constraint file_link_unique do nothing`.execute(pg(tx));
}

/**
 * Removes the owner's links in these fields, except to the files in `keep`. For a record the legacy columns
 * are cleared too. Returns the ids of the files that lost a link.
 */
export async function unlinkFilesFrom(tx: Tx, owner: LinkOwner, fieldKeys: string[], keep: string[]): Promise<string[]> {
  if (!fieldKeys.length) return [];
  const column = sql.raw(OWNER_COLUMN[owner.kind]);
  const removed = await sql<{ file_id: string }>`
    delete from file_link
     where tenant_id = ${APP_TENANT} and ${column} = ${owner.id}::uuid
       and field_key = any(${fieldKeys}::text[]) and not (file_id = any(${keep}::uuid[]))
    returning file_id`.execute(pg(tx));
  const ids = removed.rows.map((r) => r.file_id);
  if (owner.kind === 'record') {
    const legacy = await sql<{ id: string }>`
      update file_object set record_id = null, field_key = null
       where tenant_id = ${APP_TENANT} and record_id = ${owner.id}::uuid and deleted_at is null
         and field_key = any(${fieldKeys}::text[]) and not (id = any(${keep}::uuid[]))
      returning id`.execute(pg(tx));
    ids.push(...legacy.rows.map((r) => r.id));
  }
  return ids;
}

/** A class wrapper over the helpers, the port the file service and owners use. */
export class PgFileLinks implements FileLinks {
  linksOf(tx: Tx, fileIds: string[]) {
    return linksOfFiles(tx, fileIds);
  }

  async ownerFiles(tx: Tx, owner: LinkOwner): Promise<OwnerSlotFile[]> {
    const column = sql.raw(OWNER_COLUMN[owner.kind]);
    const { rows } = await sql<{ file_id: string; field_key: string }>`
      select file_id, field_key from file_link
       where tenant_id = ${APP_TENANT} and ${column} = ${owner.id}::uuid
       order by field_key, created_at`.execute(pg(tx));
    const legacy =
      owner.kind === 'record'
        ? (
            await sql<{ file_id: string; field_key: string }>`
              select id as file_id, field_key from file_object
               where tenant_id = ${APP_TENANT} and record_id = ${owner.id}::uuid and deleted_at is null and field_key is not null`.execute(pg(tx))
          ).rows
        : [];
    return [...rows, ...legacy].map((r) => ({ fileId: r.file_id, fieldKey: r.field_key }));
  }

  link(tx: Tx, owner: LinkOwner, fieldKey: string, fileIds: string[], actorId: string) {
    return linkFilesTo(tx, owner, fieldKey, fileIds, actorId);
  }

  unlink(tx: Tx, owner: LinkOwner, fieldKeys: string[], keep: string[]) {
    return unlinkFilesFrom(tx, owner, fieldKeys, keep);
  }

  async memberId(tx: Tx, userId: string): Promise<string | undefined> {
    const row = await sql<{ user_id: string }>`
      select user_id from tenant_member where tenant_id = ${APP_TENANT} and user_id = ${userId}::uuid`.execute(pg(tx));
    return row.rows[0]?.user_id;
  }

  async moneyAccountId(tx: Tx, key: string): Promise<string | undefined> {
    const row = await sql<{ id: string }>`
      select id from money_account where tenant_id = ${APP_TENANT} and key = ${key}`.execute(pg(tx));
    return row.rows[0]?.id;
  }
}
