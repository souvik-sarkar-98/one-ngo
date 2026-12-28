import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { t } from '../../core/i18n/i18n';
import { rangeIssue, statementRow, statementTotals, type StatementLine } from '../../core/money/statement';
import { ledgerAccountUrl, ledgerCsv, ledgerFileName, type LedgerAccountView } from '../../core/money/general-ledger';
import { Api } from '../../services/api';
import { I18n } from '../../services/i18n';
import { ScreenMeta } from '../../services/screen-meta';
import { saveTextFile } from '../../ui/save-file';
import { failureText } from '../money-store';

/** The general ledger of one account (`/accounts/ledger/:code`): its entries between two days, with a running balance. */
@Injectable()
export class LedgerStore {
  private readonly api = inject(Api);
  private readonly i18n = inject(I18n);
  private readonly meta = inject(ScreenMeta);

  /** The ledger account's code from the address. */
  readonly code = signal('');
  readonly view = signal<LedgerAccountView | null>(null);
  /** Lines loaded so far; the first page, then more as the person asks. */
  readonly lines = signal<StatementLine[]>([]);
  readonly loading = signal(false);
  readonly error = signal('');
  /** The days typed in the boxes; they apply when the person presses Show. */
  readonly from = signal('');
  readonly to = signal('');
  readonly rangeError = signal('');

  readonly rows = computed(() => {
    this.i18n.locale();
    return this.lines().map(statementRow);
  });
  readonly totals = computed(() => {
    this.i18n.locale();
    const v = this.view();
    return v ? statementTotals(v) : [];
  });
  readonly hasMore = computed(() => !!this.view() && this.lines().length < this.view()!.count);

  constructor() {
    effect(() => {
      const code = this.code();
      if (code) untracked(() => void this.load({}));
    });
  }

  /** Loads the first page of the range, or the server's default range when none is given. */
  async load(range: { from?: string; to?: string }): Promise<void> {
    this.loading.set(true);
    this.error.set('');
    try {
      const view = await this.api.get<LedgerAccountView>(ledgerAccountUrl(this.code(), range));
      this.view.set(view);
      this.lines.set(view.lines);
      this.from.set(view.from);
      this.to.set(view.to);
      this.meta.crumbLabels.set({ ledgerAccount: view.account.name });
    } catch (e) {
      this.view.set(null);
      this.lines.set([]);
      this.error.set(failureText(e));
    } finally {
      this.loading.set(false);
    }
  }

  /** Applies the days in the boxes. */
  show(): Promise<void> {
    const issue = rangeIssue(this.from(), this.to());
    this.rangeError.set(issue ?? '');
    return issue ? Promise.resolve() : this.load({ from: this.from(), to: this.to() });
  }

  async more(): Promise<void> {
    const v = this.view();
    if (!v || this.loading()) return;
    this.loading.set(true);
    try {
      const next = await this.api.get<LedgerAccountView>(ledgerAccountUrl(this.code(), { from: v.from, to: v.to }, this.lines().length));
      this.lines.update((l) => [...l, ...next.lines]);
    } catch (e) {
      this.error.set(failureText(e));
    } finally {
      this.loading.set(false);
    }
  }

  /** Downloads the whole range as a CSV, fetching the pages not yet loaded. */
  async exportCsv(): Promise<void> {
    const v = this.view();
    if (!v) return;
    this.loading.set(true);
    try {
      const all = [...this.lines()];
      while (all.length < v.count) {
        const next = await this.api.get<LedgerAccountView>(ledgerAccountUrl(this.code(), { from: v.from, to: v.to }, all.length));
        if (!next.lines.length) break;
        all.push(...next.lines);
      }
      saveTextFile(ledgerFileName(v), ledgerCsv(v, all));
    } catch (e) {
      this.error.set(failureText(e) || t('ui.common.somethingWentWrong'));
    } finally {
      this.loading.set(false);
    }
  }
}
