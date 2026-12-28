import { Injectable, computed, inject, signal } from '@angular/core';
import { FISCAL_YEARS_URL, fiscalYearCloseUrl, fiscalYearReopenUrl, keyIssue, reasonIssue, type FiscalYear } from '../../core/money/financial-years';
import { t } from '../../core/i18n/i18n';
import type { Notice } from '../../records/notice';
import { Api } from '../../services/api';
import { Session } from '../../services/session';
import { failureText } from '../../money/money-store';

/**
 * The financial years, shown in the Books tab of Settings. Every year with its status; people who may manage years can
 * open the next one, close an open one, or reopen a closed one with a reason.
 */
@Injectable()
export class FinancialYearsStore {
  private readonly api = inject(Api);
  private readonly session = inject(Session);

  readonly years = signal<FiscalYear[]>([]);
  readonly loading = signal(false);
  readonly error = signal('');
  readonly busy = signal(false);
  readonly notice = signal<Notice | null>(null);

  /** Opening, closing and reopening need `ledger:periods:manage`. */
  readonly canManage = computed(() => !!this.session.me()?.capabilities.fiscalYears);

  /** The year typed to open next. */
  readonly newKey = signal('');
  readonly keyError = signal('');

  /** The row asking for a confirmation: a close, or a reopen that needs a reason. Only one row asks at a time. */
  readonly closing = signal<string | null>(null);
  readonly reopening = signal<string | null>(null);
  readonly reason = signal('');
  readonly reasonError = signal('');

  constructor() {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set('');
    try {
      this.years.set(await this.api.get<FiscalYear[]>(FISCAL_YEARS_URL));
    } catch (e) {
      this.error.set(failureText(e));
    } finally {
      this.loading.set(false);
    }
  }

  setNewKey(value: string): void {
    this.newKey.set(value);
    this.keyError.set('');
  }

  async openYear(): Promise<void> {
    const key = this.newKey().trim();
    const issue = keyIssue(key);
    if (issue) {
      this.keyError.set(issue);
      return;
    }
    this.keyError.set('');
    this.busy.set(true);
    try {
      await this.api.post<FiscalYear>(FISCAL_YEARS_URL, { key });
      this.newKey.set('');
      this.notice.set({ level: 'success', message: t('ui.money.years.opened', { year: key }) });
      await this.load();
    } catch (e) {
      this.notice.set({ level: 'error', message: failureText(e) });
    } finally {
      this.busy.set(false);
    }
  }

  askClose(key: string): void {
    this.cancelAsk();
    this.closing.set(key);
  }

  askReopen(key: string): void {
    this.cancelAsk();
    this.reopening.set(key);
  }

  cancelAsk(): void {
    this.closing.set(null);
    this.reopening.set(null);
    this.reason.set('');
    this.reasonError.set('');
  }

  async confirmClose(): Promise<void> {
    const key = this.closing();
    if (!key) return;
    await this.send(fiscalYearCloseUrl(key), {}, t('ui.money.years.closed', { year: key }));
  }

  async confirmReopen(): Promise<void> {
    const key = this.reopening();
    if (!key) return;
    const issue = reasonIssue(this.reason());
    if (issue) {
      this.reasonError.set(issue);
      return;
    }
    await this.send(fiscalYearReopenUrl(key), { reason: this.reason().trim() }, t('ui.money.years.reopened', { year: key }));
  }

  private async send(url: string, body: object, done: string): Promise<void> {
    this.busy.set(true);
    try {
      await this.api.post<FiscalYear>(url, body);
      this.cancelAsk();
      this.notice.set({ level: 'success', message: done });
      await this.load();
    } catch (e) {
      this.notice.set({ level: 'error', message: failureText(e) });
    } finally {
      this.busy.set(false);
    }
  }
}
