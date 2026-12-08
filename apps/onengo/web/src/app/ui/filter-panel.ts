import { Component, computed, effect, input, output, signal, untracked, type OnDestroy } from '@angular/core';
import { t } from '../core/i18n/i18n';
import type { FormValues } from '../core/records/record/forms';
import type { Suggestion } from '../core/ui-logic/autocomplete';
import { TranslatePipe } from '../services/i18n';
import { CfForm } from './cf-form';
import type { CfFieldDef } from './cf-types';
import { DialogFocus } from './dialog';
import { lockWhileOpen } from './form-panel';
import { Btn } from '@onengo/web-kit';

@Component({
  selector: 'app-list-filter-sheet',
  imports: [Btn, CfForm, TranslatePipe, DialogFocus],
  styleUrl: './styles/app-list-filter-sheet.css',
  template: `
    @if (open()) {
      <div class="list-filter-sheet__backdrop" data-dialog-shade aria-hidden="true"></div>

      <div class="list-filter-sheet" appDialog role="dialog" [attr.aria-label]="title()" (escape)="closed.emit()">
        <div class="list-filter-sheet__handle" aria-hidden="true"></div>

        <div class="list-filter-sheet__title-row">
          <h2 class="list-filter-sheet__title">{{ title() }}</h2>
          <button type="button" class="list-filter-sheet__close" (click)="closed.emit()" [attr.aria-label]="'ui.common.close' | t">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </div>

        <div class="list-filter-sheet__body">
          <cf-form class="list-filter-sheet__form" [fields]="drawn()" [values]="draft()" idPrefix="filter" (valuesChange)="draft.set($event)"></cf-form>
        </div>

        <div class="list-filter-sheet__actions app-btn-group">
          <button appBtn type="button" (click)="onReset()">{{ 'ui.common.reset' | t }}</button>
          <button appBtn="primary" type="button" (click)="applied.emit(draft())">{{ 'ui.common.apply' | t }}</button>
        </div>
      </div>
    }
  `,
})
export class ListFilterSheet implements OnDestroy {
  readonly open = input(false);
  readonly title = input(t('ui.common.filters'));
  readonly fields = input.required<CfFieldDef[]>();
  readonly initialValues = input<FormValues>({});
  /** Names of the records chosen in reference filters, by id, for the ids not picked in this sheet. */
  readonly titles = input<Record<string, string>>({});
  readonly closed = output<void>();
  readonly reset = output<void>();
  readonly applied = output<FormValues>();
  readonly draft = signal<FormValues>({});
  /** Names of the records picked in this sheet, by id, so a pick shows its name before the list reloads. */
  private readonly picked = signal<Record<string, string>>({});
  /** The fields as drawn: a picker shows the record chosen in the draft, and choosing one sets it there. */
  readonly drawn = computed(() => this.fields().map((f) => (f.picker ? this.bound(f) : f)));
  private readonly unlock = lockWhileOpen(() => this.open());

  constructor() {
    effect(() => {
      const open = this.open();
      const initial = this.initialValues();
      if (open) untracked(() => this.draft.set(structuredClone(initial)));
    });
  }

  onReset(): void {
    this.draft.set({});
    this.reset.emit();
  }

  private bound(f: CfFieldDef): CfFieldDef {
    const id = this.draft()[f.key];
    const current = typeof id === 'string' ? id : '';
    return {
      ...f,
      picker: {
        source: f.picker!.source,
        text: current ? (this.picked()[current] ?? this.titles()[current] ?? '') : '',
        choose: (option) => this.pick(f.key, option),
        clear: () => this.pick(f.key, null),
      },
    };
  }

  private pick(key: string, option: Suggestion | null): void {
    if (option) this.picked.update((p) => ({ ...p, [option.id]: option.label }));
    this.draft.update((d) => ({ ...d, [key]: option?.id ?? '' }));
  }

  ngOnDestroy(): void {
    this.unlock();
  }
}
