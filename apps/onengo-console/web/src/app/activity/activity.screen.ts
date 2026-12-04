import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import type { OperatorAccountContract, OperatorActivityEntryContract } from '@onengo/platform/contracts';
import { Btn, FormProblems, PageHead } from '@onengo/web-kit';
import { OperatorApi, OperatorRequestError, type ActivityFilters } from '../services/operator-api';
import { actionLabel, actionOptions, actionTone } from '../services/labels';

const messageOf = (error: unknown): string => error instanceof Error ? error.message : 'The request failed.';
const problemsOf = (error: unknown): string[] => error instanceof OperatorRequestError ? error.problems : [];

/** Rows on a page, and rows in one CSV file. The server stops a file at the second number. */
export const PAGE_SIZE = 50;
export const CSV_LIMIT = 5000;

type Range = 'today' | '7' | '30' | 'all';
type Tab = 'operator' | 'security';

@Component({
  standalone: true, imports: [Btn, PageHead, FormsModule, FormProblems, RouterLink],
  template: `<app-page-head title="Activity" />
    @if (!api.can('audit')) { <p class="notice info">Reading activity needs the Read activity action.</p> }
    @else {
      <nav class="tabs" aria-label="Activity">
        <a href="#" [class.on]="tab() === 'operator'" (click)="choose($event, 'operator')">Operator actions</a>
        <a href="#" [class.on]="tab() === 'security'" (click)="choose($event, 'security')">Security events</a>
      </nav>
      <p class="intro">
        @if (tab() === 'operator') { Everything operators did in the console, newest first. Entries cannot be changed or deleted. }
        @else { Console sign-ins that were refused, and sign-in requests that hit the rate limit. A subject is shown only as a short hash. }
      </p>
      <div class="search"><span aria-hidden="true">⌕</span><input name="q" [(ngModel)]="q" [placeholder]="tab() === 'operator' ? 'Search by operator, organisation or action' : 'Search security events'" (ngModelChange)="typed()"></div>
      @if (tab() === 'operator') {
        <div class="grid">
          <label>What<select name="action" [(ngModel)]="action" (ngModelChange)="reload()">
            <option value="">All actions</option>
            @for (option of options; track option.value) { <option [value]="option.value">{{ option.label }}</option> }
          </select></label>
          <label>Organisation code<input name="organisation" [(ngModel)]="organisation" placeholder="e.g. riverbank" autocomplete="off" (ngModelChange)="typed()"></label>
          @if (operators().length) {
            <label>Operator<select name="operator" [(ngModel)]="operator" (ngModelChange)="reload()">
              <option value="">Everyone</option>
              @for (person of operators(); track person.id) { <option [value]="person.id">{{ person.displayName }}</option> }
            </select></label>
          }
        </div>
      }
      <div class="chips">
        <button type="button" class="toggle" [class.on]="range === 'today'" (click)="setRange('today')">Today</button>
        <button type="button" class="toggle" [class.on]="range === '7'" (click)="setRange('7')">7 days</button>
        <button type="button" class="toggle" [class.on]="range === '30'" (click)="setRange('30')">30 days</button>
        <button type="button" class="toggle" [class.on]="range === 'all'" (click)="setRange('all')">All</button>
      </div>
      <app-form-problems [message]="error()" [problems]="problems()" />
      @if (tab() === 'operator') {
        <table class="wide">
          <thead><tr><th>Time</th><th>Who</th><th>What</th><th>On</th></tr></thead>
          <tbody>
            @for (entry of entries(); track entry.id) {
              <tr class="click" (click)="open(entry)">
                <td>{{ when(entry.at) }}</td><td>{{ entry.operator }}</td>
                <td><span class="badge" [class.ok]="tone(entry.action) === 'ok'" [class.warn]="tone(entry.action) === 'warn'" [class.bad]="tone(entry.action) === 'bad'">{{ label(entry.action) }}</span></td>
                <td>{{ entry.organisation || entry.requestId || '—' }}</td>
              </tr>
            } @empty { <tr><td colspan="4">No activity matches.</td></tr> }
          </tbody>
        </table>
      } @else {
        <table class="wide">
          <thead><tr><th>Time</th><th>Event</th><th>Reason</th><th>Client</th><th>Subject (hash)</th></tr></thead>
          <tbody>
            @for (entry of entries(); track entry.id) {
              <tr class="click" (click)="open(entry)">
                <td>{{ when(entry.at) }}</td>
                <td><span class="badge" [class.warn]="tone(entry.action) === 'warn'" [class.bad]="tone(entry.action) === 'bad'">{{ label(entry.action) }}</span></td>
                <td>{{ fact(entry, 'reason') }}</td><td>{{ fact(entry, 'client') }}</td><td><code>{{ fact(entry, 'subject') }}</code></td>
              </tr>
            } @empty { <tr><td colspan="5">No security events match.</td></tr> }
          </tbody>
        </table>
      }
      <div class="rows list">
        @for (entry of entries(); track entry.id) {
          <button type="button" class="line" (click)="open(entry)"><span>{{ label(entry.action) }}<br><span class="muted">{{ entry.operator }}{{ entry.organisation ? ' · ' + entry.organisation : '' }}</span></span><span class="muted">{{ when(entry.at) }}</span></button>
        }
      </div>
      <div class="pager">
        <span>{{ summary() }}</span>
        <span class="pages">
          <button appBtn size="sm" type="button" [disabled]="offset() === 0" (click)="page(-1)">Previous</button>
          <button appBtn size="sm" type="button" [disabled]="offset() + entries().length >= total()" (click)="page(1)">Next</button>
        </span>
      </div>
      @if (selected(); as entry) {
        <section class="sheet">
          <h2>{{ label(entry.action) }}</h2>
          <div class="kv">
            <div><b>When</b><span>{{ when(entry.at) }}</span></div>
            <div><b>Operator</b><span>{{ entry.operator }}</span></div>
            @if (entry.organisation) { <div><b>Organisation</b><span><a routerLink="/organisations/status" [queryParams]="{ code: entry.organisation }">{{ entry.organisation }}</a></span></div> }
            <div><b>Permission</b><span>{{ entry.permission || '—' }}</span></div>
            <div><b>Request</b><span>{{ entry.requestId || '—' }}</span></div>
            <div><b>Provider</b><code>{{ entry.issuer || '—' }}</code></div>
            <div><b>Subject</b><code>{{ entry.subject || '—' }}</code></div>
          </div>
          @if (facts(entry).length) {
            <h3 class="cap">What happened</h3>
            <div class="kv">@for (pair of facts(entry); track pair[0]) { <div><b>{{ pair[0] }}</b><span>{{ pair[1] }}</span></div> }</div>
          }
          @if (entry.detail) {
            <button appBtn size="sm" type="button" (click)="raw.set(!raw())">{{ raw() ? 'Hide' : 'Show' }} technical details</button>
            @if (raw()) { <pre>{{ json(entry.detail) }}</pre> }
          }
          <div class="row"><button appBtn type="button" (click)="selected.set(null)">Close</button></div>
        </section>
      }
      @if (exporting()) {
        <section class="sheet">
          <h2>Download CSV</h2>
          @if (total() > csvLimit) {
            <p class="notice info">{{ total() }} entries match, but a file holds at most {{ csvLimit }}. Narrow the dates or add a filter, or download the newest {{ csvLimit }}. The file will say it is cut short.</p>
          } @else { <p>{{ total() }} {{ total() === 1 ? 'entry matches' : 'entries match' }} the current filters. Times in the file are UTC.</p> }
          <div class="row">
            <button appBtn type="button" (click)="exporting.set(false)">{{ total() > csvLimit ? 'Narrow filters' : 'Cancel' }}</button>
            <button appBtn="primary" type="button" (click)="download()">{{ total() > csvLimit ? 'Download newest ' + csvLimit : 'Download' }}</button>
          </div>
        </section>
      } @else {
        <div class="row"><span class="sp"></span><button appBtn type="button" (click)="exporting.set(true)">Download CSV</button></div>
      }
    }`,
})
export class ActivityScreen {
  readonly api = inject(OperatorApi);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  readonly entries = signal<OperatorActivityEntryContract[]>([]);
  readonly total = signal(0);
  readonly offset = signal(0);
  readonly selected = signal<OperatorActivityEntryContract | null>(null);
  readonly operators = signal<OperatorAccountContract[]>([]);
  readonly tab = signal<Tab>(this.route.snapshot.queryParamMap.get('tab') === 'security' ? 'security' : 'operator');
  readonly raw = signal(false);
  readonly exporting = signal(false);
  readonly error = signal('');
  readonly problems = signal<string[]>([]);
  readonly options = actionOptions();
  readonly csvLimit = CSV_LIMIT;
  q = '';
  action = '';
  organisation = this.route.snapshot.queryParamMap.get('organisation') ?? '';
  operator = '';
  from = '';
  to = '';
  range: Range = '30';
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    this.setRange('30');
    if (this.api.can('operators')) void this.api.operators({ status: 'active' }).then((list) => this.operators.set(list.operators)).catch(() => undefined);
  }

  label = actionLabel;
  tone = actionTone;
  when(value: string): string { return new Date(value).toLocaleString(); }
  json(value: unknown): string { return JSON.stringify(value, null, 2); }
  open(entry: OperatorActivityEntryContract): void { this.raw.set(false); this.selected.set(entry); }

  /** One value from an entry's detail, shown as text. */
  fact(entry: OperatorActivityEntryContract, key: string): string {
    const detail = entry.detail && typeof entry.detail === 'object' ? (entry.detail as Record<string, unknown>) : {};
    const value = detail[key];
    return value === undefined || value === null || value === '' ? '—' : String(value);
  }

  /** The simple fields of an entry's detail as label and text, so the common case needs no JSON. */
  facts(entry: OperatorActivityEntryContract): [string, string][] {
    const detail = entry.detail && typeof entry.detail === 'object' ? (entry.detail as Record<string, unknown>) : {};
    return Object.entries(detail)
      .filter((pair): pair is [string, string | number | boolean] => ['string', 'number', 'boolean'].includes(typeof pair[1]) && pair[1] !== '')
      .map(([key, value]) => [key.replace(/([A-Z])/g, ' $1').replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase()), String(value)]);
  }

  summary(): string {
    const total = this.total();
    if (!total) return 'No entries';
    return `Showing ${this.offset() + 1}–${this.offset() + this.entries().length} of ${total}`;
  }

  choose(event: Event, tab: Tab): void {
    event.preventDefault();
    if (this.tab() === tab) return;
    this.tab.set(tab);
    this.selected.set(null);
    void this.router.navigate([], { queryParams: { tab: tab === 'security' ? 'security' : null }, queryParamsHandling: 'merge', replaceUrl: true });
    this.reload();
  }

  setRange(range: Range): void {
    this.range = range;
    const today = new Date();
    const day = (date: Date) => date.toISOString().slice(0, 10);
    if (range === 'all') { this.from = ''; this.to = ''; }
    else {
      const start = new Date(today);
      if (range === '7') start.setDate(start.getDate() - 6);
      if (range === '30') start.setDate(start.getDate() - 29);
      this.from = day(start);
      this.to = day(today);
    }
    this.reload();
  }

  /** Waits for the typing to pause, so the server is not asked on every key. */
  typed(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.reload(), 250);
  }

  /** A change of filter starts again from the first page. */
  reload(): void {
    this.offset.set(0);
    void this.load();
  }

  page(direction: 1 | -1): void {
    this.offset.set(Math.max(0, this.offset() + direction * PAGE_SIZE));
    void this.load();
  }

  private query(): ActivityFilters {
    const security = this.tab() === 'security';
    return {
      q: this.q.trim(), kind: security ? 'security' : 'operator', from: this.from, to: this.to ? `${this.to}T23:59:59.999Z` : '',
      ...(security ? {} : { action: this.action, organisation: this.organisation.trim(), operator: this.operator }),
    };
  }

  async load(): Promise<void> {
    this.error.set(''); this.problems.set([]);
    try {
      const result = await this.api.activity({ ...this.query(), limit: PAGE_SIZE, offset: this.offset() });
      this.entries.set(result.entries);
      this.total.set(result.total);
    } catch (error) { this.error.set(messageOf(error)); this.problems.set(problemsOf(error)); }
  }

  async download(): Promise<void> {
    try {
      const csv = await this.api.activityCsv(this.query());
      const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = this.tab() === 'security' ? 'console-security-events.csv' : 'operator-activity.csv';
      link.click();
      URL.revokeObjectURL(url);
      this.exporting.set(false);
    } catch (error) { this.error.set(messageOf(error)); }
  }
}
