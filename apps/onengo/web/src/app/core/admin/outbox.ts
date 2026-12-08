import type { ParamReader } from '../address';
import { t } from '../i18n/i18n';
import { PagedController } from '../paging/paged-controller';
import type { AdminGateway, OutboxRow, OutboxStatus } from './admin';
import { ADMIN_PAGE, outboxKey, outboxParams, parseOutboxAddress, type OutboxAddress, type OutboxChip } from './address';
import type { Navigate } from './roles';

/** Waiting is every event not yet delivered: queued for its next attempt, or being attempted now. */
const CHIP_STATUS: Record<OutboxChip, OutboxStatus[] | undefined> = { waiting: ['pending', 'processing'], failed: ['failed'], all: undefined };

/**
 * Background events (`/admin/outbox?status=`): the organisation's outbox, newest
 * first, with chips Waiting, Failed and All. Read-only; it shows the last error
 * of each event, never its payload.
 */
export class OutboxSession {
  readonly controller: PagedController<OutboxRow, OutboxAddress>;
  private current: OutboxAddress = parseOutboxAddress(() => null);
  private readonly listeners = new Set<(a: OutboxAddress) => void>();

  constructor(
    gateway: AdminGateway,
    private readonly nav: Navigate,
  ) {
    this.controller = new PagedController({
      key: outboxKey,
      show: (a) => a.show,
      load: (a, offset, limit) => gateway.outbox({ ...(CHIP_STATUS[a.status] && { status: CHIP_STATUS[a.status] }), offset, limit }),
      id: (e) => e.id,
      get failure() {
        return t('ui.common.loadFailed');
      },
    });
  }

  get state(): OutboxAddress {
    return this.current;
  }

  onState(fn: (a: OutboxAddress) => void): () => void {
    this.listeners.add(fn);
    fn(this.current);
    return () => this.listeners.delete(fn);
  }

  async fromUrl(get: ParamReader): Promise<void> {
    this.current = parseOutboxAddress(get);
    for (const fn of this.listeners) fn(this.current);
    await this.controller.sync(this.current);
  }

  selectChip(id: string): void {
    if (id !== this.current.status) this.go({ status: id as OutboxChip });
  }

  loadMore(): void {
    const r = this.controller.snapshot;
    if (r.hasMore && !r.loading && !r.loadingMore && !r.error) this.go({ show: Math.max(this.current.show, r.items.length) + ADMIN_PAGE });
  }

  private go(change: Partial<OutboxAddress>): void {
    const next = { ...this.current, ...change, ...('status' in change && { show: ADMIN_PAGE }) };
    this.nav.navigate(outboxParams(next), true);
  }
}
