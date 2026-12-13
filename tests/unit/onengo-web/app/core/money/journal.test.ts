import { describe, expect, it } from 'vitest';
import { formatMoney } from '../../../../../../apps/onengo/web/src/app/core/i18n/i18n';
import { journalCsv, journalEntryRow, journalFileName, journalUrl, type JournalEntry } from '../../../../../../apps/onengo/web/src/app/core/money/journal';

const entry = (e: Partial<JournalEntry> = {}): JournalEntry => ({
  id: 'e1',
  date: '2026-04-02',
  memo: 'Donation from A',
  reversed: false,
  reverses: false,
  sourceRecordId: 'r1',
  sourceRecordType: 'donation',
  sourceRecordNumber: 'D-12',
  total: '500.00',
  lines: [
    { code: 'BANK', name: 'Main bank', debit: '500.00', credit: '0.00', fund: null },
    { code: 'DONATION_INCOME', name: 'Donations', debit: '0.00', credit: '500.00', fund: 'General' },
  ],
  ...e,
});

describe('journal', () => {
  it('asks for the days and the page, and leaves the range to the server when no day is given', () => {
    expect(journalUrl({})).toBe('/api/ledger/journal');
    expect(journalUrl({ from: '2026-04-01', to: '2026-04-30' }, 100)).toBe('/api/ledger/journal?from=2026-04-01&to=2026-04-30&offset=100');
  });

  it('draws an entry with its record link, and leaves an empty side blank', () => {
    const row = journalEntryRow(entry());
    expect(row).toMatchObject({ details: 'Donation from A', reference: 'D-12', link: { type: 'donation', id: 'r1' }, total: formatMoney(500) });
    expect(row.lines[0]).toMatchObject({ code: 'BANK', debit: formatMoney(500), credit: '', fund: '' });
    expect(row.lines[1]).toMatchObject({ debit: '', credit: formatMoney(500), fund: 'General' });
  });

  it('names an entry with no memo by its record, or as a journal entry, and links only when there is a record', () => {
    expect(journalEntryRow(entry({ memo: null })).details).toBe('D-12');
    expect(journalEntryRow(entry({ memo: '  ', sourceRecordNumber: null, sourceRecordId: null, sourceRecordType: null })).details).toBe('Journal entry');
    expect(journalEntryRow(entry({ sourceRecordId: null, sourceRecordType: null })).link).toBeNull();
  });

  it('exports every line with raw decimals, marks reversals, and totals both sides', () => {
    const reversal = entry({
      id: 'e2',
      date: '2026-04-03',
      memo: 'Reversal',
      reverses: true,
      sourceRecordNumber: null,
      lines: [
        { code: 'BANK', name: 'Main bank', debit: '0.00', credit: '500.00', fund: null },
        { code: 'DONATION_INCOME', name: 'Donations', debit: '500.00', credit: '0.00', fund: null },
      ],
    });
    const rows = journalCsv({ from: '2026-04-01', to: '2026-04-30' }, [entry(), reversal]).replace(/^\uFEFF/, '').trim().split(/\r?\n/);
    expect(rows[0]).toBe('Journal,2026-04-01 to 2026-04-30');
    expect(rows[1]).toBe('Date,Reference,Details,Code,Account,Fund,Debit,Credit');
    expect(rows[2]).toBe('2026-04-02,D-12,Donation from A,BANK,Main bank,,500.00,0.00');
    expect(rows[3]).toBe('2026-04-02,D-12,Donation from A,DONATION_INCOME,Donations,General,0.00,500.00');
    expect(rows[4]).toBe('2026-04-03,,Reversal (Reverses an earlier entry),BANK,Main bank,,0.00,500.00');
    expect(rows.at(-1)).toBe(',,,,Total,,1000.00,1000.00');
    expect(journalFileName({ from: '2026-04-01', to: '2026-04-30' })).toBe('journal-2026-04-01-to-2026-04-30.csv');
  });
});
