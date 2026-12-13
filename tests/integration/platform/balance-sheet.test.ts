import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fiscalYearBounds } from '../../../packages/platform/src/shared/finance/fiscal-year.js';
import { asTx } from '../../../packages/platform/src/infrastructure/postgres/tx.js';
import { admin, createWorld, currentFiscalYear, expectCode, type TestWorld } from '../../support/platform/helpers.js';

/**
 * The statutory books reports, from the ledger: the balance sheet (assets equal opening funds plus the
 * accumulated surplus, as on a date) and income and expenditure (what moved in a period).
 */

let w: TestWorld;

const YEAR = currentFiscalYear();
const START = fiscalYearBounds(YEAR).startsOn;
const day = (n: number) => {
  const d = new Date(`${START}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const post = (date: string, lines: { accountCode: string; debit?: number; credit?: number }[]) =>
  w.platform.db.withTenant(w.ngoA, (tx) => w.platform.ledger.post(asTx(tx), admin, { date, memo: 'Balance sheet test', lines }));

beforeAll(async () => {
  w = await createWorld({ donations: false });
  const ctx = w.as(w.ngoA, admin);
  // Dependencies first: members, donations, earnings and expenses set up the accounts the report reads.
  for (const key of ['members', 'donations', 'earnings', 'expenses', 'statutory-books']) {
    await w.platform.definitions.enableModule(ctx, (await w.platform.publishShippedModule(key)).manifest);
  }
  await w.platform.db.withTenant(w.ngoA, (tx) => w.platform.ledger.openFiscalYear(asTx(tx), admin, YEAR));
  await post(day(0), [{ accountCode: 'BANK', debit: 1000 }, { accountCode: 'OPENING_FUNDS', credit: 1000 }]);
  await post(day(5), [{ accountCode: 'BANK', debit: 500 }, { accountCode: 'DONATION_INCOME', credit: 500 }]);
  await post(day(10), [{ accountCode: 'EXP_ADMIN', debit: 200 }, { accountCode: 'BANK', credit: 200 }]);
  await post(day(15), [{ accountCode: 'CASH', debit: 50 }, { accountCode: 'DONATION_INCOME', credit: 50 }]);
});
afterAll(() => w.close());

describe('the balance sheet report', () => {
  it('lists assets, funds and the surplus, and the difference is nil', async () => {
    const page = await w.platform.reports.preview(w.as(w.ngoA, admin), 'balanceSheet', { asOf: day(20) });
    expect(page.format).toBe('pdf');
    const c = page.model.calculations as Record<string, number>;
    // Bank 1000 + 500 - 200 = 1300; cash 50; assets 1350.
    expect(c.totalAssets).toBe(1350);
    // Opening funds 1000; surplus 500 + 50 - 200 = 350; total funds 1350.
    expect(c.openingFunds).toBe(1000);
    expect(c.surplus).toBe(350);
    expect(c.totalFunds).toBe(1350);
    expect(c.difference).toBe(0);
  });

  it('is as on the date asked, so an earlier date leaves out later postings', async () => {
    const page = await w.platform.reports.preview(w.as(w.ngoA, admin), 'balanceSheet', { asOf: day(6) });
    const c = page.model.calculations as Record<string, number>;
    expect(c.totalAssets).toBe(1500);
    expect(c.surplus).toBe(500);
    expect(c.difference).toBe(0);
  });
});

describe('the income and expenditure report', () => {
  it('shows what moved in the period, and the surplus for it', async () => {
    // Day 6 to day 20: the 50.00 cash donation (day 15) and the 200.00 admin expense (day 10).
    const page = await w.platform.reports.preview(w.as(w.ngoA, admin), 'incomeExpenditure', { from: day(6), to: day(20) });
    expect(page.format).toBe('pdf');
    const c = page.model.calculations as Record<string, number>;
    expect(c.totalIncome).toBe(50);
    expect(c.totalSpending).toBe(200);
    expect(c.surplus).toBe(-150);
  });

  it('covers the whole ledger from the first day, so its surplus matches the balance sheet', async () => {
    const page = await w.platform.reports.preview(w.as(w.ngoA, admin), 'incomeExpenditure', { from: day(0), to: day(20) });
    const c = page.model.calculations as Record<string, number>;
    expect(c.totalIncome).toBe(550);
    expect(c.surplus).toBe(350);
  });

  it('refuses a period that starts after it ends', async () => {
    await expectCode(w.platform.reports.preview(w.as(w.ngoA, admin), 'incomeExpenditure', { from: day(20), to: day(6) }), 'validation_failed');
  });
});
