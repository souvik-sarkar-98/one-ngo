import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import {
  CLOSE_EXPORT_CHOICES,
  type OperatorCloseExportChoice, type OperatorInsightContract, type OperatorScheduleAction, type OperatorStatusContract,
} from '@onengo/platform/contracts';
import { Btn, FormProblems, PageHead } from '@onengo/web-kit';
import { OperatorApi, OperatorRequestError } from '../services/operator-api';
import { actionLabel, ago, impactSentence, invitationLabel, onboardingStateLabel, organisationStatusLabel, until } from '../services/labels';
import { clearPending, readStored, returnPath, savePending } from '../services/pending-step';
import { OrganisationEditCards } from './organisation-edit';
import { AdminLink } from './admin-link';
import { OrganisationNotes } from './organisation-notes';

const messageOf = (error: unknown): string => error instanceof Error ? error.message : 'The request failed.';
const problemsOf = (error: unknown): string[] => error instanceof OperatorRequestError ? error.problems : [];
const detailText = (detail: unknown): string => {
  if (!detail || typeof detail !== 'object' || !('reason' in detail)) return '';
  const reason = (detail as { reason?: unknown }).reason;
  return typeof reason === 'string' ? reason : '';
};

/** A typed `YYYY-MM-DD HH:mm` (a `T` also works) read as the operator's local time; undefined when it is not a real time. */
function parseRunAt(text: string): Date | undefined {
  const parts = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(text.trim());
  if (!parts) return undefined;
  const [year, month, day, hour, minute] = parts.slice(1).map(Number) as [number, number, number, number, number];
  const date = new Date(year, month - 1, day, hour, minute);
  const real = date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day && date.getHours() === hour && date.getMinutes() === minute;
  return real ? date : undefined;
}

type Sheet = '' | 'suspend' | 'reactivate' | 'close' | 'request-close' | 'schedule' | 'approve-onboarding' | 'reject-onboarding';

const EXPORT_LABELS: Record<OperatorCloseExportChoice, string> = {
  exported: 'The organisation exported its data',
  not_needed: 'The organisation does not need its data',
  declined: 'The organisation was offered its data and declined',
};

@Component({
  standalone: true, imports: [Btn, PageHead, FormsModule, FormProblems, RouterLink, OrganisationNotes, OrganisationEditCards, AdminLink],
  template: `<app-form-problems [message]="error()" [problems]="problems()" />
    @if (notice()) { <p class="notice ok" role="status">{{ notice() }}</p> }
    @if (status(); as value) {
      @if (value.organisation; as org) {
        <app-page-head [title]="org.displayName">
          <span class="badge" [class.ok]="org.status === 'active'" [class.warn]="org.status === 'suspended'" [class.bad]="org.status === 'closed' || org.status === 'provisioning_failed'">{{ orgLabel(org.status) }}</span>
        </app-page-head>
        <section class="card">
          <h2>Organisation</h2>
          <div class="kv">
            <div><b>Code</b><span>{{ org.code }}</span></div>
            <div><b>Legal name</b><span>{{ org.legalName || '—' }}</span></div>
            <div><b>Region</b><span>{{ org.region || '—' }}</span></div>
            <div><b>Opened</b><span>{{ when(org.createdAt) }}</span></div>
            @if (org.statusChangedAt) { <div><b>Status changed</b><span>{{ when(org.statusChangedAt) }}</span></div> }
            @if (insight(); as at) {
              <div><b>Administrator</b><span>@if (at.administrator) { {{ at.administrator.name }} · {{ at.administrator.email }} } @else { — }</span></div>
              <div><b>Members</b><span>{{ at.impact.activeMembers }} active of {{ at.impact.members }} · last sign-in {{ ago(at.impact.lastActivityAt) }}</span></div>
              <div><b>API keys</b><span>{{ at.impact.activeApiKeys }} active · {{ at.impact.openSessions }} open sessions</span></div>
              <div><b>Modules</b><span>{{ at.modules.length ? at.modules.join(', ') : 'None' }}</span></div>
              <div><b>Last export</b><span>{{ at.impact.lastExportAt ? ago(at.impact.lastExportAt) : 'Never' }}</span></div>
            }
          </div>
        </section>
        @if (org.status === 'closed') {
          <p class="notice info">This organisation is closed. Members cannot sign in, and it cannot be reopened from the console.</p>
        } @else {
          @if (insight()?.closeRequest; as asked) {
            <p class="notice info" role="status">
              <b>A close is waiting for a second operator.</b> {{ asked.requestedBy }} asked {{ when(asked.requestedAt) }}: “{{ asked.reason }}”.
              @if (api.can('close')) { <a routerLink="/approvals">Review it</a> }
            </p>
          }
          <section class="card"><h2>Lifecycle</h2>
            <p class="muted">{{ org.status === 'suspended' ? 'Members cannot sign in. Records are kept.' : 'Suspending stops members signing in and keeps every record. Closing is permanent.' }}</p>
            <div class="row">
              @if (org.status === 'active' && api.can('suspend')) { <button appBtn="danger" type="button" (click)="open('suspend')">Suspend</button> }
              @if (org.status === 'suspended' && api.can('reactivate')) { <button appBtn="primary" type="button" (click)="open('reactivate')">Reactivate</button> }
              @if ((org.status === 'suspended' || org.status === 'provisioning_failed') && api.can('close') && !insight()?.closeRequest) {
                @if (insight()?.closeNeedsApproval) {
                  <button appBtn="destructive" type="button" (click)="open('request-close')">Ask to close</button>
                } @else {
                  <button appBtn="destructive" type="button" (click)="open('close')">Close</button>
                }
              }
              @if (scheduleAction(); as plan) { <button appBtn type="button" (click)="open('schedule')">Schedule {{ plan }}</button> }
            </div>
            @if (insight()?.closeNeedsApproval && org.status !== 'closed') {
              <p class="muted">Closing is permanent, so a second operator must approve it.</p>
            }
          </section>
          @if (insight()?.schedules?.length) {
            <section class="card"><h2>Scheduled changes</h2>
              <div class="list">
                @for (item of insight()!.schedules; track item.id) {
                  <div class="line attn">
                    <span class="who">
                      <b>{{ item.action === 'suspend' ? 'Suspend' : 'Reactivate' }} {{ item.status === 'scheduled' ? until(item.runAt) : '' }}</b>
                      <span class="muted">{{ stamp(item.runAt) }} · {{ item.scheduledBy }} · “{{ item.reason }}”</span>
                      @if (item.failure) { <span class="muted">Did not run: {{ item.failure }}</span> }
                    </span>
                    <span class="row">
                      <span class="badge" [class.ok]="item.status === 'done'" [class.bad]="item.status === 'failed'">{{ scheduleStatus(item.status) }}</span>
                      @if (item.status === 'scheduled' && (api.can('suspend') || api.can('reactivate'))) {
                        <button appBtn size="sm" type="button" [attr.aria-label]="'Cancel the scheduled ' + item.action" (click)="cancelSchedule(item.id)">Cancel</button>
                      }
                    </span>
                  </div>
                }
              </div>
            </section>
          }
        }
        @if (api.can('sign_in') && org.status !== 'closed') {
          <section class="card"><h2>Sign-in</h2>
            <p class="muted">How members of this organisation sign in.</p>
            <div class="row"><span class="sp"></span><a routerLink="/organisations/sign-in" [queryParams]="{ code: org.code }">Change sign-in</a></div>
          </section>
        }
        @if (insight(); as at) {
          <op-organisation-notes [code]="org.code" [insight]="at" (changed)="loadInsight()" />
        }
        @if (api.can('onboard') && org.status !== 'closed') {
          <op-organisation-edit [code]="org.code" [active]="org.status === 'active'" [enabled]="insight()?.modules ?? []" (changed)="reload()" />
        }
      } @else {
        <app-page-head title="Onboarding request" />
        <p class="notice info">This request has not created an organisation yet.</p>
      }
      @if (value.onboarding; as request) {
        <section class="card"><h2>Onboarding</h2>
          <div class="kv">
            <div><b>Request</b><span>{{ request.requestId }}</span></div>
            <div><b>Code</b><span>{{ request.code }}</span></div>
            <div><b>Asked by</b><span>{{ request.requestedBy }} · {{ when(request.createdAt) }}</span></div>
            <div><b>State</b><span>{{ stateLabel(request.state) }}</span></div>
            @if (started(request.state)) {
              <div><b>Step</b><span>{{ request.step }}</span></div>
              <div><b>Administrator access</b><span>{{ invitationLabel(request.invitation) }}</span></div>
            }
          </div>
          @if (request.failure) { <p class="notice error" role="alert">{{ request.failure.message }}</p> }
          @if (request.state === 'awaiting_approval') {
            <p class="notice info" role="status">
              <b>Waiting for approval.</b> Nothing has been created yet.
              @if (request.approval?.expiresAt; as expires) { It lapses {{ until(expires) }}. }
              @if (requester(request)) { A different operator has to approve it. } @else if (api.can('onboard')) { Check the details, then approve or reject it. }
            </p>
          } @else if (request.state === 'rejected' || request.state === 'cancelled' || request.state === 'expired') {
            <p class="notice info" role="status">
              @if (request.state === 'rejected') { <b>Rejected</b> by {{ request.approval?.decidedBy }}@if (request.approval?.decisionReason) { : “{{ request.approval?.decisionReason }}” }. }
              @else if (request.state === 'cancelled') { <b>Withdrawn</b> by {{ request.requestedBy }}. }
              @else { <b>Lapsed</b> without a decision. }
              Nothing was created. The code {{ request.code }} stays reserved, so a corrected request needs a new code.
            </p>
          } @else if (request.approval?.decision === 'approved') {
            <p class="muted">Approved by {{ request.approval?.decidedBy }} {{ when(request.approval?.decidedAt ?? null) }}@if (request.approval?.decisionReason) { : “{{ request.approval?.decisionReason }}” }.</p>
          }
          <div class="row">
            @if (request.state === 'provisioning_failed' && api.can('retry')) { <button appBtn="primary" type="button" (click)="retry()">Retry</button> }
            @if (request.state === 'awaiting_approval' && api.can('onboard')) {
              @if (requester(request)) {
                <button appBtn type="button" (click)="withdraw(request.requestId)">Withdraw the request</button>
              } @else {
                <button appBtn="primary" type="button" (click)="open('approve-onboarding')">Approve and create</button>
                <button appBtn="destructive" type="button" (click)="open('reject-onboarding')">Reject</button>
              }
            }
          </div>
        </section>
        @if (request.state === 'active' && value.organisation?.status === 'active' && api.can('onboard')) { <op-admin-link [requestId]="request.requestId" /> }
      }
      @if (value.history.length) {
        <section class="card"><h2>History</h2>
          <div class="list">
            @for (entry of value.history; track entry.at + entry.action) {
              <div class="line"><span>{{ label(entry.action) }}</span><span class="muted">{{ entry.operator }} · {{ when(entry.at) }}</span></div>
              @if (detailText(entry.detail)) { <p class="muted">{{ detailText(entry.detail) }}</p> }
            }
          </div>
        </section>
      }
    }
    @if (sheet(); as action) {
      <section class="sheet" aria-labelledby="sheet-title">
        <h2 id="sheet-title">{{ sheetTitle(action) }}</h2>
        @if (stepUpReady()) { <p class="notice ok" role="status">Verification is complete. Confirm to finish.</p> }
        @if ((action === 'close' || action === 'request-close') && insight(); as at) {
          <p class="notice info">Closing ends access for: {{ impactText(at.impact) }}</p>
        }
        @if (action === 'request-close') {
          <label>What became of the organisation’s data?
            <select name="exportChoice" [(ngModel)]="exportChoice">
              <option value="" disabled [selected]="!exportChoice">Select what happens to the data</option>
              @for (choice of exportChoices; track choice) { <option [value]="choice">{{ exportLabel(choice) }}</option> }
            </select>
          </label>
        }
        @if (action === 'schedule') {
          <label>Run at (your local time)<input name="runAt" type="text" inputmode="numeric" autocomplete="off" placeholder="Enter date and time, for example 2026-12-31 18:30" [(ngModel)]="runAt"></label>
          @if (runAt.trim() && !runAtDate()) {
            <p class="notice error" role="alert">Write the date and time as YYYY-MM-DD HH:mm, for example 2026-12-31 18:30.</p>
          }
        }
        @if (action === 'approve-onboarding') {
          <p class="notice info">Approving creates {{ status()?.onboarding?.code }} now, as you. It needs a fresh two-factor check.</p>
        }
        <label>{{ action === 'approve-onboarding' ? 'Note (optional)' : 'Reason' }}<textarea placeholder="Enter a note or reason" name="reason" [(ngModel)]="reason"></textarea></label>
        @if (action === 'close' || action === 'request-close') { <label>Type {{ code() }} to confirm<input placeholder="Enter the code to confirm" name="confirm" [(ngModel)]="confirmCode" autocomplete="off"></label> }
        <div class="row">
          <button appBtn type="button" (click)="cancelSheet()">Cancel</button>
          <button type="button" [appBtn]="action === 'reactivate' || action === 'schedule' || action === 'approve-onboarding' ? 'primary' : 'destructive'" [disabled]="!canConfirm()" (click)="commit()">{{ action === 'request-close' ? 'Ask for approval' : 'Confirm' }}</button>
        </div>
      </section>
    }`,
})
export class StatusScreen {
  readonly api = inject(OperatorApi);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  readonly status = signal<OperatorStatusContract | null>(null);
  readonly insight = signal<OperatorInsightContract | null>(null);
  readonly error = signal('');
  readonly notice = signal('');
  readonly problems = signal<string[]>([]);
  readonly code = signal((this.route.snapshot.queryParamMap.get('code') ?? '').toLowerCase());
  readonly requestId = signal(this.route.snapshot.queryParamMap.get('requestId') ?? '');
  readonly sheet = signal<Sheet>('');
  readonly stepUpReady = signal(false);
  readonly exportChoices = CLOSE_EXPORT_CHOICES;
  reason = '';
  confirmCode = '';
  exportChoice: OperatorCloseExportChoice = 'exported';
  runAt = '';

  constructor() {
    const stepUpId = this.route.snapshot.queryParamMap.get('stepUpId');
    const pending = stepUpId ? readStored() : undefined;
    const kind = pending?.payload['kind'] as Sheet | undefined;
    // An approval is opened by request id, before any organisation exists, so the code may not be in the address.
    const sameRequest = !!this.requestId() && pending?.payload['requestId'] === this.requestId();
    if (pending && kind && (pending.target.toLowerCase() === this.code() || sameRequest)) {
      this.sheet.set(kind);
      this.reason = pending.payload['reason'] ?? '';
      this.runAt = pending.payload['runAt'] ?? '';
      this.exportChoice = (pending.payload['exportChoice'] as OperatorCloseExportChoice | undefined) ?? 'exported';
      this.stepUpReady.set(true);
    }
    void this.load();
  }

  when(value: string | null): string { return ago(value); }
  stamp(value: string): string { return new Date(value).toLocaleString(); }
  until = until;
  ago = ago;
  /** Whether provisioning has begun, so its step and administrator access mean something. */
  started(state: string): boolean { return !['awaiting_approval', 'rejected', 'cancelled', 'expired'].includes(state); }
  /** Whether this operator asked for the request, and so cannot decide it. The server enforces the same rule. */
  requester(request: { requestedById: string | null }): boolean {
    const me = this.api.session()?.operatorId;
    return !!me && request.requestedById === me;
  }
  orgLabel(status: string): string { return organisationStatusLabel(status); }
  stateLabel = onboardingStateLabel;
  invitationLabel = invitationLabel;
  detailText = detailText;
  label = actionLabel;
  impactText = impactSentence;
  exportLabel(choice: OperatorCloseExportChoice): string { return EXPORT_LABELS[choice]; }
  scheduleStatus(status: string): string { return ({ scheduled: 'Waiting', done: 'Done', failed: 'Did not run', cancelled: 'Cancelled' } as Record<string, string>)[status] ?? status; }

  /** The change that can be scheduled for this organisation now, if the operator may make it. */
  scheduleAction(): OperatorScheduleAction | '' {
    const status = this.status()?.organisation?.status;
    if (status === 'active' && this.api.can('suspend')) return 'suspend';
    if (status === 'suspended' && this.api.can('reactivate')) return 'reactivate';
    return '';
  }

  sheetTitle(sheet: Sheet): string {
    switch (sheet) {
      case 'approve-onboarding': return 'Approve this organisation';
      case 'reject-onboarding': return 'Reject this organisation';
      case 'request-close': return 'Ask to close this organisation';
      case 'schedule': return `Schedule ${this.scheduleAction() || 'a change'}`;
      case 'close': return 'Close this organisation';
      case 'suspend': return 'Suspend this organisation';
      default: return 'Reactivate this organisation';
    }
  }

  open(sheet: Exclude<Sheet, ''>): void { this.sheet.set(sheet); this.stepUpReady.set(false); this.reason = ''; this.confirmCode = ''; this.runAt = ''; }
  cancelSheet(): void { this.sheet.set(''); this.stepUpReady.set(false); clearPending(); }

  runAtDate(): Date | undefined { return parseRunAt(this.runAt); }

  canConfirm(): boolean {
    const sheet = this.sheet();
    if (sheet === 'approve-onboarding') return true;
    if ((sheet === 'close' || sheet === 'request-close') && this.confirmCode.trim().toLowerCase() !== this.code()) return false;
    if (sheet === 'schedule' && !this.runAtDate()) return false;
    return !!this.reason.trim();
  }

  async load(): Promise<void> {
    this.error.set(''); this.problems.set([]);
    try {
      this.status.set(await this.api.status({ code: this.code() || undefined, requestId: this.requestId() || undefined }));
      const code = this.status()?.organisation?.code;
      if (code && !this.code()) this.code.set(code);
      await this.loadInsight();
    } catch (error) { this.error.set(messageOf(error)); this.problems.set(problemsOf(error)); }
  }

  /** Reloads the numbers, tags, notes and schedules, which change without the status changing. */
  async loadInsight(): Promise<void> {
    const code = this.status()?.organisation?.code;
    if (!code) { this.insight.set(null); return; }
    try { this.insight.set(await this.api.insight(code)); } catch (error) { this.error.set(messageOf(error)); }
  }

  async reload(): Promise<void> { this.notice.set('Saved.'); await this.load(); }

  async retry(): Promise<void> {
    try { await this.api.retry(this.requestId() || this.status()?.onboarding?.requestId || ''); await this.load(); }
    catch (error) { this.error.set(messageOf(error)); }
  }

  async cancelSchedule(id: string): Promise<void> {
    this.error.set(''); this.notice.set('');
    try { await this.api.cancelSchedule(this.code(), id); this.notice.set('The scheduled change was cancelled.'); await this.loadInsight(); }
    catch (error) { this.error.set(messageOf(error)); }
  }

  /** Takes back a request the operator asked for. */
  async withdraw(requestId: string): Promise<void> {
    this.error.set(''); this.notice.set('');
    try { await this.api.cancelOnboarding(requestId); this.notice.set('The request was withdrawn. Its code stays reserved.'); await this.load(); }
    catch (error) { this.error.set(messageOf(error)); this.problems.set(problemsOf(error)); }
  }

  /** Approve (after a fresh two-factor check) or reject a new organisation that is waiting. */
  private async commitOnboarding(sheet: 'approve-onboarding' | 'reject-onboarding'): Promise<void> {
    const request = this.status()?.onboarding;
    if (!request || !this.canConfirm()) return;
    const target = request.code.toLowerCase();
    const stepUpId = this.route.snapshot.queryParamMap.get('stepUpId') ?? undefined;
    this.error.set(''); this.notice.set(''); this.problems.set([]);
    try {
      if (sheet === 'approve-onboarding') {
        if (this.api.stepUpRequired()) {
          const pending = stepUpId ? readStored() : undefined;
          const verified = !!stepUpId && pending?.action === 'onboard' && pending.target.toLowerCase() === target && pending.payload['kind'] === sheet;
          if (!stepUpId || !verified) {
            savePending({ action: 'onboard', target, payload: { kind: sheet, reason: this.reason, requestId: request.requestId } });
            await this.api.stepUp('onboard', target, returnPath());
            return;
          }
        }
        const note = this.reason.trim();
        const result = await this.api.approveOnboarding(request.requestId, { ...(note ? { reason: note } : {}), ...(stepUpId ? { stepUpId } : {}) });
        if (result.status === 'active') this.notice.set(`${request.code} was approved and onboarded.`);
        else this.error.set(result.failure?.message ?? `${request.code} was approved, but setting it up did not finish. Retry it from here.`);
      } else {
        await this.api.rejectOnboarding(request.requestId, this.reason.trim());
        this.notice.set(`${request.code} was rejected. Its code stays reserved.`);
      }
      clearPending();
      this.sheet.set('');
      this.stepUpReady.set(false);
      await this.router.navigate([], { queryParams: { stepUpId: null }, queryParamsHandling: 'merge' });
      await this.load();
    } catch (error) {
      this.stepUpReady.set(false);
      this.error.set(messageOf(error)); this.problems.set(problemsOf(error));
      await this.router.navigate([], { queryParams: { stepUpId: null }, queryParamsHandling: 'merge', replaceUrl: true });
    }
  }

  async commit(): Promise<void> {
    const sheet = this.sheet();
    if (sheet === 'approve-onboarding' || sheet === 'reject-onboarding') { await this.commitOnboarding(sheet); return; }
    const target = this.code();
    if (!sheet || !target || !this.canConfirm()) return;
    const stepAction: 'suspend' | 'reactivate' | 'close' = sheet === 'schedule' ? (this.scheduleAction() || 'suspend') : sheet === 'request-close' ? 'close' : sheet;
    const stepUpId = this.route.snapshot.queryParamMap.get('stepUpId') ?? undefined;
    try {
      if (this.api.stepUpRequired()) {
        const pending = stepUpId ? readStored() : undefined;
        const verified = !!stepUpId && pending?.action === stepAction && pending.target.toLowerCase() === target && pending.payload['kind'] === sheet;
        if (!stepUpId || !verified) {
          savePending({ action: stepAction, target, payload: { kind: sheet, reason: this.reason, runAt: this.runAt, exportChoice: this.exportChoice } });
          await this.api.stepUp(stepAction, target, returnPath());
          return;
        }
      }
      const stepUp = stepUpId ? { stepUpId } : {};
      if (sheet === 'schedule') {
        await this.api.schedule(target, { action: stepAction as OperatorScheduleAction, runAt: (this.runAtDate() ?? new Date(this.runAt)).toISOString(), reason: this.reason.trim(), ...stepUp });
        this.notice.set('The change is scheduled. It runs as you, and only if you still hold the action then.');
      } else if (sheet === 'request-close') {
        await this.api.requestClose(target, { reason: this.reason.trim(), exportChoice: this.exportChoice, ...stepUp });
        this.notice.set('The close is waiting for a second operator to approve it.');
      } else {
        await this.api.lifecycle(stepAction, target, { reason: this.reason, ...stepUp });
      }
      clearPending();
      this.sheet.set('');
      this.stepUpReady.set(false);
      await this.router.navigate([], { queryParams: { stepUpId: null }, queryParamsHandling: 'merge' });
      await this.load();
    } catch (error) {
      // The server spends a step-up whatever the outcome, so the operator verifies again for the next try.
      this.stepUpReady.set(false);
      this.error.set(messageOf(error)); this.problems.set(problemsOf(error));
      await this.router.navigate([], { queryParams: { stepUpId: null }, queryParamsHandling: 'merge', replaceUrl: true });
    }
  }
}
