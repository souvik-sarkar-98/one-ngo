import { sql } from 'kysely';
import type { Database } from '../../db.js';
import { typed } from '../../kysely.js';
import { anyText } from '../../sql-fragments.js';
import { fieldExpr, sqlKey, typePredicate } from '../../query-compiler/index-expressions.js';
import type { ManagedIndexes } from '../../../../runtime/definitions/ports/managed-indexes.js';

const INDEX_DDL = /^(create (unique )?index |drop index )/;
/** How long index DDL waits for a lock: a plain drop queued behind a long transaction would stall every later write to record. */
const LOCK_TIMEOUT_MS = 5_000;
/**
 * A concurrent statement blocks no writes but waits for every older transaction in the database, so it gets
 * longer; still bounded, so a transaction left open does not hold a build and its connection for ever.
 */
const CONCURRENT_LOCK_TIMEOUT_MS = 60_000;

/**
 * The owner-level indexes capability. `isInvalid` and `canBuild` are PostgreSQL catalog checks, kept with the other
 * catalog checks in tenant-directory.ts (the file tests/support/platform/raw-sql-baseline.json names for them).
 */
export function pgManagedIndexes(db: Database, isInvalid: (name: string) => Promise<boolean>, canBuild: () => Promise<boolean>): ManagedIndexes {
  return {
    createStatement(ix, concurrently) {
      const how = concurrently ? 'concurrently ' : '';
      return `create index ${how}if not exists ${ix.name} on record (tenant_id, ${fieldExpr(ix.field, ix.cast)}) where ${typePredicate(ix.typeKey)}`;
    },
    assertKey(key) {
      sqlKey(key);
    },
    async markNeeded(rows) {
      await db.asSystem(async (tx) => {
        for (const row of rows) {
          await typed(tx)
            .insertInto('managed_index')
            .values(row)
            .onConflict((oc) => oc.column('name').doUpdateSet({ last_needed_at: sql<Date>`now()` }))
            .execute();
        }
      });
    },
    states(names) {
      return db.asSystem((tx) =>
        typed(tx)
          .selectFrom('managed_index as m')
          .select([
            'm.name',
            'm.status',
            sql<boolean>`exists (select 1 from pg_indexes i where i.indexname = m.name and i.schemaname = current_schema())`.as('present'),
          ])
          .where('m.name', '=', anyText(names))
          .execute(),
      );
    },
    registered() {
      return db.asSystem((tx) =>
        typed(tx)
          .selectFrom('managed_index as m')
          .select([
            'm.name',
            'm.type_key',
            'm.field',
            'm.cast_as',
            'm.kind',
            'm.status',
            sql<boolean>`exists (select 1 from pg_indexes i where i.indexname = m.name and i.schemaname = current_schema())`.as('present'),
          ])
          .orderBy('m.name')
          .execute(),
      );
    },
    canBuild,
    async markReady(name) {
      await db.asSystem((tx) => typed(tx).updateTable('managed_index').set({ status: 'ready', error: null }).where('name', '=', name).execute());
    },
    async markFailed(name, error) {
      await db.asSystem((tx) => typed(tx).updateTable('managed_index').set({ status: 'failed', error }).where('name', '=', name).execute());
    },
    async unneededFor(days) {
      const rows = await db.asSystem((tx) =>
        typed(tx)
          .selectFrom('managed_index')
          .select('name')
          .where('last_needed_at', '<', sql<Date>`now() - make_interval(days => ${days})`)
          .execute(),
      );
      return rows.map((r) => r.name);
    },
    async forget(name) {
      await db.asSystem((tx) => typed(tx).deleteFrom('managed_index').where('name', '=', name).execute());
    },
    async readyAmong(names) {
      const rows = await db.asSystem((tx) =>
        typed(tx)
          .selectFrom('managed_index')
          .select('name')
          .where('status', '=', 'ready')
          .where('name', '=', anyText(names))
          .execute(),
      );
      return rows.map((r) => r.name);
    },
    async uniqueField(name) {
      const row = await db.asSystem((tx) =>
        typed(tx).selectFrom('managed_index').select('field').where('name', '=', name).where('kind', '=', 'unique').executeTakeFirst(),
      );
      return row?.field;
    },
    isInvalid,
    async runDdl(statement) {
      if (!INDEX_DDL.test(statement)) throw new Error('Only managed index statements run here.');
      try {
        await db.exec(statement, { lockTimeoutMs: / concurrently /.test(statement) ? CONCURRENT_LOCK_TIMEOUT_MS : LOCK_TIMEOUT_MS });
      } catch (error) {
        // A serving login owns nothing, so it cannot create or drop an index itself. The owner's function drops
        // one for it (011_managed_index_tenant_safety.sql), but never builds: it could only build plainly.
        if (!/must be owner|permission denied/i.test(error instanceof Error ? error.message : '')) throw error;
        if (!statement.startsWith('drop index ')) {
          throw new Error('A managed index is built concurrently, which needs the owner role; this login owns nothing.', { cause: error });
        }
        await db.asSystem(async (tx) => {
          await sql.raw(`set local lock_timeout = ${LOCK_TIMEOUT_MS}`).execute(typed(tx));
          await sql`select app_managed_index_ddl(${statement})`.execute(typed(tx));
        });
      }
    },
  };
}
