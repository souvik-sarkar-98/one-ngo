import { Component, inject } from '@angular/core';
import { Btn, LoadingState } from '@onengo/web-kit';
import { statusText } from '../../core/money/financial-years';
import { TranslatePipe } from '../../services/i18n';
import { FinancialYearsStore } from './financial-years-store';

/**
 * The financial years, in the Books tab of Settings: each year's dates and status, and where the person may manage
 * them, the controls to open, close and reopen. Opening, closing and reopening act at once; they are not part of Save.
 */
@Component({
  selector: 'app-financial-years-panel',
  imports: [LoadingState, Btn, TranslatePipe],
  providers: [FinancialYearsStore],
  styleUrls: ['../../money/statement/statement.css'],
  styles: ['.years__ask { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }'],
  template: `
    <section class="years" aria-labelledby="years-title">
      <h3 id="years-title">{{ 'ui.money.years.title' | t }}</h3>
      <p class="muted">{{ 'ui.money.years.intro' | t }}</p>

      @if (store.notice(); as n) {
        <div class="notice" [class.error]="n.level === 'error'" [class.ok]="n.level === 'success'" role="status" data-testid="years-notice">{{ n.message }}</div>
      }
      @if (store.error(); as err) {
        <p class="notice error" role="alert">
          {{ err }} <button appBtn="" type="button" (click)="store.load()">{{ 'ui.common.retry' | t }}</button>
        </p>
      }

      @if (store.canManage()) {
        <form class="statement__range" data-testid="years-open-form" (submit)="$event.preventDefault(); store.openYear()">
          <label>
            <span>{{ 'ui.money.years.keyLabel' | t }}</span>
            <input name="key" data-testid="years-key" autocomplete="off" [value]="store.newKey()" [attr.aria-invalid]="!!store.keyError()" (input)="store.setNewKey($any($event.target).value)" />
          </label>
          <button appBtn="primary" type="submit" data-testid="years-open" [disabled]="store.busy()">{{ 'ui.money.years.open' | t }}</button>
        </form>
        @if (store.keyError(); as problem) {
          <p class="notice error" role="alert">{{ problem }}</p>
        }
        <p class="muted">{{ 'ui.money.years.keyHint' | t }}</p>
      }

      <div class="statement__scroll" [attr.aria-busy]="store.loading()">
        <table class="statement__table" data-testid="years-table">
          <thead>
            <tr>
              <th>{{ 'ui.money.years.col.year' | t }}</th>
              <th>{{ 'ui.money.years.col.from' | t }}</th>
              <th>{{ 'ui.money.years.col.to' | t }}</th>
              <th>{{ 'ui.money.years.col.status' | t }}</th>
              @if (store.canManage()) {
                <th><span class="visually-hidden">{{ 'ui.money.years.col.actions' | t }}</span></th>
              }
            </tr>
          </thead>
          <tbody>
            @for (y of store.years(); track y.key) {
              <tr data-testid="years-row" [attr.data-key]="y.key">
                <td>{{ y.key }}</td>
                <td>{{ y.startsOn }}</td>
                <td>{{ y.endsOn }}</td>
                <td><span data-testid="years-status">{{ statusText(y.status) }}</span></td>
                @if (store.canManage()) {
                  <td>
                    @if (store.reopening() === y.key) {
                      <div class="years__ask">
                        <label>
                          <span>{{ 'ui.money.years.reason' | t }}</span>
                          <input data-testid="years-reason" autocomplete="off" [value]="store.reason()" [attr.aria-invalid]="!!store.reasonError()" (input)="store.reason.set($any($event.target).value)" />
                        </label>
                        @if (store.reasonError(); as problem) {
                          <span class="notice error" role="alert">{{ problem }}</span>
                        }
                        <button appBtn="primary" type="button" data-testid="years-confirm-reopen" [disabled]="store.busy()" (click)="store.confirmReopen()">{{ 'ui.money.years.reopen' | t }}</button>
                        <button appBtn="" type="button" (click)="store.cancelAsk()">{{ 'ui.common.cancel' | t }}</button>
                      </div>
                    } @else if (store.closing() === y.key) {
                      <div class="years__ask">
                        <span>{{ 'ui.money.years.closeConfirm' | t: { year: y.key } }}</span>
                        <button appBtn="primary" type="button" data-testid="years-confirm-close" [disabled]="store.busy()" (click)="store.confirmClose()">{{ 'ui.money.years.confirmClose' | t }}</button>
                        <button appBtn="" type="button" (click)="store.cancelAsk()">{{ 'ui.common.cancel' | t }}</button>
                      </div>
                    } @else if (y.status === 'open') {
                      <button appBtn="" type="button" data-testid="years-close" [disabled]="store.busy()" (click)="store.askClose(y.key)">{{ 'ui.money.years.close' | t }}</button>
                    } @else {
                      <button appBtn="" type="button" data-testid="years-reopen" [disabled]="store.busy()" (click)="store.askReopen(y.key)">{{ 'ui.money.years.reopen' | t }}</button>
                    }
                  </td>
                }
              </tr>
            } @empty {
              @if (!store.loading() && !store.error()) {
                <tr>
                  <td [attr.colspan]="store.canManage() ? 5 : 4" class="muted" data-testid="years-empty">{{ 'ui.money.years.empty' | t }}</td>
                </tr>
              }
            }
          </tbody>
        </table>
      </div>
      @if (store.loading() && !store.years().length) {
        <app-loading-state showLabel [label]="'ui.common.loading' | t" />
      }
      @if (store.canManage()) {
        <p class="muted">{{ 'ui.money.years.closeNote' | t }}</p>
      }
    </section>
  `,
})
export class FinancialYearsPanel {
  readonly store = inject(FinancialYearsStore);
  readonly statusText = statusText;
}
