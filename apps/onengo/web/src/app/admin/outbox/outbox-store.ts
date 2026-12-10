import { Injectable, computed, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { OutboxRow } from '../../core/admin/admin';
import { OUTBOX_CHIPS, type OutboxAddress } from '../../core/admin/address';
import { OutboxSession } from '../../core/admin/outbox';
import { t } from '../../core/i18n/i18n';
import type { PagedSnapshot } from '../../core/paging/paged-controller';
import { AdminBase } from '../admin-store';
import { outboxColumns, outboxRow } from '../rows';

const EMPTY: PagedSnapshot<OutboxRow> = { items: [], total: 0, loading: true, loadingMore: false, hasMore: false, error: '' };

/** Background events (`/admin/outbox?status=`): read-only; the last error of an event is shown, its payload is not. */
@Injectable()
export class OutboxStore extends AdminBase {
  readonly outbox = new OutboxSession(this.gateway, this.nav);
  readonly state = signal<OutboxAddress>(this.outbox.state);
  readonly rows = signal<PagedSnapshot<OutboxRow>>(EMPTY);
  readonly chips = computed(() => {
    this.i18n.locale();
    return OUTBOX_CHIPS.map((id) => ({ id, label: t(`ui.admin.outbox.chip.${id}`) }));
  });
  readonly columns = computed(() => {
    this.i18n.locale();
    return outboxColumns();
  });
  readonly rowViews = computed(() => {
    this.i18n.locale();
    const now = new Date();
    return this.rows()
      .items.filter((e) => this.matches(e.type, e.lastError ?? ''))
      .map((e) => outboxRow(e, now));
  });

  constructor() {
    super();
    this.outbox.onState((s) => this.state.set(s));
    this.outbox.controller.subscribe((s) => this.rows.set(s));
    this.route.queryParamMap.pipe(takeUntilDestroyed()).subscribe((p) => void this.outbox.fromUrl((n) => p.get(n)));
  }
}
