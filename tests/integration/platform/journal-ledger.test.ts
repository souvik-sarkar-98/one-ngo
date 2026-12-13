import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '@onengo/server/http/server.js';
import { fiscalYearBounds } from '../../../packages/platform/src/shared/finance/fiscal-year.js';
import { asTx } from '../../../packages/platform/src/infrastructure/postgres/tx.js';
import type { Actor } from '../../../packages/platform/src/infrastructure/postgres/db.js';
import { admin, createWorld, currentFiscalYear, expectCode, type TestWorld } from '../../support/platform/helpers.js';

/**
 * The journal (entries with their lines, a page at a time) and the general ledger (one account's entries with a
 * running balance), both for a range of dates within the current financial year.
 */

let w: TestWorld;

const YEAR = currentFiscalYear();
const START = fiscalYearBounds(YEAR).startsOn;
const day = (n: number) => {
  const d = new Date(`${START}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const accountant: Actor = { id: 'accountant-1', roles: ['accountant'], permissions: ['ledger:read'] };
const reader: Actor = { id: 'reader-1', roles: ['reader'], permissions: ['money:accounts:read'] };
const as = (who: Actor) => w.as(w.ngoA, who);

const post = (date: string, memo: string, lines: { accountCode: string; debit?: number; credit?: number }[]) =>
  w.platform.db.withTenant(w.ngoA, (tx) => w.platform.ledger.post(asTx(tx), admin, { date, memo, lines }));

let slipId = '';

beforeAll(async () => {
  w = await createWorld();
  await post(day(0), 'Opening funds', [{ accountCode: 'BANK', debit: 1000 }, { accountCode: 'OPENING_FUNDS', credit: 1000 }]);
  await post(day(5), 'Donation', [{ accountCode: 'BANK', debit: 500 }, { accountCode: 'DONATION_INCOME', credit: 500 }]);
  slipId = await post(day(10), 'Cash slip', [{ accountCode: 'CASH', debit: 50 }, { accountCode: 'DONATION_INCOME', credit: 50 }]);
  await w.platform.db.withTenant(w.ngoA, (tx) => w.platform.ledger.reverse(asTx(tx), admin, slipId, day(12), 'wrong slip'));
});
afterAll(() => w.close());

describe('the journal', () => {
  it('lists every entry in the range, oldest first, with its lines and totals', async () => {
    const j = await w.platform.moneyAccounts.journal(as(accountant), { from: day(0), to: day(20) });
    expect(j).toMatchObject({ from: day(0), to: day(20), count: 4, offset: 0 });
    const [first, second] = j.entries;
    expect(first).toMatchObject({ date: day(0), memo: 'Opening funds', total: '1000.00', reversed: false, reverses: false });
    expect(first!.lines.map((l) => [l.code, l.debit, l.credit])).toEqual([
      ['BANK', '1000.00', '0.00'],
      ['OPENING_FUNDS', '0.00', '1000.00'],
    ]);
    expect(second).toMatchObject({ date: day(5), memo: 'Donation', total: '500.00' });
  });

  it('marks the undone entry as reversed and the reversal as one', async () => {
    const j = await w.platform.moneyAccounts.journal(as(accountant), { from: day(10), to: day(12) });
    expect(j.entries.map((e) => [e.memo, e.reversed, e.reverses])).toEqual([
      ['Cash slip', true, false],
      [expect.stringContaining('Reversal: wrong slip'), false, true],
    ]);
  });

  it('pages entries, and counts every entry in the range on each page', async () => {
    const first = await w.platform.moneyAccounts.journal(as(accountant), { from: day(0), to: day(20), limit: 2 });
    const next = await w.platform.moneyAccounts.journal(as(accountant), { from: day(0), to: day(20), limit: 2, offset: 2 });
    expect(first.entries).toHaveLength(2);
    expect(next.entries).toHaveLength(2);
    expect(first.count).toBe(4);
    expect(next.entries.map((e) => e.date)).toEqual([day(10), day(12)]);
  });

  it('is kept to those with the ledger permission', async () => {
    await expectCode(w.platform.moneyAccounts.journal(as(reader)), 'forbidden');
  });
});

describe('the general ledger for one account', () => {
  it('lists the account with a running balance and the totals of the range', async () => {
    const bank = await w.platform.moneyAccounts.ledgerAccount(as(accountant), 'BANK', { from: day(0), to: day(20) });
    expect(bank.account).toEqual({ code: 'BANK', name: 'Bank account', type: 'asset', active: true });
    expect(bank).toMatchObject({ opening: '0.00', totalIn: '1500.00', totalOut: '0.00', closing: '1500.00', count: 2 });
    expect(bank.lines.map((l) => [l.date, l.debit, l.balance])).toEqual([
      [day(0), '1000.00', '1000.00'],
      [day(5), '500.00', '1500.00'],
    ]);
  });

  it('opens with the balance before the range and shows a reversal as money out', async () => {
    const cash = await w.platform.moneyAccounts.ledgerAccount(as(accountant), 'CASH', { from: day(0), to: day(20) });
    expect(cash).toMatchObject({ opening: '0.00', totalIn: '50.00', totalOut: '50.00', closing: '0.00', count: 2 });
    expect(cash.lines.map((l) => [l.kind, l.credit, l.balance, l.reversed])).toEqual([
      ['manual', '0.00', '50.00', true],
      ['reversal', '50.00', '0.00', false],
    ]);
    const later = await w.platform.moneyAccounts.ledgerAccount(as(accountant), 'CASH', { from: day(11), to: day(20) });
    expect(later).toMatchObject({ opening: '50.00', totalIn: '0.00', totalOut: '50.00', closing: '0.00' });
  });

  it('reaches any ledger account, not only the money accounts', async () => {
    const income = await w.platform.moneyAccounts.ledgerAccount(as(accountant), 'DONATION_INCOME', { from: day(0), to: day(20) });
    expect(income.account).toMatchObject({ code: 'DONATION_INCOME', type: 'income' });
    // Income is a credit balance: 550.00 credited, and the reversal debits 50.00, so the net is 500.00 credit (shown as -500.00).
    expect(income.closing).toBe('-500.00');
  });

  it('refuses an account that does not exist and a range that is backwards', async () => {
    await expectCode(w.platform.moneyAccounts.ledgerAccount(as(accountant), 'NO_SUCH', { from: day(0), to: day(20) }), 'not_found');
    await expectCode(w.platform.moneyAccounts.ledgerAccount(as(accountant), 'BANK', { from: day(20), to: day(0) }), 'validation_failed');
    await expectCode(w.platform.moneyAccounts.journal(as(accountant), { from: day(20), to: day(0) }), 'validation_failed');
  });

  it('is kept to those with the ledger permission, over HTTP too', async () => {
    await expectCode(w.platform.moneyAccounts.ledgerAccount(as(reader), 'BANK'), 'forbidden');
    const app = buildServer(w.platform, { devAuth: true });
    const get = (url: string, actor: Actor) => app.inject({ method: 'GET', url, headers: { 'x-dev-tenant': w.ngoA, 'x-dev-actor': JSON.stringify(actor) } });

    const journal = await get(`/api/ledger/journal?from=${day(0)}&to=${day(20)}&limit=1`, accountant);
    expect(journal.statusCode).toBe(200);
    expect(journal.json()).toMatchObject({ count: 4 });
    expect(journal.json().entries).toHaveLength(1);
    expect((await get('/api/ledger/journal', reader)).statusCode).toBe(403);

    const bank = await get(`/api/ledger/accounts/BANK/statement?from=${day(0)}&to=${day(20)}`, accountant);
    expect(bank.statusCode).toBe(200);
    expect(bank.json()).toMatchObject({ account: { code: 'BANK' }, closing: '1500.00' });
    expect((await get('/api/ledger/accounts/NO_SUCH/statement', accountant)).statusCode).toBe(404);
    expect((await get('/api/ledger/accounts/BANK/statement', reader)).statusCode).toBe(403);
    await app.close();
  });
});
