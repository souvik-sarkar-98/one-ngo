import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import type { OperatorOrganisationListContract, OperatorOrganisationSummary } from '@onengo/platform/contracts';
import { Btn, FormProblems, PageHead } from '@onengo/web-kit';
import { OperatorApi } from '../services/operator-api';
import { organisationStatusLabel } from '../services/labels';
import { debounced, Pager } from '../shared/pager';
import { OrganisationTabs } from './tabs';

const messageOf = (error: unknown): string => error instanceof Error ? error.message : 'The request failed.';
const PAGE_SIZE = 50;
const VIEWS_KEY = 'onengo.operator.views';
const STATUSES = ['active', 'suspended', 'closed'] as const;

/** A search the operator kept under a name: the words, the status and the tag. */
interface SavedView { name: string; q: string; status: string; tag: string }

const readViews = (): SavedView[] => {
  try {
    const parsed = JSON.parse(localStorage.getItem(VIEWS_KEY) ?? '[]') as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((v): v is SavedView => !!v && typeof v === 'object' && typeof (v as SavedView).name === 'string').slice(0, 12)
      : [];
  } catch { return []; }
};

@Component({
  standalone: true, imports: [Btn, PageHead, FormsModule, RouterLink, FormProblems, OrganisationTabs, Pager],
  template: `<app-page-head title="Organisations" />
    <op-organisation-tabs active="list" />
    @if (!api.can('status')) {
      <p class="notice info">You can open the destinations in the menu. Looking up an organisation needs the look-up action.</p>
    } @else {
      <p class="intro">Look up one organisation by its code, or an onboarding request by its ID. The list below is every organisation on this installation.</p>
      @if (miss()) { <p class="notice error" role="alert">{{ miss() }}</p> }
      <section class="card">
        <div class="seg" role="group" aria-label="Look up by">
          <button type="button" class="toggle" [class.on]="kind === 'code'" [attr.aria-pressed]="kind === 'code'" (click)="kind = 'code'">Organisation code</button>
          <button type="button" class="toggle" [class.on]="kind === 'requestId'" [attr.aria-pressed]="kind === 'requestId'" (click)="kind = 'requestId'">Request ID</button>
        </div>
        <form (ngSubmit)="find()">
          <div class="search" [class.bad]="!!miss()">
            <span aria-hidden="true">⌕</span>
            <input name="ref" [(ngModel)]="value" [attr.aria-label]="kind === 'code' ? 'Organisation code' : 'Request ID'" [placeholder]="kind === 'code' ? 'e.g. riverbank' : 'Request ID'" autocomplete="off" (ngModelChange)="miss.set('')">
          </div>
          <div class="row"><span class="sp"></span><button appBtn="primary" type="submit" [disabled]="!value.trim()">Find</button></div>
        </form>
      </section>
      <app-form-problems [message]="error()" />
      <div class="search">
        <span aria-hidden="true">⌕</span>
        <input name="q" [(ngModel)]="q" aria-label="Search organisations" placeholder="Search by name, legal name or code" autocomplete="off" (ngModelChange)="typed()">
      </div>
      <div class="chips" role="group" aria-label="Status">
        <button type="button" class="toggle" [class.on]="status === ''" [attr.aria-pressed]="status === ''" (click)="chooseStatus('')">All {{ counts()?.all ?? '' }}</button>
        @for (name of statuses; track name) {
          <button type="button" class="toggle" [class.on]="status === name" [attr.aria-pressed]="status === name" (click)="chooseStatus(name)">{{ label(name) }} {{ counts()?.[name] ?? '' }}</button>
        }
        @if (tags().length) {
          <select name="tag" aria-label="Filter by tag" [(ngModel)]="tag" (ngModelChange)="reload()">
            <option value="">Any tag</option>
            @for (name of tags(); track name) { <option [value]="name">{{ name }}</option> }
          </select>
        }
      </div>
      <div class="chips" role="group" aria-label="Saved views">
        @for (view of views(); track view.name) {
          <span class="view">
            <button type="button" class="toggle" (click)="apply(view)">{{ view.name }}</button>
            <button type="button" class="toggle" [attr.aria-label]="'Forget the view ' + view.name" (click)="forget(view)">×</button>
          </span>
        }
        @if (hasFilter()) {
          <form class="row" (ngSubmit)="saveView()">
            <input name="viewName" [(ngModel)]="viewName" aria-label="Name for this view" placeholder="Name this view" maxlength="30" autocomplete="off">
            <button appBtn size="sm" type="submit" [disabled]="!viewName.trim()">Save view</button>
          </form>
        }
      </div>
      <div class="list">
        @for (org of organisations(); track org.code) {
          <a class="line" [routerLink]="['/organisations/status']" [queryParams]="{ code: org.code }">
            <span class="who"><b>{{ org.displayName }}</b><span class="muted">{{ org.code }}@if (org.region) { · {{ org.region }} }@if (org.tags.length) { · {{ org.tags.join(', ') }} }</span></span>
            <span class="badge" [class.ok]="org.status === 'active'" [class.warn]="org.status === 'suspended'" [class.bad]="org.status === 'provisioning_failed' || org.status === 'closed'">{{ label(org.status) }}</span>
          </a>
        } @empty { <p class="muted" style="padding:12px">No organisation matches.</p> }
      </div>
      <op-pager [total]="total()" [offset]="offset()" [limit]="limit()" [shown]="organisations().length" (moved)="goto($event)" />
    }`,
})
export class FindScreen {
  readonly api = inject(OperatorApi);
  readonly organisations = signal<OperatorOrganisationSummary[]>([]);
  readonly counts = signal<OperatorOrganisationListContract['counts'] | null>(null);
  readonly total = signal(0);
  readonly offset = signal(0);
  readonly limit = signal(PAGE_SIZE);
  readonly tags = signal<string[]>([]);
  readonly views = signal<SavedView[]>(readViews());
  readonly error = signal('');
  readonly miss = signal('');
  readonly statuses = STATUSES;
  value = '';
  kind: 'code' | 'requestId' = 'code';
  viewName = '';
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  /** The filters, which Home's tiles and a saved view set through the address. */
  status = ((s) => ((STATUSES as readonly string[]).includes(s) ? s : ''))(this.route.snapshot.queryParamMap.get('status') ?? '');
  q = this.route.snapshot.queryParamMap.get('q') ?? '';
  tag = this.route.snapshot.queryParamMap.get('tag') ?? '';
  readonly typed = debounced(() => this.reload());

  constructor() {
    void this.load();
    if (this.api.can('status')) void this.api.tags().then((result) => this.tags.set(result.tags)).catch(() => undefined);
  }

  label(status: string): string { return organisationStatusLabel(status); }
  hasFilter(): boolean { return !!(this.q.trim() || this.status || this.tag); }

  chooseStatus(status: string): void { this.status = status; this.reload(); }
  goto(offset: number): void { this.offset.set(offset); void this.load(); }

  /** A change of filter starts again from the first page and keeps the filters in the address. */
  reload(): void {
    this.offset.set(0);
    void this.router.navigate([], { queryParams: { status: this.status || null, q: this.q.trim() || null, tag: this.tag || null }, queryParamsHandling: 'merge', replaceUrl: true });
    void this.load();
  }

  apply(view: SavedView): void {
    this.q = view.q; this.status = view.status; this.tag = view.tag;
    this.reload();
  }

  saveView(): void {
    const name = this.viewName.trim();
    if (!name) return;
    const next = [...this.views().filter((view) => view.name !== name), { name, q: this.q.trim(), status: this.status, tag: this.tag }].slice(-12);
    localStorage.setItem(VIEWS_KEY, JSON.stringify(next));
    this.views.set(next);
    this.viewName = '';
  }

  forget(view: SavedView): void {
    const next = this.views().filter((item) => item.name !== view.name);
    localStorage.setItem(VIEWS_KEY, JSON.stringify(next));
    this.views.set(next);
  }

  async load(): Promise<void> {
    this.error.set('');
    try {
      const result = await this.api.organisations({ q: this.q.trim(), status: this.status, tag: this.tag, limit: PAGE_SIZE, offset: this.offset() });
      this.organisations.set(result.organisations);
      this.counts.set(result.counts);
      this.total.set(result.total);
      this.limit.set(result.limit);
    } catch (error) { this.error.set(messageOf(error)); }
  }

  async find(): Promise<void> {
    const ref = this.value.trim();
    if (!ref) return;
    this.miss.set('');
    if (this.kind === 'requestId') {
      await this.router.navigate(['/organisations/status'], { queryParams: { requestId: ref } });
      return;
    }
    try {
      const status = await this.api.status({ code: ref.toLowerCase() });
      const org = status.organisation;
      if (!org) { this.miss.set(`No organisation has the code ${ref}. Check the spelling, or switch to Request ID.`); return; }
      await this.router.navigate(['/organisations/status'], { queryParams: { code: org.code } });
    } catch (error) {
      this.miss.set(messageOf(error));
    }
  }
}
