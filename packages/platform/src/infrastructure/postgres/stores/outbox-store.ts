import { sql } from 'kysely';
import type { ClaimedEvent, OutboxStore } from '../../outbox/ports/outbox-store.js';
import type { Database, SqlExecutor } from '../db.js';
import { typed } from '../kysely.js';

const LEASE_END = sql<Date>`now() + interval '5 minutes'`;

async function recordDone(tx: SqlExecutor, eventId: string, name: string): Promise<void> {
  await typed(tx)
    .updateTable('outbox_event')
    .set({ done_handlers: sql<string[]>`array_append(done_handlers, ${name})` })
    .where('id', '=', eventId)
    .where(sql<boolean>`not (${name} = any(done_handlers))`)
    .execute();
}

/** The outbox table in PostgreSQL: the statements of the outbox dispatcher, so the dispatcher itself holds none. */
export class PostgresOutboxStore implements OutboxStore {
  constructor(private readonly db: Database) {}

  async claim(n: number): Promise<ClaimedEvent[]> {
    const rows = await this.db.asSystem((tx) =>
      typed(tx)
        .updateTable('outbox_event')
        .set((eb) => ({
          status: 'processing',
          attempts: eb('attempts', '+', eb.lit(1)),
          locked_until: LEASE_END,
        }))
        .where('id', 'in', (eb) =>
          eb
            .selectFrom('outbox_event')
            .select('id')
            .where((w) =>
              w.or([
                w.and([w('status', '=', 'pending'), w('available_at', '<=', sql<Date>`now()`)]),
                w.and([w('status', '=', 'processing'), w('locked_until', '<', sql<Date>`now()`)]),
              ]),
            )
            .orderBy('created_at')
            .limit(n)
            .forUpdate()
            .skipLocked(),
        )
        .returning(['id', 'tenant_id', 'type', 'payload', 'attempts', 'done_handlers'])
        .execute(),
    );
    return rows.map((r) => ({
      id: r.id,
      tenantId: r.tenant_id,
      type: r.type,
      payload: r.payload,
      attempts: r.attempts,
      doneHandlers: r.done_handlers,
    }));
  }

  async markDone(eventId: string, attempts: number): Promise<void> {
    await this.db.asSystem((tx) =>
      typed(tx)
        .updateTable('outbox_event')
        .set({ status: 'done', processed_at: sql<Date>`now()`, locked_until: null })
        .where('id', '=', eventId)
        .where('attempts', '=', attempts)
        .execute(),
    );
  }

  async markFailed(eventId: string, attempts: number, final: boolean, message: string): Promise<void> {
    await this.db.asSystem((tx) =>
      typed(tx)
        .updateTable('outbox_event')
        .set({
          status: final ? 'failed' : 'pending',
          last_error: message,
          locked_until: null,
          available_at: sql<Date>`now() + make_interval(mins => ${2 ** attempts})`,
        })
        .where('id', '=', eventId)
        .where('attempts', '=', attempts)
        .execute(),
    );
  }

  async renew(eventId: string, attempts: number): Promise<boolean> {
    const rows = await this.db.asSystem((tx) =>
      typed(tx)
        .updateTable('outbox_event')
        .set({ locked_until: LEASE_END })
        .where('id', '=', eventId)
        .where('status', '=', 'processing')
        .where('attempts', '=', attempts)
        .returning('id')
        .execute(),
    );
    return rows.length > 0;
  }

  recordDone(tx: SqlExecutor, eventId: string, name: string): Promise<void> {
    return recordDone(tx, eventId, name);
  }

  recordDoneNow(eventId: string, name: string): Promise<void> {
    return this.db.asSystem((tx) => recordDone(tx, eventId, name));
  }

  /** The organisation's events for Administration, newest first, without payloads. Runs in the organisation's own transaction, so row security applies. */
  list(tenantId: string, filter: { status?: string[]; limit: number; offset: number }): Promise<{ rows: OutboxEventListRow[]; total: number }> {
    return this.db.withTenant(tenantId, async (tx) => {
      const matching = () =>
        typed(tx)
          .selectFrom('outbox_event')
          .$if(!!filter.status?.length, (q) => q.where('status', 'in', filter.status!));
      const rows = await matching()
        .select(['id', 'type', 'status', 'attempts', 'last_error', 'created_at', 'available_at', 'processed_at'])
        .orderBy('created_at', 'desc')
        .orderBy('id')
        .limit(filter.limit)
        .offset(filter.offset)
        .execute();
      const count = await matching()
        .select((eb) => eb.cast<number>(eb.fn.countAll(), 'integer').as('n'))
        .executeTakeFirst();
      return {
        rows: rows.map((r) => ({
          id: r.id,
          type: r.type,
          status: r.status as OutboxEventListRow['status'],
          attempts: r.attempts,
          lastError: r.last_error,
          createdAt: r.created_at,
          availableAt: r.available_at,
          processedAt: r.processed_at,
        })),
        total: Number(count?.n ?? 0),
      };
    });
  }
}

interface OutboxEventListRow {
  id: string;
  type: string;
  status: 'pending' | 'processing' | 'done' | 'failed';
  attempts: number;
  lastError: string | null;
  createdAt: Date;
  availableAt: Date;
  processedAt: Date | null;
}
