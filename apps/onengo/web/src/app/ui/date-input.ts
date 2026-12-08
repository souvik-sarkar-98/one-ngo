import { Component, computed, input, output } from '@angular/core';
import { MatDatepickerModule } from '@angular/material/datepicker';
import { provideFieldDates } from './date-adapter';
import { isoDate, toIsoDate } from './date-text';

/**
 * A day picked from a calendar, for the toolbars outside the record forms. The text box shows the
 * placeholder until a day is chosen, which a native date input cannot do. The value is the stored
 * `YYYY-MM-DD` day, or the empty string when no day is chosen.
 */
@Component({
  selector: 'app-date-input',
  imports: [MatDatepickerModule],
  providers: provideFieldDates(),
  styles: `
    :host {
      display: inline-flex;
      align-items: center;
      box-sizing: border-box;
      width: 13rem;
      max-width: 100%;
      min-height: var(--field-height, 40px);
      padding-inline-start: 8px;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--card);
      color: inherit;
    }
    :host(:focus-within) {
      border-color: var(--brand, #1f5f8b);
      box-shadow: 0 0 0 1px var(--brand, #1f5f8b);
    }
    .date-input__text {
      flex: 1;
      min-width: 0;
      width: auto;
      margin: 0;
      padding: 0;
      border: 0;
      outline: 0;
      background: transparent;
      font: inherit;
      color: inherit;
      cursor: pointer;
    }
    mat-datepicker-toggle {
      margin-inline-end: 2px;
    }
  `,
  template: `
    <input
      class="date-input__text"
      type="text"
      readonly
      autocomplete="off"
      [attr.name]="name() || null"
      [attr.data-testid]="testId() || null"
      [attr.aria-label]="label() || null"
      [placeholder]="placeholder()"
      [matDatepicker]="picker"
      [value]="date()"
      (dateChange)="valueChange.emit(toIso($event.value))"
      (click)="picker.open()"
    />
    <mat-datepicker-toggle [for]="picker" />
    <mat-datepicker #picker />
  `,
})
export class DateInput {
  /** The chosen day as `YYYY-MM-DD`, or empty. */
  readonly value = input('');
  readonly placeholder = input.required<string>();
  readonly name = input('');
  readonly testId = input('');
  /** Only for a field without a visible label of its own. */
  readonly label = input('');
  readonly valueChange = output<string>();

  protected readonly date = computed(() => isoDate(this.value()));
  protected readonly toIso = toIsoDate;
}
