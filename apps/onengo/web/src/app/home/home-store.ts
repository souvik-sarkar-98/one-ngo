import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { map } from 'rxjs';
import { shownRecordTypes } from '../core/hidden';
import { filterGroups, filterTasks, metricSections, numberIcon, taskAreas, taskCards } from '../core/home';
import { httpPages } from '../core/http/http-pages';
import { t } from '../core/i18n/i18n';
import { httpInbox } from '../core/inbox/http-inbox';
import { countLabel } from '../core/inbox/rows';
import { todayLocal } from '../core/money/money';
import {
  APPROVALS_LINK,
  HOME_PAGE,
  compactNumber,
  emptyContent,
  loadWidget,
  movedPins,
  pinMenu,
  planPage,
  type MoneySource,
  type Pin,
  type PlannedWidget,
  type WidgetContent,
} from '../core/pages';
import { httpGateway } from '../core/records/gateway/http-gateway';
import type { ChipSpec } from '../core/records/spec';
import type { RowView } from '../core/rows';
import { Api, ApiError } from '../services/api';
import { I18n } from '../services/i18n';
import { Session } from '../services/session';
import { ShellStore } from '../shell/shell-store';
import { Viewport } from '../ui/viewport';

interface Loaded {
  sig: string;
  loading: boolean;
  error: boolean;
  content: WidgetContent | null;
}

const signature = (w: PlannedWidget) =>
  w.kind === 'list'
    ? JSON.stringify([w.spec.type.key, w.query])
    : w.kind === 'stat' || w.kind === 'chart'
      ? JSON.stringify([w.recordType, w.request])
      : w.kind === 'balance'
        ? 'balance'
        : '';

/**
 * Home, or a page from More: the page's widgets for the person, their pins
 * first on Home, each loaded on its own. The only place these screens reach
 * the router and the gateways.
 */
@Injectable()
export class HomeStore {
  private readonly router = inject(Router);
  private readonly session = inject(Session);
  private readonly i18n = inject(I18n);
  private readonly api = inject(Api);
  private readonly shell = inject(ShellStore);
  private readonly pages = httpPages(this.api);
  private readonly records = httpGateway(this.api);
  private readonly inbox = httpInbox(this.api);
  /** The money balance today; null for people who may not see money accounts. */
  private readonly money: MoneySource = {
    total: async () => {
      if (!this.session.me()?.capabilities.money) return null;
      const view = await this.api.get<{ total: string }>('/api/money/balances?asOf=' + encodeURIComponent(todayLocal()));
      return Number(view.total);
    },
  };

  private readonly route = inject(ActivatedRoute);
  /** The page from the address (`/pages/:key`); Home at `/`. */
  readonly key = toSignal(this.route.paramMap.pipe(map((p) => p.get('key') || HOME_PAGE)), {
    initialValue: this.route.snapshot.paramMap.get('key') || HOME_PAGE,
  });
  readonly pins = signal<Pin[]>([]);
  readonly narrow = inject(Viewport).narrow;
  readonly isHome = computed(() => this.key() === HOME_PAGE);
  /** Set when a route the person cannot open sent them here. */
  readonly denied = toSignal(this.route.queryParamMap.pipe(map((p) => p.has('denied'))), {
    initialValue: this.route.snapshot.queryParamMap.has('denied'),
  });
  readonly plan = computed(() =>
    planPage(this.session.defs(), this.key(), this.session.me()?.roles ?? [], this.isHome() ? this.pins() : [], { money: !!this.session.me()?.capabilities.money }),
  );
  /** Unread notifications, for the attention list; null until loaded. */
  private readonly unread = signal<number | null>(null);
  readonly welcome = computed(() => {
    this.i18n.locale();
    return t('ui.home.welcome', { name: this.session.me()?.displayName ?? '' });
  });
  /** The name of a page opened from More. Home has none: the greeting names it. */
  readonly heading = computed(() => {
    if (this.isHome()) return '';
    const key = this.key();
    return this.session.defs()?.pages?.find((p) => p.key === key)?.label ?? '';
  });
  readonly noRecords = computed(() => !shownRecordTypes(this.session.defs()).length);
  private readonly updatedAt = signal<Date | null>(null);
  /** When the figures were last loaded, on pages from More. */
  readonly updated = computed(() => {
    const at = this.updatedAt();
    return at ? t('ui.pages.updated', { time: at.toLocaleTimeString(this.i18n.locale(), { hour: '2-digit', minute: '2-digit' }) }) : '';
  });
  readonly notice = signal('');
  /** The pin being renamed, with the name as typed. */
  readonly renaming = signal<{ id: string; label: string } | null>(null);
  readonly saving = signal(false);

  private readonly loaded = signal<Record<string, Loaded>>({});

  /** What is typed in the Home search box. */
  readonly query = signal('');
  /** The area chosen among the task pills; null is all. */
  readonly area = signal<string | null>(null);

  /** The links of the page's task-card (wizards) widgets, on Home and on any other page; links widgets stay lists of links. */
  private readonly allTasks = computed(() => taskCards(this.plan()?.widgets ?? []));
  readonly areas = computed(() => taskAreas(this.allTasks()));
  /** The task pills: All, then each area. */
  readonly areaChips = computed<ChipSpec[]>(() => {
    this.i18n.locale();
    return [{ id: '', label: t('ui.home.allAreas') }, ...this.areas().map((a) => ({ id: a, label: a }))];
  });
  readonly tasks = computed(() => {
    const area = this.area();
    return filterTasks(this.allTasks(), area !== null && this.areas().includes(area) ? area : null, this.query());
  });
  readonly searching = computed(() => !!this.query().trim());

  readonly widgets = computed(() => {
    this.i18n.locale();
    const defs = this.session.defs();
    const loaded = this.loaded();
    const pins = this.pins();
    const query = this.query();
    const waiting = this.shell.badge();
    return (this.plan()?.widgets ?? []).map((w) => {
      const state = loaded[w.id];
      const content = state?.content && 'label' in state.content && 'label' in w ? { ...state.content, label: w.label } : state?.content;
      const pin = w.kind === 'list' ? w.pin : undefined;
      const loadedModel: WidgetContent =
        w.kind === 'approvals' ? { kind: 'stat', label: w.label, value: String(waiting), link: APPROVALS_LINK } : (content ?? emptyContent(w, defs));
      const model: WidgetContent =
        loadedModel.kind === 'groups'
          ? { ...loadedModel, groups: filterGroups(loadedModel.groups, query) }
          : loadedModel.kind === 'stat'
            ? { ...loadedModel, icon: numberIcon(w) }
            : loadedModel;
      return {
        id: w.id,
        kind: w.kind,
        model,
        loading: !!state?.loading,
        error: !!state?.error,
        /** The balance has nothing to say when it cannot be had (no access, or the call failed): it is left out, not shown as an error. */
        hidden: w.kind === 'balance' && !!state && !state.loading && (state.error || !state.content),
        full: w.kind === 'groups',
        group: w.kind === 'stat' || w.kind === 'balance' ? w.group : undefined,
        tag: pin ? t('ui.pins.yours') : '',
        menu: pin ? pinMenu(pins, pin.id) : [],
        pinned: !!pin,
        task: w.kind === 'wizards',
      };
    });
  });
  /**
   * Top to bottom: the person's pins, the task cards, the other widgets, then on Home the record groups, folded
   * away. A page from More keeps its record groups among its widgets.
   */
  readonly pinned = computed(() => this.widgets().filter((w) => w.pinned && !w.hidden));
  /** The numbers: stat widgets and the balance, as compact summary cards, in page order. */
  readonly summary = computed(() => this.widgets().filter((w) => !w.pinned && !w.hidden && (w.kind === 'stat' || w.kind === 'balance')));
  /** The numbers in sections: each metric group under its heading, the rest in page order. */
  readonly summarySections = computed(() => metricSections(this.summary()));
  private readonly hasApprovals = computed(() => this.widgets().some((w) => w.kind === 'approvals'));
  /** Approvals waiting and unread notifications, when the page has the approvals widget; each only while there is something. */
  readonly attention = computed(() => {
    this.i18n.locale();
    if (!this.hasApprovals()) return [];
    const waiting = this.shell.badge();
    const unread = this.unread() ?? 0;
    return [
      ...(waiting > 0 ? [{ id: 'approvals', icon: 'pending', label: t('ui.home.approvalsWaiting'), count: countLabel(waiting), to: `${APPROVALS_LINK}?tab=approvals` }] : []),
      ...(unread > 0 ? [{ id: 'notifications', icon: 'bell', label: t('ui.home.unreadNotifications'), count: countLabel(unread), to: `${APPROVALS_LINK}?tab=notifications` }] : []),
    ];
  });
  readonly others = computed(() =>
    this.widgets().filter((w) => !w.pinned && !w.task && !w.hidden && !['stat', 'balance', 'approvals'].includes(w.kind) && (!this.isHome() || w.model.kind !== 'groups')),
  );
  readonly groups = computed(() => (this.isHome() ? this.widgets().filter((w) => w.model.kind === 'groups' && w.model.groups.length) : []));
  /** The record groups are folded away once there are pins or tasks above them, and open while searching. */
  readonly browseOpen = computed(() => this.searching() || (!this.pinned().length && !this.allTasks().length));
  readonly format = compactNumber;

  constructor() {
    effect(() => {
      const plan = this.plan();
      if (plan) untracked(() => this.sync(plan.widgets));
    });
    effect(() => {
      if (this.isHome() && this.session.me()) untracked(() => void this.loadPins());
    });
    effect(() => {
      if (this.isHome() && this.hasApprovals()) untracked(() => void this.loadUnread());
    });
  }

  open(link: string): void {
    void this.router.navigateByUrl(link);
  }

  /** Opens a row of a list widget in its list, with the same chip, filters and sort. */
  openRow(widgetId: string, row: RowView): void {
    const w = this.plan()?.widgets.find((x) => x.id === widgetId);
    if (w?.kind !== 'list') return;
    this.open(`${w.link}${w.link.includes('?') ? '&' : '?'}id=${encodeURIComponent(row.id)}`);
  }

  retry(widgetId: string): void {
    const w = this.plan()?.widgets.find((x) => x.id === widgetId);
    if (w) void this.load(w, signature(w));
  }

  async choosePinAction(widgetId: string, action: string): Promise<void> {
    const w = this.plan()?.widgets.find((x) => x.id === widgetId);
    const pin = w?.kind === 'list' ? w.pin : undefined;
    if (!w || w.kind !== 'list' || !pin) return;
    if (action === 'open') return this.open(w.link);
    if (action === 'rename') return this.renaming.set({ id: pin.id, label: pin.label });
    await this.changePins(async () => {
      if (action === 'unpin') {
        await this.pages.removePin(pin.id);
        return this.pins().filter((p) => p.id !== pin.id);
      }
      return this.pages.orderPins(movedPins(this.pins(), pin.id, action === 'up' ? -1 : 1));
    });
  }

  async saveRename(): Promise<void> {
    const r = this.renaming();
    if (!r) return;
    this.saving.set(true);
    const ok = await this.changePins(async () => {
      const renamed = await this.pages.renamePin(r.id, r.label);
      return this.pins().map((p) => (p.id === renamed.id ? renamed : p));
    });
    this.saving.set(false);
    if (ok) this.renaming.set(null);
  }

  private async changePins(change: () => Promise<Pin[]>): Promise<boolean> {
    this.notice.set('');
    try {
      this.pins.set(await change());
      return true;
    } catch (e) {
      this.notice.set(e instanceof ApiError ? e.message : t('ui.pins.changeFailed'));
      return false;
    }
  }

  private async loadUnread(): Promise<void> {
    try {
      this.unread.set((await this.inbox.notifications({ unreadOnly: true, limit: 50 })).length);
    } catch {
      // The attention list still shows the approvals; the count returns on the next visit.
    }
  }

  private async loadPins(): Promise<void> {
    try {
      this.pins.set(await this.pages.pins());
    } catch {
      // Home still shows the organisation's widgets; pins return on the next visit.
    }
  }

  private sync(widgets: PlannedWidget[]): void {
    for (const w of widgets) {
      const sig = signature(w);
      if (sig && this.loaded()[w.id]?.sig !== sig) void this.load(w, sig);
    }
  }

  private async load(w: PlannedWidget, sig: string): Promise<void> {
    const set = (state: Loaded) => this.loaded.update((all) => (all[w.id] && all[w.id]!.sig !== sig && !state.loading ? all : { ...all, [w.id]: state }));
    set({ sig, loading: true, error: false, content: null });
    try {
      const content = await loadWidget(w, { pages: this.pages, records: this.records, money: this.money }, this.session.defs());
      set({ sig, loading: false, error: false, content });
    } catch {
      set({ sig, loading: false, error: true, content: null });
    }
    this.updatedAt.set(new Date());
  }
}
