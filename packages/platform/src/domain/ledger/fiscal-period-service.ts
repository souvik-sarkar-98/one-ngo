import { notFound, ruleViolation, validationFailed } from '@onengo/kernel/errors';
import { demand } from '../permissions.js';
import type { TenantContext } from '../ports/tenant-context.js';
import type { TransactionManager, Tx } from '../ports/transaction.js';
import type { LedgerService } from './ledger-service.js';
import type { FiscalPeriodRow } from './ports/ledger-store.js';

/** Reading the years needs the trial balance permission; opening, closing and reopening them needs this one. */
export const FISCAL_PERIOD_MANAGE = 'ledger:periods:manage';

/**
 * Opening, closing and reopening financial years from the money page. The ledger does the work and writes the
 * audit trail; this adds who may do it, and the checks a person should see as a clear message.
 */
export class FiscalPeriodService {
  constructor(
    private readonly transactions: TransactionManager,
    private readonly ledger: LedgerService,
  ) {}

  /** Every financial year, latest first. */
  async list(ctx: TenantContext): Promise<FiscalPeriodRow[]> {
    demand(ctx.actor, 'ledger:read');
    return this.transactions.withTenant(ctx.tenantId, (tx) => this.ledger.fiscalPeriods(tx), { readOnly: true });
  }

  /** Opens a year that does not exist yet. The label must match the organisation's start month, such as `2026-27`. */
  async open(ctx: TenantContext, key: string): Promise<FiscalPeriodRow> {
    demand(ctx.actor, FISCAL_PERIOD_MANAGE);
    return this.transactions.withTenant(ctx.tenantId, async (tx) => {
      const existing = (await this.ledger.fiscalPeriods(tx)).find((p) => p.key === key);
      if (existing) throw ruleViolation(`Financial year ${key} is already ${existing.status}.`);
      await this.ledger.openFiscalYear(tx, ctx.actor, key);
      return this.byKey(tx, key);
    });
  }

  /** Closes an open year: postings dated in it are refused from then on. */
  async close(ctx: TenantContext, key: string): Promise<FiscalPeriodRow> {
    demand(ctx.actor, FISCAL_PERIOD_MANAGE);
    return this.transactions.withTenant(ctx.tenantId, async (tx) => {
      await this.ledger.closePeriod(tx, ctx.actor, key);
      return this.byKey(tx, key);
    });
  }

  /** Reopens a closed year. A reason is required and kept on the audit trail. */
  async reopen(ctx: TenantContext, key: string, reason: string): Promise<FiscalPeriodRow> {
    demand(ctx.actor, FISCAL_PERIOD_MANAGE);
    if (!reason?.trim()) throw validationFailed('Give a reason for reopening the year.');
    return this.transactions.withTenant(ctx.tenantId, async (tx) => {
      await this.ledger.reopenPeriod(tx, ctx.actor, key, reason);
      return this.byKey(tx, key);
    });
  }

  private async byKey(tx: Tx, key: string): Promise<FiscalPeriodRow> {
    const found = (await this.ledger.fiscalPeriods(tx)).find((p) => p.key === key);
    if (!found) throw notFound(`No financial year '${key}'.`);
    return found;
  }
}
