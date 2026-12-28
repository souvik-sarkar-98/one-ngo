import { Component, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Btn, PageFrame, LoadingState } from '@onengo/web-kit';
import { TranslatePipe } from '../../services/i18n';
import { DateInput } from '../../ui/date-input';
import { ScreenHeading } from '../../ui/screen-heading';
import { JournalStore } from './journal-store';

/** The journal (`/accounts/journal`): every entry posted between two days, each with the accounts it moved. Read only. */
@Component({
  selector: 'app-journal',
  imports: [LoadingState, PageFrame, ScreenHeading, TranslatePipe, Btn, RouterLink, DateInput],
  providers: [JournalStore],
  styleUrls: ['../../admin/admin.css', '../statement/statement.css', './journal.css'],
  template: `
    <app-page-frame>
      <div class="admin__line admin__line--title">
        <app-screen-heading class="admin__grow" [text]="'ui.money.journal.title' | t" />
        <button appBtn="" type="button" class="admin__title-action" data-testid="journal-csv" [disabled]="!store.view() || store.loading()" (click)="store.exportCsv()">
          {{ 'ui.money.exportCsv' | t }}
        </button>
      </div>
      <p class="muted">{{ 'ui.money.journal.intro' | t }}</p>

      <form class="statement__range" (submit)="$event.preventDefault(); store.show()">
        <label>
          <span>{{ 'ui.money.fromDate' | t }}</span>
          <app-date-input name="from" testId="journal-from" [placeholder]="'ui.placeholder.selectStartDate' | t" [value]="store.from()" (valueChange)="store.from.set($event)" />
        </label>
        <label>
          <span>{{ 'ui.money.toDate' | t }}</span>
          <app-date-input name="to" testId="journal-to" [placeholder]="'ui.placeholder.selectEndDate' | t" [value]="store.to()" (valueChange)="store.to.set($event)" />
        </label>
        <button appBtn="primary" type="submit" data-testid="journal-show" [disabled]="store.loading()">{{ 'ui.money.show' | t }}</button>
        <a appBtn="" [routerLink]="['/accounts/trial-balance']" data-testid="journal-trial">{{ 'ui.crumbs.trialBalance' | t }}</a>
      </form>
      @if (store.rangeError(); as problem) {
        <p class="notice error" role="alert">{{ problem }}</p>
      }
      @if (store.error(); as err) {
        <p class="notice error" role="alert">
          {{ err }} <button appBtn="" type="button" (click)="store.show()">{{ 'ui.common.retry' | t }}</button>
        </p>
      }

      @if (store.view(); as v) {
        <p class="muted" data-testid="journal-count">{{ 'ui.money.journal.count' | t: { count: v.count } }}</p>

        <div [attr.aria-busy]="store.loading()">
          @for (e of store.rows(); track e.id) {
            <section class="journal__entry" [class.journal__entry--reversed]="e.reversed" data-testid="journal-entry">
              <header class="journal__head">
                <b>{{ e.date }}</b>
                <span>{{ e.details }}</span>
                @if (e.reverses) {
                  <small class="statement__kind">{{ 'ui.money.journal.reverses' | t }}</small>
                }
                @if (e.reversed) {
                  <small class="statement__kind">{{ 'ui.money.reversed' | t }}</small>
                }
                @if (e.link; as l) {
                  <a class="statement__source" [routerLink]="['/records', l.type]" [queryParams]="{ id: l.id }">{{ e.reference ?? ('ui.money.openRecord' | t) }}</a>
                }
                <span class="journal__total">{{ e.total }}</span>
              </header>
              <div class="statement__scroll">
                <table class="statement__table">
                  <thead>
                    <tr>
                      <th>{{ 'ui.money.tb.code' | t }}</th>
                      <th>{{ 'ui.money.journal.col.account' | t }}</th>
                      <th>{{ 'ui.money.journal.col.fund' | t }}</th>
                      <th class="statement__num">{{ 'ui.money.tb.debit' | t }}</th>
                      <th class="statement__num">{{ 'ui.money.tb.credit' | t }}</th>
                    </tr>
                  </thead>
                  <tbody>
                    @for (l of e.lines; track l.key) {
                      <tr data-testid="journal-line">
                        <td>{{ l.code }}</td>
                        <td>{{ l.name }}</td>
                        <td>{{ l.fund }}</td>
                        <td class="statement__num">{{ l.debit }}</td>
                        <td class="statement__num">{{ l.credit }}</td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            </section>
          } @empty {
            <p class="muted" data-testid="journal-empty">{{ 'ui.money.journal.empty' | t }}</p>
          }
        </div>
        @if (store.hasMore()) {
          <button appBtn="" type="button" data-testid="journal-more" [disabled]="store.loading()" (click)="store.more()">{{ 'ui.money.loadMore' | t }}</button>
        }
      } @else if (store.loading()) {
        <app-loading-state showLabel [label]="'ui.common.loading' | t" />
      }
    </app-page-frame>
  `,
})
export class JournalScreen {
  readonly store = inject(JournalStore);
}
