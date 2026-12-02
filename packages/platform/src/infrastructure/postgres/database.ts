import type { TransactionOptions } from '../../domain/ports/transaction.js';
import type { MigratorTarget, SqlExecutor } from '@onengo/kernel/db';

export type { TransactionOptions } from '../../domain/ports/transaction.js';
export type { MigratorTarget, SqlExecutor, SqlResult } from '@onengo/kernel/db';

export interface ExecOptions {
  /** Gives up on a lock the statement cannot get within this many milliseconds, instead of queueing for it. */
  lockTimeoutMs?: number;
}

export interface Database {
  /**
   * Runs `fn` in one transaction as the runtime role with `app.tenant_id` set,
   * so row-level security limits every statement to that tenant.
   */
  withTenant<T>(tenantId: string, fn: (tx: SqlExecutor) => Promise<T>, options?: TransactionOptions): Promise<T>;
  /** Owner-level transaction for migrations, provisioning, and base definitions. */
  asSystem<T>(fn: (tx: SqlExecutor) => Promise<T>, options?: TransactionOptions): Promise<T>;
  /**
   * Runs `fn` as one owner transaction, with its `asSystem` and `withTenant` statements inside it. All commit or none do.
   * For one request that changes several things for one organisation.
   */
  unit<T>(fn: () => Promise<T>): Promise<T>;
  /** One owner statement outside a transaction, as `create index concurrently` needs. */
  exec(sql: string, options?: ExecOptions): Promise<void>;
  close(): Promise<void>;
  /** Connection settings for Kysely's migrator. A joined transaction cannot migrate. */
  migratorTarget(): MigratorTarget;
}
