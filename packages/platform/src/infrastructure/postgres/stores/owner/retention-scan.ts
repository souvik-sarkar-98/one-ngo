import { sql } from 'kysely';
import type { Database } from '../../db.js';
import { typed } from '../../kysely.js';
import { allowLongRunning, LONG_RUNNING } from '../../long-running.js';
import type { RetentionScan } from '../../../../application/files/ports/retention-scan.js';

/** The owner-level retention capability. */
export function pgRetentionScan(db: Database): RetentionScan {
  return {
    async tenantsWithStaleUploads(unlinkedHours) {
      const rows = await db.asSystem(async (tx) => {
        const k = typed(tx);
        await allowLongRunning(k, LONG_RUNNING.retention);
        return k
          .selectFrom('file_object as f')
          .select('f.tenant_id')
          .distinct()
          .where('f.record_id', 'is', null)
          .where(sql<boolean>`not exists (select 1 from file_link l where l.file_id = f.id)`)
          .where('f.deleted_at', 'is', null)
          .where('f.created_at', '<', sql<Date>`now() - make_interval(hours => ${unlinkedHours})`)
          .where((eb) =>
            eb.not(
              eb.or([
                eb.exists(eb.selectFrom('tenant_asset as a').select(eb.lit(1).as('one')).whereRef('a.file_id', '=', 'f.id')),
                eb.exists(eb.selectFrom('receipt_issuer as ri').select(eb.lit(1).as('one')).whereRef('ri.logo_file_id', '=', 'f.id')),
                eb.exists(eb.selectFrom('receipt_issuer as ri').select(eb.lit(1).as('one')).whereRef('ri.signatory_file_id', '=', 'f.id')),
                eb.exists(eb.selectFrom('organisation_signatory as s').select(eb.lit(1).as('one')).whereRef('s.file_id', '=', 'f.id')),
                eb.exists(eb.selectFrom('receipt_signatory_file as rs').select(eb.lit(1).as('one')).whereRef('rs.file_id', '=', 'f.id')),
                eb.exists(eb.selectFrom('published_report_signatory as ps').select(eb.lit(1).as('one')).whereRef('ps.file_id', '=', 'f.id')),
              ]),
            ),
          )
          .execute();
      });
      return rows.map((r) => r.tenant_id);
    },
    async tenantsWithExpiredMigrations(days) {
      const rows = await db.asSystem((tx) =>
        typed(tx)
          .selectFrom('migration_profile as p')
          .select('p.tenant_id')
          .distinct()
          .where('p.purged_at', 'is', null)
          .where('p.status', 'in', ['done', 'failed'])
          .where('p.updated_at', '<', sql<Date>`now() - make_interval(days => ${days})`)
          .execute(),
      );
      return rows.map((r) => r.tenant_id);
    },
  };
}
