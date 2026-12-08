import { Component, inject } from '@angular/core';
import { PageFrame } from '@onengo/web-kit';
import { TranslatePipe } from '../../services/i18n';
import { FilteredInfiniteList } from '../../ui/filtered-infinite-list';
import { FilteredListPage } from '../../ui/list-page';
import { ScreenHeading } from '../../ui/screen-heading';
import { OutboxStore } from './outbox-store';

/** Background events: emails, webhooks and automation steps, newest first, with the last error of each one that failed or is waiting to be retried. */
@Component({
  selector: 'app-admin-outbox',
  imports: [FilteredListPage, FilteredInfiniteList, ScreenHeading, TranslatePipe, PageFrame],
  providers: [OutboxStore],
  styleUrls: ['../../ui/styles/na-list-dashboard.css', '../admin.css'],
  template: `
    <app-page-frame>
      <app-screen-heading [text]="'ui.crumbs.admin.outbox' | t" />
      @let rows = store.rows();
      <section class="list-dashboard" [attr.aria-busy]="rows.loading">
        <app-filtered-list-page>
          <app-filtered-infinite-list
            [chips]="store.chips()"
            [activeChipId]="store.state().status"
            [items]="store.rowViews()"
            [loading]="rows.loading"
            [loadingMore]="rows.loadingMore"
            [hasMore]="rows.hasMore"
            [error]="rows.error"
            [searchText]="store.filterText()"
            [searchPlaceholder]="'ui.common.search' | t"
            [emptyMessage]="'ui.admin.empty' | t"
            [layout]="store.layout()"
            [columns]="store.columns()"
            badgeKey="state"
            (chipSelect)="store.outbox.selectChip($event)"
            (searchChange)="store.filterText.set($event)"
            (loadMore)="store.outbox.loadMore()"
            (retry)="store.outbox.controller.retry()">
          </app-filtered-infinite-list>
        </app-filtered-list-page>
      </section>
    </app-page-frame>
  `,
})
export class OutboxScreen {
  readonly store = inject(OutboxStore);
}
