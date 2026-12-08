import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import type { OperatorApprovalsContract, OperatorCloseRequestContract } from '@onengo/platform/contracts';
import { Btn, FormProblems, PageHead } from '@onengo/web-kit';
import { OperatorApi, OperatorRequestError } from '../services/operator-api';
import { ago, impactSentence, until } from '../services/labels';
import { clearPending, readStored, returnPath, savePending } from '../services/pending-step';

const messageOf = (error: unknown): string => error instanceof Error ? error.message : 'The request failed.';
const problemsOf = (error: unknown): string[] => error instanceof OperatorRequestError ? error.problems : [];
const EXPORT: Record<string, string> = { exported: 'Data exported', not_needed: 'Data not needed', declined: 'Data offered and declined' };
const OUTCOME: Record<string, string> = { approved: 'Approved', rejected: 'Rejected', cancelled: 'Withdrawn', expired: 'Expired', pending: 'Waiting' };

/**
 * Close requests waiting for a second operator. Closing is permanent, so the person who asked cannot be the person who
 * agrees. Approving needs a fresh two-factor check for the organisation; the close then runs under the approver's name.
 */
@Component({
  standalone: true, imports: [Btn, PageHead, FormsModule, FormProblems, RouterLink],
  template: `<app-page-head title="Approvals">
      <button pageHeadActions appBtn size="sm" type="button" (click)="load()">Refresh</button>
    </app-page-head>
    <p class="intro">Closing an organisation is permanent, so a second operator must agree. A request lapses after three days.</p>
    <app-form-problems [message]="error()" [problems]="problems()" />
    @if (notice()) { <p class="notice ok" role="status">{{ notice() }}</p> }
    @if (view(); as data) {
      <h2 class="cap">Waiting</h2>
      <div class="list">
        @for (item of data.pending; track item.id) {
          <div class="line attn">
            <span class="who">
              <b>{{ item.displayName }} <span class="muted">{{ item.code }}</span></b>
              <span class="muted">Asked by {{ item.requestedBy }}{{ mine(item) ? ' (you)' : '' }} {{ ago(item.requestedAt) }} · lapses {{ until(item.expiresAt) }}</span>
              <span class="muted">Reason: {{ item.reason }} · {{ exportLabel(item.exportChoice) }}</span>
              <span class="muted">Ends access for: {{ impact(item) }}</span>
            </span>
            <span class="row">
              <a class="open" routerLink="/organisations/status" [queryParams]="{ code: item.code }">Open</a>
              @if (mine(item)) {
                <button appBtn size="sm" type="button" (click)="withdraw(item)">Withdraw</button>
              } @else {
                <button appBtn size="sm" type="button" (click)="start(item, 'reject')">Reject</button>
                <button appBtn="destructive" size="sm" type="button" (click)="start(item, 'approve')">Approve</button>
              }
            </span>
          </div>
        } @empty { <p class="muted" style="padding:12px">No close is waiting.</p> }
      </div>
      @if (choice(); as pick) {
        <section class="sheet" aria-labelledby="decision-title">
          <h2 id="decision-title">{{ pick.kind === 'approve' ? 'Approve closing ' : 'Reject closing ' }}{{ pick.item.displayName }}</h2>
          @if (pick.kind === 'approve') {
            <p class="notice info">Approving closes the organisation now, and it cannot be reopened from the console. {{ impact(pick.item) }}</p>
            @if (stepUpReady()) { <p class="notice ok" role="status">Verification is complete. Confirm to close.</p> }
            <label>Type {{ pick.item.code }} to confirm<input placeholder="Enter the code to confirm" name="confirm" [(ngModel)]="confirmCode" autocomplete="off"></label>
          }
          <label>{{ pick.kind === 'approve' ? 'Note (optional)' : 'Reason' }}<textarea placeholder="Enter a note" name="note" rows="2" [(ngModel)]="note"></textarea></label>
          <div class="row">
            <button appBtn type="button" (click)="stop()">Cancel</button>
            <button appBtn [appBtn]="pick.kind === 'approve' ? 'destructive' : 'primary'" type="button" [disabled]="!canDecide(pick)" (click)="decide(pick)">{{ pick.kind === 'approve' ? 'Approve and close' : 'Reject' }}</button>
          </div>
        </section>
      }
      <h2 class="cap">Decided in the last 30 days</h2>
      <div class="list">
        @for (item of data.recent; track item.id) {
          <div class="line attn">
            <span class="who">
              <b>{{ item.displayName }} <span class="muted">{{ item.code }}</span></b>
              <span class="muted">Asked by {{ item.requestedBy }} · “{{ item.reason }}”</span>
              @if (item.decidedBy) { <span class="muted">{{ outcome(item.status) }} by {{ item.decidedBy }} {{ ago(item.decidedAt) }}@if (item.decisionReason) { : “{{ item.decisionReason }}” }</span> }
              @else { <span class="muted">{{ outcome(item.status) }} {{ ago(item.decidedAt) }}</span> }
            </span>
            <span class="badge" [class.ok]="item.status === 'approved'" [class.warn]="item.status === 'rejected' || item.status === 'cancelled'" [class.bad]="item.status === 'expired'">{{ outcome(item.status) }}</span>
          </div>
        } @empty { <p class="muted" style="padding:12px">Nothing was decided recently.</p> }
      </div>
    }`,
})
export class ApprovalsScreen {
  readonly api = inject(OperatorApi);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  readonly view = signal<OperatorApprovalsContract | null>(null);
  readonly error = signal('');
  readonly problems = signal<string[]>([]);
  readonly notice = signal('');
  readonly stepUpReady = signal(false);
  readonly choice = signal<{ kind: 'approve' | 'reject'; item: OperatorCloseRequestContract } | null>(null);
  note = '';
  confirmCode = '';
  private restored: { id: string; note: string } | undefined;

  constructor() {
    const stepUpId = this.route.snapshot.queryParamMap.get('stepUpId');
    const pending = stepUpId ? readStored() : undefined;
    if (pending?.action === 'close' && pending.payload['kind'] === 'approve') {
      this.restored = { id: pending.payload['id'] ?? '', note: pending.payload['note'] ?? '' };
    }
    void this.load();
  }

  ago = ago;
  until = until;
  mine(item: OperatorCloseRequestContract): boolean { return item.requestedById === this.api.session()?.operatorId; }
  impact(item: OperatorCloseRequestContract): string { return impactSentence(item.impact); }
  exportLabel(choice: string): string { return EXPORT[choice] ?? choice; }
  outcome(status: string): string { return OUTCOME[status] ?? status; }

  async load(): Promise<void> {
    this.error.set(''); this.problems.set([]);
    try {
      const view = await this.api.approvals();
      this.view.set(view);
      if (this.restored) {
        const item = view.pending.find((entry) => entry.id === this.restored!.id);
        if (item) { this.choice.set({ kind: 'approve', item }); this.note = this.restored.note; this.confirmCode = item.code; this.stepUpReady.set(true); }
        this.restored = undefined;
      }
    } catch (error) { this.error.set(messageOf(error)); this.problems.set(problemsOf(error)); }
  }

  start(item: OperatorCloseRequestContract, kind: 'approve' | 'reject'): void {
    this.choice.set({ kind, item }); this.note = ''; this.confirmCode = ''; this.stepUpReady.set(false);
  }
  stop(): void { this.choice.set(null); this.stepUpReady.set(false); clearPending(); }

  canDecide(pick: { kind: 'approve' | 'reject'; item: OperatorCloseRequestContract }): boolean {
    if (pick.kind === 'reject') return !!this.note.trim();
    return this.confirmCode.trim().toLowerCase() === pick.item.code;
  }

  async withdraw(item: OperatorCloseRequestContract): Promise<void> {
    this.error.set(''); this.notice.set('');
    try { await this.api.cancelClose(item.id); this.notice.set('Your close request was withdrawn.'); await this.load(); }
    catch (error) { this.error.set(messageOf(error)); }
  }

  async decide(pick: { kind: 'approve' | 'reject'; item: OperatorCloseRequestContract }): Promise<void> {
    if (!this.canDecide(pick)) return;
    this.error.set(''); this.problems.set([]); this.notice.set('');
    try {
      if (pick.kind === 'reject') {
        await this.api.rejectClose(pick.item.id, this.note.trim());
        this.notice.set(`The request to close ${pick.item.displayName} was rejected.`);
      } else {
        const stepUpId = this.route.snapshot.queryParamMap.get('stepUpId') ?? undefined;
        if (this.api.stepUpRequired()) {
          const pending = stepUpId ? readStored() : undefined;
          const verified = !!stepUpId && pending?.action === 'close' && pending.target.toLowerCase() === pick.item.code && pending.payload['id'] === pick.item.id;
          if (!stepUpId || !verified) {
            savePending({ action: 'close', target: pick.item.code, payload: { kind: 'approve', id: pick.item.id, note: this.note } });
            await this.api.stepUp('close', pick.item.code, returnPath());
            return;
          }
        }
        await this.api.approveClose(pick.item.id, { reason: this.note.trim() || undefined, ...(stepUpId ? { stepUpId } : {}) });
        this.notice.set(`${pick.item.displayName} is closed.`);
      }
      clearPending();
      this.choice.set(null); this.stepUpReady.set(false);
      await this.router.navigate([], { queryParams: { stepUpId: null }, queryParamsHandling: 'merge', replaceUrl: true });
      await this.load();
    } catch (error) {
      this.stepUpReady.set(false);
      this.error.set(messageOf(error)); this.problems.set(problemsOf(error));
      await this.router.navigate([], { queryParams: { stepUpId: null }, queryParamsHandling: 'merge', replaceUrl: true });
      await this.load();
    }
  }
}