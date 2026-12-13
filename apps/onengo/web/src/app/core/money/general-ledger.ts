import { accountCsv, type StatementLine } from './statement';
import { kindTitle } from './trial-balance';

/** One ledger account, as the books name it. */
export interface LedgerAccountInfo {
  code: string;
  name: string;
  type: string;
  active: boolean;
}

/** One page of a ledger account between two days, as `GET /api/ledger/accounts/:code/statement` returns it. */
export interface LedgerAccountView {
  account: LedgerAccountInfo;
  from: string;
  to: string;
  offset: number;
  limit: number;
  opening: string;
  totalIn: string;
  totalOut: string;
  closing: string;
  count: number;
  lines: StatementLine[];
}

/** The request address for a page of an account's general ledger. Empty days leave the range to the server (the current financial year). */
export function ledgerAccountUrl(code: string, range: { from?: string; to?: string }, offset = 0): string {
  const q = new URLSearchParams();
  if (range.from) q.set('from', range.from);
  if (range.to) q.set('to', range.to);
  if (offset > 0) q.set('offset', String(offset));
  const query = q.toString();
  return `/api/ledger/accounts/${encodeURIComponent(code)}/statement${query ? `?${query}` : ''}`;
}

/** The kind of account and its code, under the name in the heading. */
export const ledgerSubtitle = (view: Pick<LedgerAccountView, 'account'>): string => `${kindTitle(view.account.type)} · ${view.account.code}`;

/** The general ledger as a CSV, with the same columns as an account statement. */
export function ledgerCsv(view: LedgerAccountView, lines: StatementLine[]): string {
  return accountCsv(
    {
      name: view.account.name,
      code: view.account.code,
      from: view.from,
      to: view.to,
      opening: view.opening,
      totalIn: view.totalIn,
      totalOut: view.totalOut,
      closing: view.closing,
    },
    lines,
  );
}

export const ledgerFileName = (view: Pick<LedgerAccountView, 'account' | 'from' | 'to'>): string =>
  `ledger-${view.account.code}-${view.from}-to-${view.to}.csv`;
