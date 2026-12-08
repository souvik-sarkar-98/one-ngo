import { Component, computed, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import {
  CONSOLE_ACTIONS, OPERATOR_ROLE_TEMPLATES, roleOf,
  type OperatorAccountContract, type OperatorActionContract, type OperatorDetailContract, type OperatorInvitationContract, type OperatorListContract,
} from '@onengo/platform/contracts';
import { Btn, FormProblems, PageHead } from '@onengo/web-kit';
import { OperatorApi, OperatorRequestError } from '../services/operator-api';
import { actionLabel, ago, until } from '../services/labels';
import { debounced, Pager } from '../shared/pager';
import { clearPending, readPending, readStored, returnPath, savePending } from '../services/pending-step';

const LABELS: Record<OperatorActionContract, string> = {
  status: 'Look up organisations', onboard: 'Onboard', retry: 'Retry onboarding', suspend: 'Suspend',
  reactivate: 'Reactivate', close: 'Close', sign_in: 'Change sign-in', operators: 'Manage operators', audit: 'Read activity',
};
const messageOf = (error: unknown): string => error instanceof Error ? error.message : 'The request failed.';
const problemsOf = (error: unknown): string[] => error instanceof OperatorRequestError ? error.problems : [];
const isAction = (value: string): value is OperatorActionContract => (CONSOLE_ACTIONS as readonly string[]).includes(value);

const PAGE_SIZE = 50;

/** The one-click role buttons shared by Add operator, Invite and the detail page's action editor. */
@Component({
  selector: 'op-role-picker',
  standalone: true,
  template: `<div class="chips" role="group" aria-label="Start from a role">
      @for (role of roles; track role.key) {
        <button type="button" class="toggle" [class.on]="current() === role.key" [attr.aria-pressed]="current() === role.key" [attr.title]="role.description" (click)="pick.emit([...role.actions])">{{ role.label }}</button>
      }
    </div>
    <p class="muted">{{ describe() }}</p>`,
})
export class RolePicker {
  readonly roles = OPERATOR_ROLE_TEMPLATES;
  readonly actions = input<readonly OperatorActionContract[]>([]);
  readonly pick = output<OperatorActionContract[]>();
  current(): string { return roleOf(this.actions())?.key ?? ''; }
  describe(): string { return roleOf(this.actions())?.description ?? 'A custom set of actions. Pick a role to start again, or tick the actions below.'; }
}

@Component({
  standalone: true, imports: [Btn, PageHead, FormsModule, FormProblems, RouterLink, RolePicker, Pager],
  template: `<app-page-head title="Operators">
      @if (api.can('operators')) {
        <span pageHeadActions class="row">
          <button appBtn size="sm" type="button" (click)="startInvite()">Invite by email</button>
          <button appBtn="primary" size="sm" type="button" (click)="startAdd()">Add operator</button>
        </span>
      }
    </app-page-head>
    @if (!api.can('operators')) { <p class="notice info">Managing operators needs the Manage operators action.</p> }
    @else {
      <p class="intro">People who can sign in to this console, and what each of them can do.</p>
      @if (coverage(); as cover) {
        @if (cover.operators < 2) {
          <p class="notice info">Only {{ cover.operators }} active {{ cover.operators === 1 ? 'operator can' : 'operators can' }} manage operators. Give a second person <b>Manage operators</b> so one lost account cannot lock the team out.</p>
        }
        @if (cover.close < 2) {
          <p class="notice info">Only {{ cover.close }} active {{ cover.close === 1 ? 'operator can' : 'operators can' }} close organisations. While fewer than two can, a close needs no second approval; give a second person <b>Close</b> to require one.</p>
        }
      }
      <div class="search"><span aria-hidden="true">⌕</span><input name="q" [(ngModel)]="q" aria-label="Search operators" placeholder="Search by name or subject" autocomplete="off" (ngModelChange)="typed()"></div>
      <div class="chips" role="group" aria-label="Status">
        <button type="button" class="toggle" [class.on]="status === 'active'" [attr.aria-pressed]="status === 'active'" (click)="filter('active')">Active {{ counts()?.active ?? '' }}</button>
        <button type="button" class="toggle" [class.on]="status === 'disabled'" [attr.aria-pressed]="status === 'disabled'" (click)="filter('disabled')">Disabled {{ counts()?.disabled ?? '' }}</button>
        <button type="button" class="toggle" [class.on]="status === ''" [attr.aria-pressed]="status === ''" (click)="filter('')">All</button>
      </div>
      <app-form-problems [message]="error()" />
      @if (adding()) {
        <section class="sheet" aria-labelledby="add-title">
          <h2 id="add-title">Add operator</h2>
          @if (stepUpReady()) { <p class="notice ok" role="status">Verification is complete. Add the operator.</p> }
          <label>Name<input placeholder="Enter name" name="displayName" [(ngModel)]="displayName"></label>
          <label>Subject id<input placeholder="Enter subject id" name="subject" [(ngModel)]="subject"></label>
          <p class="muted">The login is this console's identity provider plus the subject id.</p>
          <op-role-picker [actions]="chosen()" (pick)="chosen.set($event)" />
          @for (action of actions; track action) {
            <label class="check"><input type="checkbox" [checked]="chosen().includes(action)" (change)="toggle(action)">{{ label(action) }}</label>
          }
          <div class="row">
            <button appBtn type="button" (click)="adding.set(false)">Cancel</button>
            <button appBtn="primary" type="button" [disabled]="!displayName.trim() || !subject.trim()" (click)="create()">Continue</button>
          </div>
        </section>
      }
      @if (inviting()) {
        <section class="sheet" aria-labelledby="invite-title">
          <h2 id="invite-title">Invite by email</h2>
          @if (stepUpReady()) { <p class="notice ok" role="status">Verification is complete. Send the invitation.</p> }
          <label>Name<input placeholder="Enter name" name="inviteName" [(ngModel)]="displayName"></label>
          <label>Email address<input placeholder="Enter email address" name="inviteEmail" type="email" [(ngModel)]="email" autocomplete="off"></label>
          <p class="muted">Nothing is sent from here. When this person signs in to the console with a login whose email their provider has verified as this address, their account is made with the actions below. The invitation lasts 7 days.</p>
          <op-role-picker [actions]="chosen()" (pick)="chosen.set($event)" />
          @for (action of actions; track action) {
            <label class="check"><input type="checkbox" [checked]="chosen().includes(action)" (change)="toggle(action)">{{ label(action) }}</label>
          }
          <div class="row">
            <button appBtn type="button" (click)="inviting.set(false)">Cancel</button>
            <button appBtn="primary" type="button" [disabled]="!displayName.trim() || !email.trim() || !chosen().length" (click)="invite()">Continue</button>
          </div>
        </section>
      }
      @if (notice()) { <p class="notice ok" role="status">{{ notice() }}</p> }
      @if (openInvitations().length) {
        <h2 class="cap">Invitations</h2>
        <div class="list">
          @for (item of openInvitations(); track item.id) {
            <div class="line attn">
              <span class="who"><b>{{ item.displayName }} <span class="muted">{{ item.email }}</span></b>
                <span class="muted">{{ roleName(item.actions) }} · invited by {{ item.createdBy }} {{ when(item.createdAt) }} · {{ item.status === 'open' ? 'ends ' + until(item.expiresAt) : 'expired' }}</span></span>
              <button appBtn size="sm" type="button" [attr.aria-label]="'Revoke the invitation for ' + item.email" (click)="revoke(item.id)">Revoke</button>
            </div>
          }
        </div>
        <h2 class="cap">Operators</h2>
      }
      <div class="list">
        @for (row of rows(); track row.id) {
          <a class="line" [routerLink]="['/operators', row.id]">
            <span class="who"><b>{{ row.displayName }}</b><span class="muted">{{ roleName(row.actions) }}@if (row.identities[0]?.subject) { · {{ row.identities[0]?.subject }} } · Last sign-in: {{ when(row.lastSignInAt) }}</span></span>
            <span class="badge" [class.ok]="row.status === 'active'" [class.bad]="row.status === 'disabled'">{{ row.status === 'active' ? 'Active' : 'Disabled' }}</span>
            @if (row.temporary) { <span class="badge">{{ row.firstSignedInAt ? 'Temporary · used' : 'Temporary · not used yet' }}</span> }
          </a>
        } @empty { <p class="muted" style="padding:12px">No operator matches.</p> }
      </div>
      <op-pager [total]="total()" [offset]="offset()" [limit]="limit()" [shown]="rows().length" (moved)="goto($event)" />
    }`,
})
export class OperatorsScreen {
  readonly api = inject(OperatorApi);
  readonly actions = CONSOLE_ACTIONS;
  readonly rows = signal<OperatorAccountContract[]>([]);
  readonly coverage = signal<OperatorListContract['coverage'] | null>(null);
  readonly counts = signal<OperatorListContract['counts'] | null>(null);
  readonly total = signal(0);
  readonly offset = signal(0);
  readonly limit = signal(PAGE_SIZE);
  readonly openInvitations = signal<OperatorInvitationContract[]>([]);
  readonly error = signal('');
  readonly notice = signal('');
  readonly adding = signal(false);
  readonly inviting = signal(false);
  readonly stepUpReady = signal(false);
  readonly chosen = signal<OperatorActionContract[]>(['status']);
  q = '';
  status: '' | 'active' | 'disabled' = 'active';
  displayName = '';
  subject = '';
  email = '';
  readonly typed = debounced(() => { this.offset.set(0); void this.load(); });
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  constructor() {
    const pending = this.route.snapshot.queryParamMap.get('stepUpId') ? readStored() : undefined;
    if (pending?.action === 'operators' && pending.payload['kind'] === 'create') {
      this.adding.set(true);
      this.stepUpReady.set(true);
      this.displayName = pending.payload['displayName'] ?? '';
      this.subject = pending.payload['subject'] ?? '';
      this.chosen.set((pending.payload['actions'] ?? '').split(',').filter(isAction));
    } else if (pending?.action === 'operators' && pending.payload['kind'] === 'invite') {
      this.inviting.set(true);
      this.stepUpReady.set(true);
      this.displayName = pending.payload['displayName'] ?? '';
      this.email = pending.payload['email'] ?? '';
      this.chosen.set((pending.payload['actions'] ?? '').split(',').filter(isAction));
    } else if (pending?.action === 'operators' && pending.payload['kind'] === 'revoke') {
      void this.revoke(pending.payload['id'] ?? '');
    }
    void this.load();
  }
  label(action: OperatorActionContract): string { return LABELS[action]; }
  roleName(actions: readonly OperatorActionContract[]): string { return roleOf(actions)?.label ?? `Custom (${actions.length} ${actions.length === 1 ? 'action' : 'actions'})`; }
  when(value: string | null): string { return ago(value); }
  until = until;
  filter(status: '' | 'active' | 'disabled'): void { this.status = status; this.offset.set(0); void this.load(); }
  goto(offset: number): void { this.offset.set(offset); void this.load(); }
  startAdd(): void { this.adding.set(true); this.inviting.set(false); this.stepUpReady.set(false); }
  startInvite(): void { this.inviting.set(true); this.adding.set(false); this.stepUpReady.set(false); }
  toggle(action: OperatorActionContract): void {
    const current = this.chosen();
    this.chosen.set(current.includes(action) ? current.filter((item) => item !== action) : [...current, action]);
  }
  async load(): Promise<void> {
    this.error.set('');
    try {
      const result = await this.api.operators({ q: this.q.trim(), status: this.status, limit: PAGE_SIZE, offset: this.offset() });
      this.rows.set(result.operators);
      this.coverage.set(result.coverage);
      this.counts.set(result.counts);
      this.total.set(result.total);
      this.limit.set(result.limit);
      this.openInvitations.set((await this.api.invitations()).invitations.filter((item) => item.status === 'open' || item.status === 'expired'));
    } catch (error) { this.error.set(messageOf(error)); }
  }
  async create(): Promise<void> {
    const stepUpId = this.route.snapshot.queryParamMap.get('stepUpId') ?? undefined;
    try {
      if (this.api.stepUpRequired()) {
        const pending = stepUpId ? readPending('operators', this.subject.trim()) : undefined;
        if (!stepUpId || pending?.payload['kind'] !== 'create') {
          savePending({ action: 'operators', target: this.subject.trim(), payload: { kind: 'create', displayName: this.displayName.trim(), subject: this.subject.trim(), actions: this.chosen().join(',') } });
          await this.api.stepUp('operators', this.subject.trim(), '/operators');
          return;
        }
      }
      const created = await this.api.createOperator({ displayName: this.displayName.trim(), subject: this.subject.trim(), actions: this.chosen(), ...(stepUpId ? { stepUpId } : {}) });
      clearPending();
      this.adding.set(false);
      await this.load();
      await this.router.navigate(['/operators', created.id]);
    } catch (error) { this.error.set(messageOf(error)); }
  }
  async invite(): Promise<void> {
    const email = this.email.trim().toLowerCase();
    const stepUpId = this.route.snapshot.queryParamMap.get('stepUpId') ?? undefined;
    try {
      if (this.api.stepUpRequired()) {
        const pending = stepUpId ? readPending('operators', email) : undefined;
        if (!stepUpId || pending?.payload['kind'] !== 'invite') {
          savePending({ action: 'operators', target: email, payload: { kind: 'invite', displayName: this.displayName.trim(), email, actions: this.chosen().join(',') } });
          await this.api.stepUp('operators', email, '/operators');
          return;
        }
      }
      await this.api.invite({ email, displayName: this.displayName.trim(), actions: this.chosen(), ...(stepUpId ? { stepUpId } : {}) });
      clearPending();
      this.inviting.set(false);
      this.stepUpReady.set(false);
      this.notice.set(`${email} is invited. They can take the invitation by signing in with that address.`);
      await this.router.navigate([], { queryParams: { stepUpId: null }, queryParamsHandling: 'merge', replaceUrl: true });
      await this.load();
    } catch (error) {
      this.stepUpReady.set(false);
      this.error.set(messageOf(error));
      await this.router.navigate([], { queryParams: { stepUpId: null }, queryParamsHandling: 'merge', replaceUrl: true });
    }
  }
  async revoke(id: string): Promise<void> {
    if (!id) return;
    const stepUpId = this.route.snapshot.queryParamMap.get('stepUpId') ?? undefined;
    try {
      if (this.api.stepUpRequired()) {
        const pending = stepUpId ? readPending('operators', id) : undefined;
        if (!stepUpId || pending?.payload['kind'] !== 'revoke') {
          savePending({ action: 'operators', target: id, payload: { kind: 'revoke', id } });
          await this.api.stepUp('operators', id, '/operators');
          return;
        }
      }
      await this.api.revokeInvitation(id, stepUpId);
      clearPending();
      this.notice.set('The invitation was revoked.');
      await this.router.navigate([], { queryParams: { stepUpId: null }, queryParamsHandling: 'merge', replaceUrl: true });
      await this.load();
    } catch (error) {
      this.error.set(messageOf(error));
      await this.router.navigate([], { queryParams: { stepUpId: null }, queryParamsHandling: 'merge', replaceUrl: true });
    }
  }
}
@Component({
  standalone: true, imports: [Btn, PageHead, FormsModule, FormProblems, RouterLink, RolePicker],
  template: `<app-page-head [title]="account()?.displayName || 'Operator'">
      @if (account(); as person) { <span class="badge" [class.ok]="person.status === 'active'" [class.bad]="person.status === 'disabled'">{{ person.status === 'active' ? 'Active' : 'Disabled' }}</span> }
    </app-page-head>
    <app-form-problems [message]="error()" [problems]="problems()" />
    @if (account(); as person) {
      <section class="card">
        <h2>Account</h2>
        <div class="kv">
          <div><b>Provider</b><span><code>{{ person.identities[0]?.issuer || '—' }}</code></span></div>
          <div><b>Subject</b><span><code>{{ person.identities[0]?.subject || '—' }}</code></span></div>
          <div><b>Created</b><span>{{ stamp(person.createdAt) }}{{ person.createdByName ? ' by ' + person.createdByName : '' }}</span></div>
          <div><b>Last sign-in</b><span>{{ person.lastSignInAt ? stamp(person.lastSignInAt) + ' (' + when(person.lastSignInAt) + ')' : 'Never' }}</span></div>
          @if (person.temporary) { <div><b>Sign-in</b><span>Temporary: one sign-in. {{ person.firstSignedInAt ? 'Signed in first on ' + stamp(person.firstSignedInAt) : 'Not signed in yet.' }}</span></div> }
          @if (person.disabledReason) { <div><b>Disabled</b><span>{{ person.disabledReason }}{{ person.disabledAt ? ' (' + stamp(person.disabledAt) + ')' : '' }}</span></div> }
        </div>
        @if (mine()) { <p class="notice info">This is your account. You can change other actions, and you cannot remove Manage operators, change your login, or disable yourself.</p> }
      </section>
      @if (person.status === 'active') {
        <section class="card"><h2>Actions</h2>
          @if (stepUpReady() === 'grants') { <p class="notice ok" role="status">Verification is complete. Save the actions.</p> }
          <op-role-picker [actions]="selected()" (pick)="chooseRole($event)" />
          @for (action of actions; track action) {
            <label class="check"><input type="checkbox" [checked]="selected().includes(action)" [disabled]="mine() && action === 'operators'" (change)="toggle(action)">{{ label(action) }}</label>
          }
        </section>
        @if (dirty()) { <div class="bar"><span>Unsaved action changes</span><button appBtn="primary" type="button" (click)="save()">Save</button></div> }
        @if (!mine()) {
          <section class="card"><h2>Login</h2>
            @if (sheet() === 'login') {
              @if (stepUpReady() === 'login') { <p class="notice ok">Verification is complete. Save the new subject id.</p> }
              <label>New subject id<input placeholder="Enter new subject id" name="subject" [(ngModel)]="subject"></label>
              <div class="row"><button appBtn type="button" (click)="sheet.set('')">Cancel</button><button appBtn="primary" type="button" (click)="relink()">Save login</button></div>
            } @else { <button appBtn type="button" (click)="sheet.set('login')">Change login</button> }
          </section>
          <section class="card"><h2>Disable</h2>
            @if (sheet() === 'disable') {
              @if (stepUpReady() === 'disable') { <p class="notice ok">Verification is complete. Confirm to disable this operator.</p> }
              <label>Reason<textarea placeholder="Enter a reason" name="reason" [(ngModel)]="reason"></textarea></label>
              <div class="row"><button appBtn type="button" (click)="sheet.set('')">Cancel</button><button appBtn="destructive" type="button" [disabled]="!reason.trim()" (click)="disable()">Disable</button></div>
            } @else { <button appBtn="danger" type="button" (click)="sheet.set('disable')">Disable</button> }
          </section>
          <section class="card"><h2>Open sessions</h2>
            @if (stepUpReady() === 'sessions') { <p class="notice ok">Verification is complete. Press the same button again to end {{ endTarget ? 'that session' : 'every session' }}.</p> }
            @for (item of person.sessions; track item.id) {
              <div class="line"><span class="who"><b>Started {{ stamp(item.startedAt) }}</b><span class="muted">Ends {{ stamp(item.expiresAt) }}</span></span>
                <button appBtn size="sm" type="button" (click)="endSessions(item.id)">End session</button></div>
            } @empty { <p class="muted">No open sessions.</p> }
            @if (person.sessions.length > 1) { <div class="row"><button appBtn="danger" type="button" (click)="endSessions('')">End every session</button></div> }
          </section>
        }
      } @else {
        <section class="card"><h2>Re-enable</h2>
          <p class="muted">Brings this operator back with the actions they had. Their earlier sessions stay ended, so they sign in again.</p>
          @if (sheet() === 'enable') {
            @if (stepUpReady() === 'enable') { <p class="notice ok">Verification is complete. Confirm to re-enable this operator.</p> }
            <label>Reason<textarea placeholder="Enter a reason" name="reason" [(ngModel)]="reason"></textarea></label>
            <div class="row"><button appBtn type="button" (click)="sheet.set('')">Cancel</button><button appBtn="primary" type="button" [disabled]="!reason.trim()" (click)="enable()">Re-enable</button></div>
          } @else { <button appBtn="primary" type="button" (click)="sheet.set('enable')">Re-enable</button> }
        </section>
      }
      @if (person.history.length) {
        <section class="card"><h2>Change history</h2>
          <ul class="history">
            @for (entry of person.history; track entry.at + entry.action) {
              <li><b>{{ actionLabel(entry.action) }}</b> {{ detailOf(entry.detail) }}<span>{{ entry.operator }} · {{ stamp(entry.at) }}</span></li>
            }
          </ul>
        </section>
      }
      <p><a routerLink="/operators">All operators</a></p>
    }`,
})
export class OperatorScreen {
  readonly api = inject(OperatorApi);
  readonly actions = CONSOLE_ACTIONS;
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  readonly id = signal(this.route.snapshot.paramMap.get('id') ?? '');
  readonly account = signal<OperatorDetailContract | null>(null);
  readonly selected = signal<OperatorActionContract[]>([]);
  readonly saved = signal<OperatorActionContract[]>([]);
  readonly dirty = computed(() => this.selected().slice().sort().join() !== this.saved().slice().sort().join());
  readonly mine = computed(() => !!this.id() && this.api.session()?.operatorId === this.id());
  /** A date and time in the viewer's locale. */
  stamp(value: string): string { return new Date(value).toLocaleString(); }
  when(value: string | null): string { return ago(value); }
  actionLabel = actionLabel;
  /** The reason a change was made, when the audit entry kept one. */
  detailOf(detail: unknown): string {
    const reason = detail && typeof detail === 'object' ? (detail as { reason?: unknown }).reason : undefined;
    return typeof reason === 'string' && reason ? `· “${reason}”` : '';
  }
  readonly error = signal('');
  readonly problems = signal<string[]>([]);
  readonly sheet = signal<'' | 'login' | 'disable' | 'enable'>('');
  readonly stepUpReady = signal<'' | 'grants' | 'login' | 'disable' | 'enable' | 'sessions'>('');
  subject = '';
  reason = '';
  /** The session a verified "end session" will end; empty means every session. */
  endTarget = '';
  constructor() {
    const pending = this.route.snapshot.queryParamMap.get('stepUpId') ? readPending('operators', this.id()) : undefined;
    const kind = pending?.payload['kind'];
    if (kind === 'grants') {
      this.selected.set((pending?.payload['actions'] ?? '').split(',').filter(isAction));
      this.stepUpReady.set('grants');
    } else if (kind === 'login') {
      this.sheet.set('login'); this.subject = pending?.payload['subject'] ?? ''; this.stepUpReady.set('login');
    } else if (kind === 'disable') {
      this.sheet.set('disable'); this.reason = pending?.payload['reason'] ?? ''; this.stepUpReady.set('disable');
    } else if (kind === 'enable') {
      this.sheet.set('enable'); this.reason = pending?.payload['reason'] ?? ''; this.stepUpReady.set('enable');
    } else if (kind === 'sessions') {
      this.endTarget = pending?.payload['sessionId'] ?? ''; this.stepUpReady.set('sessions');
    }
    void this.load();
  }
  label(action: OperatorActionContract): string { return LABELS[action]; }
  /** A role replaces the ticked actions; you keep Manage operators on your own account. */
  chooseRole(actions: OperatorActionContract[]): void {
    this.selected.set(this.mine() && !actions.includes('operators') ? [...actions, 'operators'] : actions);
  }
  toggle(action: OperatorActionContract): void {
    if (this.mine() && action === 'operators') return;
    const current = this.selected();
    this.selected.set(current.includes(action) ? current.filter((item) => item !== action) : [...current, action]);
  }
  async load(): Promise<void> {
    this.error.set('');
    try {
      const account = await this.api.operator(this.id());
      this.account.set(account);
      if (this.stepUpReady() !== 'grants') this.selected.set(account.actions);
      this.saved.set(account.actions);
    } catch (error) { this.error.set(messageOf(error)); this.problems.set(problemsOf(error)); }
  }
  async save(): Promise<void> { await this.change('grants'); }
  async relink(): Promise<void> { await this.change('login'); }
  async disable(): Promise<void> { await this.change('disable'); }
  async enable(): Promise<void> { await this.change('enable'); }
  /** Ends one open session, or every one when `sessionId` is empty. */
  async endSessions(sessionId: string): Promise<void> {
    this.endTarget = sessionId;
    await this.change('sessions', sessionId);
  }
  private async change(kind: 'grants' | 'login' | 'disable' | 'enable' | 'sessions', sessionId = ''): Promise<void> {
    const stepUpId = this.route.snapshot.queryParamMap.get('stepUpId') ?? undefined;
    const payload: Record<string, string> = { kind };
    if (kind === 'grants') payload['actions'] = this.selected().join(',');
    else if (kind === 'login') payload['subject'] = this.subject.trim();
    else if (kind === 'sessions') payload['sessionId'] = sessionId;
    else payload['reason'] = this.reason.trim();
    try {
      if (this.api.stepUpRequired()) {
        const pending = stepUpId ? readPending('operators', this.id()) : undefined;
        // A verification is for one thing: it also has to be for the same session when ending sessions.
        const verified = !!stepUpId && pending?.payload['kind'] === kind && (kind !== 'sessions' || (pending.payload['sessionId'] ?? '') === sessionId);
        if (!stepUpId || !verified) {
          savePending({ action: 'operators', target: this.id(), payload });
          await this.api.stepUp('operators', this.id(), returnPath());
          return;
        }
      }
      const stepUp = stepUpId ? { stepUpId } : {};
      if (kind === 'grants') await this.api.saveGrants(this.id(), { actions: this.selected(), ...stepUp });
      else if (kind === 'login') await this.api.relinkOperator(this.id(), { subject: this.subject.trim(), ...stepUp });
      else if (kind === 'disable') await this.api.disableOperator(this.id(), { reason: this.reason.trim(), ...stepUp });
      else if (kind === 'enable') await this.api.enableOperator(this.id(), { reason: this.reason.trim(), ...stepUp });
      else await this.api.endOperatorSessions(this.id(), { ...stepUp, ...(sessionId ? { sessionId } : {}) });
      clearPending();
      this.sheet.set('');
      this.stepUpReady.set('');
      this.reason = '';
      await this.router.navigate([], { queryParams: { stepUpId: null }, queryParamsHandling: 'merge' });
      await this.load();
    } catch (error) { this.error.set(messageOf(error)); this.problems.set(problemsOf(error)); }
  }
}
