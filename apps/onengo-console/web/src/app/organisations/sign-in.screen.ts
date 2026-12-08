import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, DestroyRef, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import type {
  OperatorAssuranceContract, OperatorProviderCheckContract, OperatorProviderOptInContract, OperatorSignInBatchChange, OperatorSignInContract,
} from '@onengo/platform/contracts';
import { SIGN_IN_BATCH_LIMIT } from '@onengo/platform/contracts';
import { Btn, DialogFocus, FormProblems } from '@onengo/web-kit';
import { OperatorApi } from '../services/operator-api';

interface ProviderForm {
  id: string;
  label: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  domains: string;
  /** Editing a provider that already has a stored secret. */
  existing: boolean;
}

/** One change waiting to be sent with the others. `from` and `to` are what the review shows. */
interface Staged { key: string; label: string; change: OperatorSignInBatchChange; from: string; to: string }

interface OptInForm {
  enabled: boolean;
  assurance: OperatorAssuranceContract;
  domains: string;
}

/** How long a verification allows changes, from the server's sign-in window (ten minutes). */
export const CHANGE_WINDOW_MS = 10 * 60 * 1000;

const LEVELS: { value: OperatorAssuranceContract; label: string }[] = [
  { value: 'aal1', label: 'Single factor (aal1)' },
  { value: 'aal2', label: 'Multi-factor (aal2)' },
  { value: 'aal3', label: 'Hardware-backed multi-factor (aal3)' },
];

const emptyProvider = (): ProviderForm => ({ id: '', label: '', issuer: 'https://', clientId: '', clientSecret: '', domains: '', existing: false });
const domainList = (text: string): string[] => text.split(/[\s,]+/).map((d) => d.trim()).filter(Boolean);
const optInForm = (optIn: OperatorProviderOptInContract | null): OptInForm => ({
  enabled: optIn?.enabled ?? false,
  assurance: optIn?.assurance ?? 'aal1',
  domains: (optIn?.allowedDomains ?? []).join(', '),
});

const levelName = (value: OperatorAssuranceContract): string => LEVELS.find((level) => level.value === value)?.label ?? value;
const word = (on: boolean): string => (on ? 'on' : 'off');
const describePolicy = (p: { passwordEnabled: boolean; emailCodeEnabled: boolean; minimumAssurance: OperatorAssuranceContract }): string =>
  `Password ${word(p.passwordEnabled)}, email code ${word(p.emailCodeEnabled)}, ${levelName(p.minimumAssurance)}`;
const describeOptIn = (o: { enabled: boolean; assurance: OperatorAssuranceContract; allowedDomains: string[] } | null): string =>
  o?.enabled ? `Offered, ${levelName(o.assurance)}${o.allowedDomains.length ? `, only ${o.allowedDomains.join(', ')}` : ''}` : 'Not offered';
const describeProvider = (p: { label: string; issuer: string; domains: string[] }): string =>
  `${p.label || 'No label'}, ${p.issuer}${p.domains.length ? `, ${p.domains.join(', ')}` : ''}`;

/** The time left as minutes and seconds, such as 8:41. */
export const formatRemaining = (ms: number): string => {
  const seconds = Math.ceil(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

/**
 * One organisation's sign-in. The operator verifies once with multi-factor sign-in. Changes are queued on the page, reviewed in a
 * dialog with the old and new values, and applied together with one reason, within the ten-minute window. The verification is
 * spent whatever the outcome. A client secret is never kept in the browser while the operator is away at the identity provider.
 */
@Component({
  standalone: true, imports: [Btn, DialogFocus, FormsModule, FormProblems, NgTemplateOutlet, RouterLink],
  styles: [`
    .review-shade { position: fixed; inset: 0; z-index: 400; display: grid; place-items: center; padding: 24px; background: var(--overlay, rgba(15, 23, 42, 0.45)); }
    .review-card { width: min(680px, 100%); max-height: 90vh; overflow: auto; padding: 20px; border: 1px solid var(--line); border-radius: var(--card-radius, 14px); background: var(--card); box-shadow: var(--overlay-shadow, 0 16px 40px rgba(15, 23, 42, 0.24)); }
    .review-card h2 { margin: 0 0 12px; font-size: 1.05rem; }
    .review-table { width: 100%; border-collapse: collapse; margin: 0 0 12px; font-size: .85rem; }
    .review-table th, .review-table td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--table-line); vertical-align: top; }
    .review-acts { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }
  `],
  template: `<h1>Sign-in for {{view()?.organisation?.displayName ?? code()}}</h1>
    <p class="muted"><a routerLink="/organisations/status" [queryParams]="{ code: code() }">Back to status</a>
      · Code {{code()}} @if (view(); as v) { · {{v.organisation.status}} }</p>
    <app-form-problems [message]="error()" />
    @if (notice()) { <p class="notice info">{{notice()}}</p> }
    @if (view(); as v) {
      @if (api.stepUpRequired()) {
        <section class="card">
          @if (windowOpen()) {
            <p role="status"><strong>Verified.</strong> Queue up to {{limit}} changes. You have <b>{{remaining()}}</b> to review and apply them together.</p>
          } @else if (stepUpId()) {
            <p class="notice error" role="status">The verification has run out. Verify again before you apply the queued changes.</p>
            <button appBtn="primary" (click)="verify()">Verify again</button>
          } @else {
            <p class="muted">Changes need a fresh multi-factor sign-in. Verify, queue the changes you want, then review and apply them together.</p>
            <button appBtn="primary" (click)="verify()">Verify to make a change</button>
          }
        </section>
      }
      @if (staged().length) {
        <section class="card" aria-labelledby="staged-title"><h2 id="staged-title">Changes queued ({{staged().length}})</h2>
          <ul>@for (item of staged(); track item.key) {
            <li>{{item.label}} <button appBtn size="sm" (click)="unstage(item.key)" [attr.aria-label]="'Take out: ' + item.label">Take out</button></li>
          }</ul>
          <button appBtn="primary" (click)="reviewing.set(true)">Review {{staged().length}} {{staged().length === 1 ? 'change' : 'changes'}}</button>
        </section>
      }

      <section class="card"><h2>Policy</h2>
        <label class="check"><input type="checkbox" [(ngModel)]="policy.passwordEnabled">Password sign-in</label>
        <label class="check"><input type="checkbox" [(ngModel)]="policy.emailCodeEnabled">Email code sign-in</label>
        <label>Minimum assurance<select [(ngModel)]="policy.minimumAssurance">
          <option value="" disabled [selected]="!policy.minimumAssurance">Select minimum assurance</option>
          @for (level of levels; track level.value) { <option [value]="level.value">{{level.label}}</option> }
        </select></label>
        <p class="muted">Passwords can be switched off only while two administrators can still sign in another way.
          Switching passwords back on always works.</p>
        <button appBtn="primary" [disabled]="!canStage()" (click)="savePolicy()">Add policy change</button>
      </section>

      @for (shared of v.shared; track shared.id) {
        <section class="card"><h2>{{shared.label}} <span class="muted">(shared provider)</span></h2>
          <p class="muted">{{shared.issuer}}
            @if (shared.allowedDomains.length) { · installation domains {{shared.allowedDomains.join(', ')}} }</p>
          <ng-container *ngTemplateOutlet="optIn; context: { id: shared.id }" />
          <button appBtn (click)="test(shared.id)">Test connection</button>
          <ng-container *ngTemplateOutlet="checks; context: { id: shared.id }" />
        </section>
      } @empty {
        <section class="card"><h2>Shared provider</h2><p class="muted">This installation has no shared sign-in provider.</p></section>
      }

      @for (own of v.own; track own.id) {
        <section class="card"><h2>{{own.label}} <span class="muted">({{own.id}})</span></h2>
          <p class="muted">{{own.issuer}} · client {{own.clientId}} · domains {{own.allowedDomains.join(', ')}}
            · secret {{own.secretSet ? 'stored' : 'missing'}} · changed {{own.updatedAt}}</p>
          <ng-container *ngTemplateOutlet="optIn; context: { id: own.id }" />
          <button appBtn (click)="edit(own)">Edit</button>
          <button appBtn (click)="test(own.id)">Test connection</button>
          <button appBtn="destructive" [disabled]="!canStage()" (click)="remove(own.id)">Remove</button>
          <ng-container *ngTemplateOutlet="checks; context: { id: own.id }" />
        </section>
      }

      <section class="card"><h2>{{form.existing ? 'Edit provider ' + form.id : "Add the organisation's own provider"}}</h2>
        <p class="muted">An OpenID Connect provider the organisation runs, such as Microsoft Entra ID, Okta or its own Google Workspace.
          Register the redirect address the main app shows in its settings. A new provider starts switched off.</p>
        <label>Id (lowercase letters, digits or -)<input placeholder="Enter id, such as okta" [(ngModel)]="form.id" [disabled]="form.existing"></label>
        <label>Label on the sign-in page<input placeholder="Enter label, such as Staff sign-in" [(ngModel)]="form.label"></label>
        <label>Issuer<input placeholder="Enter issuer address" [(ngModel)]="form.issuer"></label>
        <label>Client id<input placeholder="Enter client id" [(ngModel)]="form.clientId"></label>
        <label>Client secret<input type="password" autocomplete="new-password" [(ngModel)]="form.clientSecret"
          [placeholder]="form.existing ? 'Stored. Leave empty to keep it.' : ''"></label>
        <label>Email domains it may sign in (comma separated)<input placeholder="Enter domains, separated by commas" [(ngModel)]="form.domains"></label>
        <button appBtn="primary" [disabled]="!canStage()" (click)="saveProvider()">Add provider change</button>
        @if (form.existing) { <button appBtn (click)="form = blank()">Cancel</button> }
      </section>
    }

    @if (reviewing() && view(); as v) {
      <div class="review-shade" data-dialog-shade role="presentation">
        <div class="review-card" appDialog role="dialog" aria-labelledby="review-title" (escape)="reviewing.set(false)">
          <h2 id="review-title">Apply {{staged().length}} {{staged().length === 1 ? 'change' : 'changes'}} to {{v.organisation.displayName}}</h2>
          <table class="review-table">
            <thead><tr><th>Change</th><th>From</th><th>To</th></tr></thead>
            <tbody>@for (item of staged(); track item.key) {
              <tr><td>{{item.label}}</td><td>{{item.from}}</td><td><b>{{item.to}}</b></td></tr>
            }</tbody>
          </table>
          <label>One reason for all changes (kept in the audit)<textarea placeholder="Enter a reason" rows="2" [(ngModel)]="reason"></textarea></label>
          @if (windowOpen()) {
            <p class="muted" role="status">Verified. Valid for {{remaining()}}. The server applies all of these together or none.</p>
          } @else {
            <p class="notice error" role="status">The verification has run out. Verify again to apply. Changes queued here are lost when you leave this page.</p>
          }
          <app-form-problems [message]="error()" />
          <div class="review-acts">
            <button appBtn type="button" (click)="reviewing.set(false)">Back</button>
            @if (!windowOpen()) { <button appBtn type="button" (click)="verify()">Verify again</button> }
            <button appBtn="primary" type="button" [disabled]="!canApply()" (click)="apply()">Apply {{staged().length}} {{staged().length === 1 ? 'change' : 'changes'}}</button>
          </div>
        </div>
      </div>
    }

    <ng-template #optIn let-id="id">
      @if (optIns[id]; as o) {
        <label class="check"><input type="checkbox" [(ngModel)]="o.enabled">Offered on the sign-in page</label>
        <label>Assurance it gives<select [(ngModel)]="o.assurance">
          <option value="" disabled [selected]="!o.assurance">Select assurance</option>
          @for (level of levels; track level.value) { <option [value]="level.value">{{level.label}}</option> }
        </select></label>
        <label>Only these email domains (comma separated, empty for no extra limit)<input placeholder="Enter domains, or leave empty for no limit" [(ngModel)]="o.domains"></label>
        <button appBtn="primary" [disabled]="!canStage()" (click)="saveOptIn(id)">Add opt-in change</button>
      }
    </ng-template>
    <ng-template #checks let-id="id">
      @if (results()[id]; as r) {
        <ul class="checks">@for (c of r.checks; track c.name) { <li [class.error]="!c.ok">{{c.ok ? 'OK' : 'Failed'}}: {{c.name}}. {{c.message}}</li> }</ul>
      }
    </ng-template>`,
})
export class SignInScreen {
  readonly api = inject(OperatorApi);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  readonly code = signal(this.route.snapshot.queryParamMap.get('code') ?? '');
  readonly stepUpId = signal(this.route.snapshot.queryParamMap.get('stepUpId') ?? '');
  readonly view = signal<OperatorSignInContract | null>(null);
  readonly error = signal('');
  readonly notice = signal('');
  readonly results = signal<Record<string, OperatorProviderCheckContract>>({});
  readonly levels = LEVELS;
  readonly reviewing = signal(false);
  policy: OperatorSignInContract['policy'] = { passwordEnabled: true, emailCodeEnabled: true, minimumAssurance: 'aal1' };
  optIns: Record<string, OptInForm> = {};
  form: ProviderForm = emptyProvider();
  reason = '';
  readonly limit = SIGN_IN_BATCH_LIMIT;
  readonly staged = signal<Staged[]>([]);

  /** When this verification was first seen by the page. The server enforces the window; this only shows it. */
  readonly verifiedAt = signal<number | null>(null);
  readonly now = signal(Date.now());
  readonly remainingMs = computed(() => {
    const at = this.verifiedAt();
    return at === null ? 0 : Math.max(0, at + CHANGE_WINDOW_MS - this.now());
  });
  readonly remaining = computed(() => formatRemaining(this.remainingMs()));
  /** Changes can be queued and applied when step-up is off, or while the verification is in hand and its window is open. */
  readonly windowOpen = computed(() => !this.api.stepUpRequired() || (!!this.stepUpId() && this.remainingMs() > 0));

  constructor() {
    if (this.stepUpId()) this.verifiedAt.set(this.firstSeen(this.stepUpId()));
    const timer = setInterval(() => this.now.set(Date.now()), 1000);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
    void this.load();
  }

  blank(): ProviderForm { return emptyProvider(); }

  /** A change can be queued once verified, while the window is open and there is room. The reason is given at review. */
  canStage(): boolean { return this.windowOpen() && this.staged().length < SIGN_IN_BATCH_LIMIT; }

  /** Applying needs the reason, a verification still in hand and something queued. */
  canApply(): boolean { return !!this.reason.trim() && this.windowOpen() && this.staged().length > 0; }

  async load(): Promise<void> {
    try { this.show(await this.api.organisationSignIn(this.code())); } catch (error) { this.error.set((error as Error).message); }
  }

  async verify(): Promise<void> {
    try { await this.api.stepUp('sign_in', this.code(), `/organisations/sign-in?code=${encodeURIComponent(this.code())}`); }
    catch (error) { this.error.set((error as Error).message); }
  }

  edit(own: OperatorSignInContract['own'][number]): void {
    this.form = { id: own.id, label: own.label, issuer: own.issuer, clientId: own.clientId, clientSecret: '', domains: own.allowedDomains.join(', '), existing: true };
  }

  savePolicy(): void {
    const from = this.view();
    this.stage('policy', 'Sign-in policy', { kind: 'policy', policy: { ...this.policy } },
      from ? describePolicy(from.policy) : '', describePolicy(this.policy));
  }

  saveOptIn(id: string): void {
    const o = this.optIns[id]!;
    const current = this.findProvider(id)?.optIn ?? null;
    const to = { enabled: o.enabled, assurance: o.assurance, allowedDomains: domainList(o.domains) };
    this.stage(`opt-in:${id}`, `Opt-in for ${id}`, { kind: 'provider_policy', id, policy: to },
      describeOptIn(current ? { enabled: current.enabled, assurance: current.assurance, allowedDomains: current.allowedDomains } : null),
      describeOptIn(to));
  }

  saveProvider(): void {
    const f = this.form;
    if (!f.id.trim()) { this.error.set('Give the provider an id.'); return; }
    this.error.set('');
    const existing = this.findOwn(f.id.trim());
    const next = { label: f.label, issuer: f.issuer.trim(), domains: domainList(f.domains) };
    this.stage(`provider:${f.id.trim()}`, `${f.existing ? 'Edit' : 'Add'} provider ${f.id.trim()}`, {
      kind: 'provider', id: f.id.trim(),
      provider: { label: f.label, issuer: f.issuer.trim(), clientId: f.clientId.trim(), allowedDomains: next.domains, ...(f.clientSecret ? { clientSecret: f.clientSecret } : {}) },
    },
      existing ? describeProvider({ label: existing.label, issuer: existing.issuer, domains: existing.allowedDomains }) : 'Not set up',
      `${describeProvider(next)}${f.clientSecret ? ', new client secret' : ''}`);
    this.form = emptyProvider();
  }

  remove(id: string): void {
    const existing = this.findOwn(id);
    this.stage(`remove:${id}`, `Remove provider ${id}`, { kind: 'remove_provider', id }, existing ? describeProvider({ label: existing.label, issuer: existing.issuer, domains: existing.allowedDomains }) : id, 'Removed');
  }

  unstage(key: string): void { this.staged.update((all) => all.filter((item) => item.key !== key)); }

  /** Adds a change, or replaces the one already queued for the same thing. */
  private stage(key: string, label: string, change: OperatorSignInBatchChange, from: string, to: string): void {
    this.notice.set('');
    this.staged.update((all) => [...all.filter((item) => item.key !== key), { key, label, change, from, to }]);
  }

  async test(id: string): Promise<void> {
    this.error.set('');
    try {
      const result = await this.api.testProvider(this.code(), id);
      this.results.update((all) => ({ ...all, [id]: result }));
    } catch (error) { this.error.set((error as Error).message); }
  }

  /**
   * Sends everything queued under one verification, as one change: all of it or none. The server spends the verification
   * whatever the outcome, so a failed attempt needs a new one. The queue and reason stay here, so nothing is typed again.
   */
  async apply(): Promise<void> {
    this.error.set(''); this.notice.set('');
    const stepUpId = this.stepUpId();
    if (this.api.stepUpRequired() && (!stepUpId || !this.windowOpen())) { this.error.set('Verify with multi-factor sign-in first.'); return; }
    const changes = this.staged().map((item) => item.change);
    const reason = this.reason.trim();
    this.stepUpId.set('');
    void this.router.navigate([], { queryParams: { code: this.code() }, replaceUrl: true });
    try {
      this.show(await this.api.signInBatch(this.code(), { reason, ...(stepUpId ? { stepUpId } : {}), changes }));
      this.reason = '';
      this.staged.set([]);
      this.reviewing.set(false);
      this.notice.set(`${changes.length} ${changes.length === 1 ? 'change' : 'changes'} applied.`);
    } catch (error) {
      this.error.set(this.api.stepUpRequired() ? `${(error as Error).message} Verify again to retry. The queued changes are still here.` : (error as Error).message);
    }
  }

  private show(view: OperatorSignInContract): void {
    this.view.set(view);
    this.policy = { ...view.policy };
    this.optIns = Object.fromEntries([...view.shared, ...view.own].map((p) => [p.id, optInForm(p.optIn)]));
  }

  private findOwn(id: string): OperatorSignInContract['own'][number] | undefined {
    return this.view()?.own.find((p) => p.id === id);
  }

  private findProvider(id: string): (OperatorSignInContract['own'][number] | OperatorSignInContract['shared'][number]) | undefined {
    return this.findOwn(id) ?? this.view()?.shared.find((p) => p.id === id);
  }

  /** When this verification was first seen, kept for this tab so a reload does not restart the count. */
  private firstSeen(stepUpId: string): number {
    const key = `sign-in-verified:${stepUpId}`;
    try {
      const known = Number(sessionStorage.getItem(key));
      if (known > 0) return known;
      const now = Date.now();
      sessionStorage.setItem(key, String(now));
      return now;
    } catch {
      return Date.now();
    }
  }
}
