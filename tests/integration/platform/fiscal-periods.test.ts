import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fiscalYearBounds, fiscalYearKey } from '../../../packages/platform/src/shared/finance/fiscal-year.js';
import { asTx } from '../../../packages/platform/src/infrastructure/postgres/tx.js';
import type { Actor } from '../../../packages/platform/src/infrastructure/postgres/db.js';
import { admin, createWorld, currentFiscalYear, expectCode, type TestWorld } from '../../support/platform/helpers.js';

/** Opening, closing and reopening financial years: who may, what the ledger refuses, and what is shown. */

let w: TestWorld;

const YEAR = currentFiscalYear();
const START = fiscalYearBounds(YEAR).startsOn;
/** The year before the current one, which the tests open, close and reopen. */
const PREVIOUS = fiscalYearKey(new Date(Date.parse(`${START}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10));
const PREVIOUS_DAY = fiscalYearBounds(PREVIOUS).startsOn;

const reader: Actor = { id: 'reader-1', roles: ['reader'], permissions: ['ledger:read'] };
const as = (who: Actor = admin) => w.as(w.ngoA, who);
const messageOf = (e: Error) => e.message;

beforeAll(async () => {
  w = await createWorld();
});
afterAll(() => w.close());

describe('financial years', () => {
  it('lists the years to anyone who reads the trial balance, latest first', async () => {
    const years = await w.platform.fiscalPeriods.list(as(reader));
    expect(years[0]).toMatchObject({ key: YEAR, status: 'open' });
    expect(years.map((y) => y.key)).toEqual([...years.map((y) => y.key)].sort().reverse());
  });

  it('refuses opening, closing and reopening to someone who only reads the ledger', async () => {
    expect(await expectCode(w.platform.fiscalPeriods.open(as(reader), PREVIOUS), 'forbidden')).toBeDefined();
    expect(await expectCode(w.platform.fiscalPeriods.close(as(reader), YEAR), 'forbidden')).toBeDefined();
    expect(await expectCode(w.platform.fiscalPeriods.reopen(as(reader), YEAR, 'no'), 'forbidden')).toBeDefined();
  });

  it('opens a year, and refuses one that is already there or does not match the start month', async () => {
    expect(await w.platform.fiscalPeriods.open(as(), PREVIOUS)).toMatchObject({ key: PREVIOUS, startsOn: PREVIOUS_DAY, status: 'open' });
    const again = await expectCode(w.platform.fiscalPeriods.open(as(), PREVIOUS), 'rule_violation');
    expect(messageOf(again)).toBe(`Financial year ${PREVIOUS} is already open.`);
    await expectCode(w.platform.fiscalPeriods.open(as(), 'nonsense'), 'validation_failed');
  });

  it('closes a year, after which postings dated in it are refused', async () => {
    expect(await w.platform.fiscalPeriods.close(as(), PREVIOUS)).toMatchObject({ key: PREVIOUS, status: 'closed' });
    const refused = await expectCode(
      w.platform.db.withTenant(w.ngoA, (tx) =>
        w.platform.ledger.post(asTx(tx), admin, {
          date: PREVIOUS_DAY,
          memo: 'Late gift',
          lines: [
            { accountCode: 'BANK', debit: 10 },
            { accountCode: 'DONATION_INCOME', credit: 10 },
          ],
        }),
      ),
      'rule_violation',
    );
    expect(messageOf(refused)).toBe(`Financial year ${PREVIOUS} is closed.`);
    const twice = await expectCode(w.platform.fiscalPeriods.close(as(), PREVIOUS), 'not_found');
    expect(messageOf(twice)).toBe(`No open period '${PREVIOUS}'.`);
  });

  it('needs a reason to reopen, then reopens the year', async () => {
    await expectCode(w.platform.fiscalPeriods.reopen(as(), PREVIOUS, '   '), 'validation_failed');
    expect(await w.platform.fiscalPeriods.reopen(as(), PREVIOUS, ' late gift ')).toMatchObject({ key: PREVIOUS, status: 'open' });
    await expectCode(w.platform.fiscalPeriods.reopen(as(), YEAR, 'not closed'), 'not_found');
  });

  it('reports a year that does not exist as not found', async () => {
    await expectCode(w.platform.fiscalPeriods.close(as(), '1999-00'), 'not_found');
  });
});
