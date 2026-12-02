import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import type { OperatorOnboardingListContract, OperatorOnboardingSummary } from '@onengo/platform/contracts';
import { Btn, FormProblems, PageHead } from '@onengo/web-kit';
import { OperatorApi } from '../services/operator-api';
import { ago, invitationLabel, onboardingStateLabel, until } from '../services/labels';
import { debounced, Pager } from '../shared/pager';
import { OrganisationTabs } from './tabs';

const messageOf = (error: unknown): string => error instanceof Error ? error.message : 'The request failed.';

type Group = '' | 'awaiting_approval' | 'in_progress' | 'failed' | 'completed' | 'ended';
const PAGE_SIZE = 50;
const GROUPS: readonly Group[] = ['', 'awaiting_approval', 'in_progress', 'failed', 'completed', 'ended'];

/** Every onboarding request, so a failed one can be found and retried without knowing its request ID. */
@Component({
  standalone: true, imports: [Btn, FormProblems, FormsModule, OrganisationTabs, PageHead, Pager, RouterLink],
  template: `<app-page-head title="Organisations">
      @if (api.can('onboard')) { <a pageHeadActions appBtn="primary" size="sm" routerLink="/organisations/onboard">Onboard an organisation</a> }
    </app-page-head>
    <op-organisation-tabs active="requests" />
    <p class="intro">Every request to open an organisation, newest first. A failed request can be retried from here.</p>
    <div class="search"><span aria-hidden="true">⌕</span><input name="q" [(ngModel)]="q" aria-label="Search onboarding requests" placeholder="Search by request ID, organisation code or requester" (ngModelChange)="typed()"></div>
    <div class="chips">
      <button type="button" class="toggle" [class.on]="group() === ''" (click)="choose('')">All {{ counts()?.all ?? '' }}</button>
      <button type="button" class="toggle" [class.on]="group() === 'awaiting_approval'" (click)="choose('awaiting_approval')">Awaiting approval {{ counts()?.awaitingApproval ?? '' }}</button>
      <button type="button" class="toggle" [class.on]="group() === 'in_progress'" (click)="choose('in_progress')">In progress {{ counts()?.inProgress ?? '' }}</button>
      <button type="button" class="toggle" [class.on]="group() === 'failed'" (click)="choose('failed')">Failed {{ counts()?.failed ?? '' }}</button>
      <button type="button" class="toggle" [class.on]="group() === 'completed'" (click)="choose('completed')">Completed {{ counts()?.completed ?? '' }}</button>
      <button type="button" class="toggle" [class.on]="group() === 'ended'" (click)="choose('ended')">Rejected or lapsed {{ counts()?.ended ?? '' }}</button>
    </div>
    <app-form-problems [message]="error()" />
    @if (notice()) { <p class="notice ok">{{ notice() }}</p> }
    <div class="list">
      @for (row of requests(); track row.requestId) {
        <div class="line attn">
          <span class="who">
            <b>{{ row.displayName || row.code }} <span class="muted">{{ row.code }}</span></b>
            <span class="muted">{{ row.requestId }} · {{ row.requestedBy }} · {{ when(row.createdAt) }}</span>
            @if (row.failureMessage) { <span class="muted">Failed at “{{ row.step }}”: {{ row.failureMessage }}</span> }
            @if (row.approvalExpiresAt) { <span class="muted">Waiting for a different operator. It lapses {{ until(row.approvalExpiresAt) }}.</span> }
          </span>
          <span class="row">
            <span class="badge" [class.ok]="row.state === 'active'" [class.warn]="row.state === 'awaiting_approval'" [class.bad]="row.state === 'provisioning_failed' || row.state === 'rejected'">{{ state(row.state) }}</span>
            @if (hasAdministratorAccess(row.state)) {
              <span class="badge" [class.warn]="row.invitation === 'failed'">Administrator access: {{ invitation(row.invitation) }}</span>
            }
            @if (row.state === 'provisioning_failed' && api.can('retry')) {
              <button appBtn="primary" size="sm" type="button" [disabled]="busy() === row.requestId" (click)="retry(row)">Retry</button>
            }
            <a class="open" routerLink="/organisations/status" [queryParams]="{ requestId: row.requestId }">Open</a>
          </span>
        </div>
      } @empty { <p class="muted" style="padding:12px">No onboarding request matches.</p> }
    </div>
    <op-pager [total]="total()" [offset]="offset()" [limit]="limit()" [shown]="requests().length" (moved)="goto($event)" />`,
})
export class RequestsScreen {
  readonly api = inject(OperatorApi);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  readonly requests = signal<OperatorOnboardingSummary[]>([]);
  readonly counts = signal<OperatorOnboardingListContract['counts'] | null>(null);
  readonly total = signal(0);
  readonly offset = signal(0);
  readonly limit = signal(PAGE_SIZE);
  readonly group = signal<Group>(this.initialGroup());
  readonly error = signal('');
  readonly notice = signal('');
  readonly busy = signal('');
  q = '';
  readonly typed = debounced(() => { this.offset.set(0); void this.load(); });
  constructor() { void this.load(); }

  state = onboardingStateLabel;
  invitation = invitationLabel;
  until = until;
  /** A request that never started has no administrator access to describe. */
  hasAdministratorAccess(state: string): boolean { return !['awaiting_approval', 'rejected', 'cancelled', 'expired'].includes(state); }
  when(value: string): string { return ago(value); }

  private initialGroup(): Group {
    const value = this.route.snapshot.queryParamMap.get('state') ?? '';
    return (GROUPS as readonly string[]).includes(value) ? value as Group : '';
  }

  choose(group: Group): void {
    this.group.set(group);
    this.offset.set(0);
    void this.router.navigate([], { queryParams: { state: group || null }, queryParamsHandling: 'merge', replaceUrl: true });
    void this.load();
  }

  goto(offset: number): void { this.offset.set(offset); void this.load(); }

  async load(): Promise<void> {
    this.error.set('');
    try {
      const result = await this.api.onboardingRequests({ q: this.q.trim(), state: this.group(), limit: PAGE_SIZE, offset: this.offset() });
      this.requests.set(result.requests);
      this.counts.set(result.counts);
      this.total.set(result.total);
      this.limit.set(result.limit);
    } catch (error) { this.error.set(messageOf(error)); }
  }

  async retry(row: OperatorOnboardingSummary): Promise<void> {
    this.busy.set(row.requestId); this.notice.set(''); this.error.set('');
    try {
      await this.api.retry(row.requestId);
      this.notice.set(`Retried ${row.code}.`);
      await this.load();
    } catch (error) { this.error.set(messageOf(error)); }
    finally { this.busy.set(''); }
  }
}
