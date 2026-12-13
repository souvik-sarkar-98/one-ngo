import { formatDate, formatMoney, t } from '../i18n/i18n';
import { csvOf, type CsvCell } from './csv';
import { amountText } from './statement';
import { decimalOf, paise } from './money';

/** One account moved by an entry: the debit or the credit on it. */
export interface JournalLine {
  code: string;
  name: string;
  debit: string;
  credit: string;
  fund: string | null;
}

/** One posted entry, as `GET /api/ledger/journal` returns it. */
export interface JournalEntry {
  id: string;
  date: string;
  memo: string | null;
  /** The entry has been undone by a reversal. */
  reversed: boolean;
  /** The entry is itself a reversal of another. */
  reverses: boolean;
  sourceRecordId: string | null;
  sourceRecordType: string | null;
  sourceRecordNumber: string | null;
  /** The debits of the entry, which equal its credits. */
  total: string;
  lines: JournalLine[];
}

/** One page of the journal between two days. `count` is every entry in the range, not only this page. */
export interface JournalView {
  from: string;
  to: string;
  offset: number;
  limit: number;
  count: number;
  entries: JournalEntry[];
}

/** The request address for a page of the journal. Empty days leave the range to the server (the current financial year). */
export function journalUrl(range: { from?: string; to?: string }, offset = 0): string {
  const q = new URLSearchParams();
  if (range.from) q.set('from', range.from);
  if (range.to) q.set('to', range.to);
  if (offset > 0) q.set('offset', String(offset));
  const query = q.toString();
  return `/api/ledger/journal${query ? `?${query}` : ''}`;
}

export interface JournalLineRow {
  key: string;
  code: string;
  name: string;
  fund: string;
  debit: string;
  credit: string;
}

export interface JournalEntryRow {
  id: string;
  date: string;
  /** The memo, or the record's number, or what kind of entry it is. */
  details: string;
  reference: string | null;
  link: { type: string; id: string } | null;
  reversed: boolean;
  reverses: boolean;
  total: string;
  lines: JournalLineRow[];
}

/** An entry as the journal draws it: the date in words, the lines with blanks for an empty side, and the total. */
export function journalEntryRow(e: JournalEntry): JournalEntryRow {
  return {
    id: e.id,
    date: formatDate(e.date),
    details: e.memo?.trim() || e.sourceRecordNumber || t('ui.money.lineKind.manual'),
    reference: e.sourceRecordNumber,
    link: e.sourceRecordId && e.sourceRecordType ? { type: e.sourceRecordType, id: e.sourceRecordId } : null,
    reversed: e.reversed,
    reverses: e.reverses,
    total: formatMoney(Number(e.total)),
    lines: e.lines.map((l, i) => ({
      key: `${i}-${l.code}`,
      code: l.code,
      name: l.name,
      fund: l.fund ?? '',
      debit: amountText(l.debit),
      credit: amountText(l.credit),
    })),
  };
}

/** The journal as a CSV, one row per line of each entry, with raw decimals and a total that shows the books agree. */
export function journalCsv(view: Pick<JournalView, 'from' | 'to'>, entries: JournalEntry[]): string {
  const lines = entries.flatMap((e) =>
    e.lines.map((l) => [
      e.date,
      e.sourceRecordNumber ?? '',
      (e.memo?.trim() || '') + (e.reversed ? ` (${t('ui.money.reversed')})` : '') + (e.reverses ? ` (${t('ui.money.journal.reverses')})` : ''),
      l.code,
      l.name,
      l.fund ?? '',
      l.debit,
      l.credit,
    ] as CsvCell[]),
  );
  const debit = entries.reduce((sum, e) => sum + e.lines.reduce((s, l) => s + paise(l.debit), 0), 0);
  const credit = entries.reduce((sum, e) => sum + e.lines.reduce((s, l) => s + paise(l.credit), 0), 0);
  const rows: CsvCell[][] = [
    [t('ui.money.journal.title'), `${view.from} to ${view.to}`],
    [t('ui.money.csv.date'), t('ui.money.csv.reference'), t('ui.money.csv.details'), t('ui.money.tb.code'), t('ui.money.tb.account'), t('ui.money.journal.col.fund'), t('ui.money.tb.debit'), t('ui.money.tb.credit')],
    ...lines,
    ['', '', '', '', t('ui.money.tb.total'), '', decimalOf(debit), decimalOf(credit)],
  ];
  return csvOf(rows);
}

export const journalFileName = (view: Pick<JournalView, 'from' | 'to'>): string => `journal-${view.from}-to-${view.to}.csv`;
