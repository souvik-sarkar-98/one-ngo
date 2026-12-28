import { describe, expect, it } from 'vitest';
import { ledgerAccountUrl, ledgerCsv, ledgerFileName, ledgerSubtitle, type LedgerAccountView } from '../../../../../../apps/onengo/web/src/app/core/money/general-ledger';

const view = (over: Partial<LedgerAccountView> = {}): LedgerAccountView => ({
  account: { code: 'BANK', name: 'Main bank', type: 'asset', active: true },
  from: '2026-04-01',
  to: '2026-04-30',
  offset: 0,
  limit: 2000,
  opening: '0.00',
  totalIn: '500.00',
  totalOut: '0.00',
  closing: '500.00',
  count: 1,
  lines: [
    {
      id: 'l1',
      entryId: 'e1',
      date: '2026-04-02',
      memo: 'Donation',
      debit: '500.00',
      credit: '0.00',
      balance: '500.00',
      kind: 'record',
      reversed: false,
      sourceRecordId: 'r1',
      sourceRecordType: 'donation',
      sourceRecordNumber: 'D-12',
      transferId: null,
      evidenceFileId: null,
    },
  ],
  ...over,
});

describe('general ledger', () => {
  it('asks for one account by code, with the days and the page when given', () => {
    expect(ledgerAccountUrl('BANK', {})).toBe('/api/ledger/accounts/BANK/statement');
    expect(ledgerAccountUrl('BANK', { from: '2026-04-01', to: '2026-04-30' }, 2000)).toBe('/api/ledger/accounts/BANK/statement?from=2026-04-01&to=2026-04-30&offset=2000');
  });

  it('names the kind of account and its code under the heading', () => {
    expect(ledgerSubtitle(view())).toBe('Assets · BANK');
  });

  it('exports the lines with raw decimals, under the account name and code', () => {
    const v = view();
    const rows = ledgerCsv(v, v.lines).replace(/^\uFEFF/, '').trim().split(/\r?\n/);
    expect(rows[0]).toBe('Main bank,BANK,2026-04-01 to 2026-04-30');
    expect(rows[2]).toBe(',Opening balance,,,,,0.00');
    expect(rows[3]).toBe('2026-04-02,Donation,From a record,D-12,500.00,0.00,500.00');
    expect(rows.at(-1)).toBe(',Closing balance,,,500.00,0.00,500.00');
    expect(ledgerFileName(v)).toBe('ledger-BANK-2026-04-01-to-2026-04-30.csv');
  });
});
