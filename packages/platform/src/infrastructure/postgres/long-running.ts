import { sql } from 'kysely';
import type { TypedDb } from './kysely.js';

/**
 * Limits for one transaction of system work, in milliseconds. The serving logins default to a 30 s statement and
 * 60 s idle in transaction (utilities/access/); `idleMs` left out keeps the login's own.
 */
export interface LongRunningLimits {
  statementMs: number;
  idleMs?: number;
}

/** The work allowed past the serving logins' limits, and how far. */
export const LONG_RUNNING = {
  /** One organisation's export: a single snapshot, paged, held open while every line is written out. */
  export: { statementMs: 600_000, idleMs: 600_000 },
  /** An erasure: every copy of the subject's data and its audit history, rewritten in one transaction. */
  erasure: { statementMs: 600_000 },
  /** One retention or audit-archive batch (up to 5000 rows found by age), or the scan for stale uploads: each can scan a large table. */
  retention: { statementMs: 300_000 },
  /** A migration's purge or books: its attachments, failed rows and opening balances, in one transaction. */
  migration: { statementMs: 300_000 },
} as const satisfies Record<string, LongRunningLimits>;

/** Raises the limits for the rest of the open transaction only; they return to the login's at commit or rollback. */
export async function allowLongRunning(k: TypedDb, { statementMs, idleMs }: LongRunningLimits): Promise<void> {
  const ms = (n: number) => {
    if (!Number.isInteger(n) || n < 1) throw new Error('Invalid time limit.');
    return String(n);
  };
  await sql`select set_config('statement_timeout', ${ms(statementMs)}, true)`.execute(k);
  if (idleMs !== undefined) await sql`select set_config('idle_in_transaction_session_timeout', ${ms(idleMs)}, true)`.execute(k);
}
