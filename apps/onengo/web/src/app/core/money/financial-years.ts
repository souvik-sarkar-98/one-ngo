import { t } from '../i18n/i18n';

/** One financial year as `GET /api/ledger/periods` returns it. `status` is `open` or `closed`. */
export interface FiscalYear {
  key: string;
  startsOn: string;
  endsOn: string;
  status: string;
}

export const FISCAL_YEARS_URL = '/api/ledger/periods';

export const fiscalYearCloseUrl = (key: string): string => `${FISCAL_YEARS_URL}/${encodeURIComponent(key)}/close`;
export const fiscalYearReopenUrl = (key: string): string => `${FISCAL_YEARS_URL}/${encodeURIComponent(key)}/reopen`;

/** Why the year typed cannot be opened, or null when it can. The server checks the form against the start month. */
export function keyIssue(key: string): string | null {
  return key.trim() ? null : t('ui.money.years.keyNeeded');
}

/** Why the reason for reopening cannot be sent, or null when it can. */
export function reasonIssue(reason: string): string | null {
  return reason.trim() ? null : t('ui.money.years.reasonNeeded');
}

/** The status as a person reads it. */
export function statusText(status: string): string {
  return t(status === 'open' ? 'ui.money.years.status.open' : 'ui.money.years.status.closed');
}
