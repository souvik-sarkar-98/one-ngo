import { Injectable, computed, inject, signal } from '@angular/core';
import { journalCsv, journalEntryRow, journalFileName, journalUrl, type JournalEntry, type JournalView } from '../../core/money/journal';
import { rangeIssue } from '../../core/money/statement';
import { t } from '../../core/i18n/i18n';
import { Api } from '../../services/api';
import { I18n } from '../../services/i18n';
import { saveTextFile } from '../../ui/save-file';
import { failureText } from '../money-store';

/** The journal (`/accounts/journal`): every entry between two days, read only, with the lines of each. */
@Injectable()
export class JournalStore {
  private readonly api = inject(Api);
  private readonly i18n = inject(I18n);

  readonly view = signal<JournalView | null>(null);
  /** Entries loaded so far; the first page, then more as the person asks. */
  readonly entries = signal<JournalEntry[]>([]);
  readonly loading = signal(false);
  readonly error = signal('');
  /** The days typed in the boxes; they apply when the person presses Show. */
  readonly from = signal('');
  readonly to = signal('');
  readonly rangeError = signal('');

  readonly rows = computed(() => {
    this.i18n.locale();
    return this.entries().map(journalEntryRow);
  });
  readonly hasMore = computed(() => !!this.view() && this.entries().length < this.view()!.count);

  constructor() {
    void this.load({});
  }

  /** Loads the first page of the range, or the server's default range when none is given. */
  async load(range: { from?: string; to?: string }): Promise<void> {
    this.loading.set(true);
    this.error.set('');
    try {
      const view = await this.api.get<JournalView>(journalUrl(range));
      this.view.set(view);
      this.entries.set(view.entries);
      this.from.set(view.from);
      this.to.set(view.to);
    } catch (e) {
      this.view.set(null);
      this.entries.set([]);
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
      const next = await this.api.get<JournalView>(journalUrl({ from: v.from, to: v.to }, this.entries().length));
      this.entries.update((e) => [...e, ...next.entries]);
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
      const all = [...this.entries()];
      while (all.length < v.count) {
        const next = await this.api.get<JournalView>(journalUrl({ from: v.from, to: v.to }, all.length));
        if (!next.entries.length) break;
        all.push(...next.entries);
      }
      saveTextFile(journalFileName(v), journalCsv(v, all));
    } catch (e) {
      this.error.set(failureText(e) || t('ui.common.somethingWentWrong'));
    } finally {
      this.loading.set(false);
    }
  }
}
