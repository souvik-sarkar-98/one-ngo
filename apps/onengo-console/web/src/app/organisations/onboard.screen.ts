import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import type { OperatorCodeCheckContract, OperatorOnboardingOptionsContract, OperatorOnboardResult } from '@onengo/platform/contracts';
import { Btn, FormProblems, PageHead } from '@onengo/web-kit';
import { OperatorApi, OperatorRequestError } from '../services/operator-api';
import { invitationLabel, onboardingStateLabel, organisationStatusLabel } from '../services/labels';
import { clearDraft, readDraft, saveDraft } from '../services/onboard-draft';
import { clearPending, readPending, returnPath, savePending } from '../services/pending-step';
import { debounced } from '../shared/pager';
import { AdminLink } from './admin-link';
import { controlOf } from './onboard-fields';

const messageOf = (error: unknown): string => error instanceof Error ? error.message : 'The request failed.';

interface RegistrationDraft { type: string; number: string }

/** Everything on the form. The draft keeps it in this tab so a refresh or a long phone call costs nothing. */
interface Draft {
  code: string; displayName: string; legalName: string; email: string; phone: string; website: string;
  line1: string; line2: string; city: string; stateName: string; postalCode: string; country: string; timezone: string;
  language: string; region: string; adminName: string; adminEmail: string; modules: string[]; startMonth: number; fiscalYear: string;
  receiptPrefix: string; registrations: RegistrationDraft[];
  /** The request id of the last check or onboard, and the fingerprint of the content it was made for. */
  requestId: string; requestKey: string;
}

/** The request id is never typed or shown for editing. Each submit gets a new one: the day and a random part, so two requests never share one. */
const newRequestId = (): string => `onboard-${new Date().toISOString().slice(0, 10)}-${crypto.randomUUID().slice(0, 8)}`;

/** A short, non-reversible tag of the request content, so the draft need not keep a second copy of the form. FNV-1a. */
const fingerprint = (text: string): string => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return hash.toString(16);
};

/** The shape newRequestId makes. A draft with any other value is ignored, so a damaged draft cannot send a bad id. */
const REQUEST_ID_SHAPE = /^onboard-\d{4}-\d{2}-\d{2}-[0-9a-f]{8}$/;

const MONTHS = Array.from({ length: 12 }, (_, index) => ({ value: index + 1, label: new Date(2000, index, 1).toLocaleString('en', { month: 'long' }) }));

const timezones = (): string[] => {
  try { return (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.('timeZone') ?? ['Asia/Kolkata']; }
  catch { return ['Asia/Kolkata']; }
};

function fiscalYear(startMonth: number, today = new Date()): string {
  const year = today.getFullYear();
  if (startMonth === 1) return String(year);
  const startYear = today.getMonth() + 1 >= startMonth ? year : year - 1;
  return `${startYear}-${String(startYear + 1).slice(-2)}`;
}

@Component({
  standalone: true, imports: [Btn, PageHead, FormsModule, FormProblems, RouterLink, AdminLink],
  styles: [`
    .stepper { display: flex; gap: 14px; flex-wrap: wrap; list-style: none; margin: 0 0 12px; padding: 0; font-size: .8rem; color: var(--muted); }
    .stepper li { display: flex; align-items: center; gap: 6px; }
    .stepper b { width: 22px; height: 22px; border-radius: 50%; display: grid; place-items: center; background: var(--badge-bg); font-size: .72rem; }
    .stepper li[aria-current='step'] { color: var(--brand); font-weight: 700; }
    .stepper li[aria-current='step'] b { background: var(--brand); color: var(--card); }
    .module-row small { display: block; padding-left: 26px; }
  `],
  template: `<app-page-head title="Onboard an organisation" />
    @if (api.can('onboard')) {
      <ol class="stepper" aria-label="Progress">
        <li [attr.aria-current]="step() === 1 ? 'step' : null"><b>1</b>Details</li>
        <li [attr.aria-current]="step() === 2 ? 'step' : null"><b>2</b>Review</li>
        <li [attr.aria-current]="step() === 3 ? 'step' : null"><b>3</b>Done</li>
      </ol>
    }
    @if (!api.can('onboard')) { <p class="notice info">Onboarding needs the onboard action.</p> }
    @else if (done(); as result) {
      <section class="card">
        @if (result.status === 'awaiting_approval') {
          <p class="notice ok" role="status">{{ result.displayName }} was submitted for approval. Nothing is created until a different operator approves it.</p>
        } @else {
          <p class="notice ok" role="status">{{ result.displayName }} is onboarded.</p>
        }
        <div class="kv">
          <div><b>Code</b><span>{{ result.code }}</span></div>
          <div><b>Request</b><span>{{ result.requestId }}</span></div>
          <div><b>Status</b><span>{{ outcomeLabel(result.status) }}</span></div>
          @if (result.status === 'awaiting_approval') {
            @if (result.approvalExpiresAt) { <div><b>Lapses</b><span>{{ stamp(result.approvalExpiresAt) }}</span></div> }
          } @else {
            <div><b>Step</b><span>{{ result.step }}</span></div>
            <div><b>Administrator access</b><span>{{ invitationLabel(result.invitation) }}</span></div>
          }
        </div>
        @if (result.failure) { <p class="notice error" role="alert">{{ result.failure.message }}</p> }
        @if (result.status === 'awaiting_approval') {
          <a routerLink="/organisations/status" [queryParams]="{ requestId: result.requestId }">Open the request</a>
        } @else {
          <a routerLink="/organisations/status" [queryParams]="{ code: result.code }">Open the organisation</a>
        }
      </section>
      @if (result.status === 'active') { <op-admin-link [requestId]="result.requestId" /> }
    } @else if (review()) {
      <section class="card">
        <h2>Review</h2>
        <div class="kv">
          <div><b>Code</b><span>{{ code }}</span></div>
          <div><b>Name</b><span>{{ displayName }}</span></div>
          <div><b>Administrator</b><span>{{ adminName }} · {{ adminEmail }}</span></div>
          <div><b>Modules</b><span>{{ modules.length ? modules.join(', ') : 'None' }}</span></div>
          @if (requestId) { <div><b>Request</b><span>{{ requestId }}</span></div> }
        </div>
        @if (needsApproval()) {
          <p class="notice info">A different operator must approve this before {{ displayName || 'the organisation' }} is created. The request lapses after 7 days, and you can withdraw it until then.</p>
        } @else {
          <p class="notice info">You are the only operator who can onboard, so nobody else can approve this. Give the reason, then confirm with a fresh two-factor check. Both are kept in the audit.</p>
          @if (stepUpReady()) { <p class="notice ok" role="status">Verification is complete. Confirm to finish.</p> }
          <label>Reason<textarea name="reason" [(ngModel)]="reason" placeholder="Enter reason"></textarea></label>
        }
        <app-form-problems [message]="error()" [problems]="problems()" />
        <div class="row">
          <button appBtn type="button" (click)="review.set(false)">Back</button>
          <button appBtn="primary" type="button" (click)="submit()">{{ needsApproval() ? 'Submit for approval' : 'Onboard ' + (displayName || 'organisation') }}</button>
        </div>
      </section>
    } @else {
      <p class="intro">Fill in the sections, then Check. Nothing is written until you choose Onboard on the review.</p>
      @if (drafted()) {
        <p class="notice info" role="status">Your earlier entries were restored from this browser. <button appBtn size="sm" type="button" (click)="discard()">Discard the draft</button></p>
      }
      <form (ngSubmit)="validate()" (input)="touch()" (change)="touch()">
        <div class="sect"><span class="n">1</span>Organisation</div>
        <section class="card">
          <div class="grid">
            <label>Code
              <input name="code" [(ngModel)]="code" autocomplete="off" placeholder="Enter code" (ngModelChange)="codeTyped()" [attr.aria-describedby]="'code-state'" [attr.aria-invalid]="invalid('code')">
              @if (fieldError('code'); as message) { <span class="field-error">{{ message }}</span> }
            </label>
            <p id="code-state" class="muted" role="status">
              @if (codeCheck(); as result) { <span [class.error]="!result.available">{{ result.available ? 'This code is available.' : result.reason }}</span> }
              @else { Lowercase letters, digits and single dashes. }
            </p>
            <label>Display name<input name="displayName" [(ngModel)]="displayName" placeholder="Enter display name" [attr.aria-invalid]="invalid('displayName')">
              @if (fieldError('displayName'); as message) { <span class="field-error">{{ message }}</span> }
            </label>
            <label>Legal name<input name="legalName" [(ngModel)]="legalName" placeholder="Enter legal name" [attr.aria-invalid]="invalid('legalName')">
              @if (fieldError('legalName'); as message) { <span class="field-error">{{ message }}</span> }
            </label>
          </div>
        </section>
        <div class="sect"><span class="n">2</span>Contact and address</div>
        <section class="card">
          <div class="grid">
            <label>Email<input name="email" type="email" [(ngModel)]="email" placeholder="Enter email" [attr.aria-invalid]="invalid('email')">
              @if (fieldError('email'); as message) { <span class="field-error">{{ message }}</span> }
            </label>
            <label>Phone<input name="phone" type="tel" [(ngModel)]="phone" placeholder="Enter phone" [attr.aria-invalid]="invalid('phone')">
              @if (fieldError('phone'); as message) { <span class="field-error">{{ message }}</span> }
            </label>
            <label>Website<input name="website" [(ngModel)]="website" placeholder="Enter website" [attr.aria-invalid]="invalid('website')">
              @if (fieldError('website'); as message) { <span class="field-error">{{ message }}</span> }
            </label>
            <label>Address<input name="line1" [(ngModel)]="line1" placeholder="Enter address" [attr.aria-invalid]="invalid('line1')">
              @if (fieldError('line1'); as message) { <span class="field-error">{{ message }}</span> }
            </label>
            <label>Address line 2<input name="line2" [(ngModel)]="line2" placeholder="Enter address line 2" [attr.aria-invalid]="invalid('line2')">
              @if (fieldError('line2'); as message) { <span class="field-error">{{ message }}</span> }
            </label>
            <label>City<input name="city" [(ngModel)]="city" placeholder="Enter city" [attr.aria-invalid]="invalid('city')">
              @if (fieldError('city'); as message) { <span class="field-error">{{ message }}</span> }
            </label>
            <label>State<input name="state" [(ngModel)]="stateName" placeholder="Enter state" [attr.aria-invalid]="invalid('state')">
              @if (fieldError('state'); as message) { <span class="field-error">{{ message }}</span> }
            </label>
            <label>Postal code<input name="postalCode" [(ngModel)]="postalCode" placeholder="Enter postal code" [attr.aria-invalid]="invalid('postalCode')">
              @if (fieldError('postalCode'); as message) { <span class="field-error">{{ message }}</span> }
            </label>
            <label>Country<input name="country" [(ngModel)]="country" maxlength="2" placeholder="Enter country" [attr.aria-invalid]="invalid('country')">
              @if (fieldError('country'); as message) { <span class="field-error">{{ message }}</span> }
            </label>
            <label>Time zone
              <select name="timezone" [(ngModel)]="timezone" [attr.aria-invalid]="invalid('timezone')">
                <option value="" disabled [selected]="!timezone">Select time zone</option>
                @for (zone of zones; track zone) { <option [value]="zone">{{ zone }}</option> }
              </select>
              @if (fieldError('timezone'); as message) { <span class="field-error">{{ message }}</span> }
            </label>
            <label>Language
              <select name="language" [(ngModel)]="language" [attr.aria-invalid]="invalid('language')">
                <option value="" disabled [selected]="!language">Select language</option>
                @for (item of languages(); track item) { <option [value]="item">{{ item }}</option> }
              </select>
              @if (fieldError('language'); as message) { <span class="field-error">{{ message }}</span> }
            </label>
            <label>Region
              @if (regionChoices().length) {
                <select name="region" [(ngModel)]="region" [attr.aria-invalid]="invalid('region')">
                  <option value="" disabled [selected]="!region">Select region</option>
                  @for (item of regionChoices(); track item) { <option [value]="item">{{ item }}</option> }
                </select>
              } @else {
                <input name="region" [(ngModel)]="region" autocomplete="off" placeholder="Enter region" [attr.aria-invalid]="invalid('region')">
              }
              @if (fieldError('region'); as message) { <span class="field-error">{{ message }}</span> }
            </label>
          </div>
        </section>
        <div class="sect"><span class="n">3</span>First administrator</div>
        <section class="card">
          <div class="grid">
            <label>Name<input name="adminName" [(ngModel)]="adminName" placeholder="Enter administrator name" [attr.aria-invalid]="invalid('adminName')">
              @if (fieldError('adminName'); as message) { <span class="field-error">{{ message }}</span> }
            </label>
            <label>Email<input name="adminEmail" type="email" [(ngModel)]="adminEmail" placeholder="Enter administrator email" [attr.aria-invalid]="invalid('adminEmail')">
              @if (fieldError('adminEmail'); as message) { <span class="field-error">{{ message }}</span> }
            </label>
          </div>
        </section>
        <div class="sect"><span class="n">4</span>Modules and finance</div>
        <section class="card">
          <fieldset>
            <legend>Modules</legend>
            @for (module of options()?.modules ?? []; track module.key) {
              <label class="check module-row"><input type="checkbox" [name]="'module-' + module.key" [checked]="modules.includes(module.key)" (change)="toggleModule(module.key)"><span>{{ module.label }}@if (module.dependsOn.length) { <span class="muted"> needs {{ module.dependsOn.join(', ') }}</span> }</span>@if (module.description) { <small class="muted">{{ module.description }}</small> }</label>
            } @empty { <p class="muted">No module is published on this installation yet.</p> }
            @if (fieldError('modules'); as message) { <p class="field-error">{{ message }}</p> }
          </fieldset>
          <div class="grid">
            <label>Financial year starts in
              <select name="startMonth" [(ngModel)]="startMonth" [attr.aria-invalid]="invalid('startMonth')">
                <option [ngValue]="null" disabled [selected]="startMonth == null">Select month</option>
                @for (month of months; track month.value) { <option [ngValue]="month.value">{{ month.label }}</option> }
              </select>
              @if (fieldError('startMonth'); as message) { <span class="field-error">{{ message }}</span> }
            </label>
            <label>Year to open<input name="fiscalYear" [(ngModel)]="fiscalYear" placeholder="Enter year to open" [attr.aria-invalid]="invalid('fiscalYear')">
              @if (fieldError('fiscalYear'); as message) { <span class="field-error">{{ message }}</span> }
            </label>
            <label>Receipt prefix<input name="receiptPrefix" [(ngModel)]="receiptPrefix" placeholder="Enter receipt prefix" [attr.aria-invalid]="invalid('receiptPrefix')">
              @if (fieldError('receiptPrefix'); as message) { <span class="field-error">{{ message }}</span> }
            </label>
          </div>
        </section>
        <div class="sect"><span class="n">5</span>Registrations<span class="muted sp">optional</span></div>
        <section class="card">
          @for (row of registrations; track $index) {
            <div class="grid">
              <label>Type<input [name]="'type' + $index" list="registration-types" [(ngModel)]="row.type" autocomplete="off" placeholder="Enter type" [attr.aria-invalid]="invalid('type' + $index)">
                @if (fieldError('type' + $index); as message) { <span class="field-error">{{ message }}</span> }
              </label>
              <label>Number<input [name]="'number' + $index" [(ngModel)]="row.number" placeholder="Enter number" [attr.aria-invalid]="invalid('number' + $index)">
                @if (fieldError('number' + $index); as message) { <span class="field-error">{{ message }}</span> }
              </label>
            </div>
          }
          <datalist id="registration-types">@for (item of options()?.registrationTypes ?? []; track item) { <option [value]="item"></option> }</datalist>
          <button appBtn type="button" (click)="addRegistration()">Add a registration</button>
        </section>
        <app-form-problems [message]="error()" [problems]="problems()" />
        <div class="row">
          <button appBtn type="button" (click)="saveNow()">Save draft</button>
          @if (savedAt(); as at) { <span class="muted" role="status">Draft saved {{ stamp(at) }}</span> }
          <span class="sp"></span>
          <button appBtn type="button" (click)="discard()">Start again</button>
          <button appBtn="primary" type="submit">Check</button>
        </div>
      </form>
    }`,
})
export class OnboardScreen {
  readonly api = inject(OperatorApi);
  readonly zones = timezones();
  statusLabel = organisationStatusLabel;
  invitationLabel = invitationLabel;
  readonly review = signal(false);
  readonly done = signal<(OperatorOnboardResult & { displayName: string }) | null>(null);
  readonly error = signal('');
  /** Problems with no field of their own, such as the request id. Field problems are under their fields. */
  readonly problems = signal<string[]>([]);
  /** The message under each control, by the control's name. */
  readonly fieldErrors = signal<Record<string, string>>({});
  readonly options = signal<OperatorOnboardingOptionsContract | null>(null);
  readonly codeCheck = signal<OperatorCodeCheckContract | null>(null);
  readonly drafted = signal(false);
  /** When the operator last saved the draft by hand; the draft also saves as they type. */
  readonly savedAt = signal('');
  readonly stepUpReady = signal(false);
  readonly months = MONTHS;
  /** The request this form is being sent as. It is kept while the form is unchanged, so a retry is the same request. */
  requestId = '';
  private requestKey = '';
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  /** Why a single operator is onboarding alone; kept in the audit. */
  reason = '';
  readonly languages = signal<string[]>(['en', 'hi', 'ta', 'te', 'bn', 'mr']);
  code = '';
  displayName = '';
  legalName = '';
  email = '';
  phone = '';
  website = '';
  line1 = '';
  line2 = '';
  city = '';
  stateName = '';
  postalCode = '';
  country = 'IN';
  timezone = 'Asia/Kolkata';
  language = 'en';
  region = 'asia-south1';
  adminName = '';
  adminEmail = '';
  modules: string[] = [];
  startMonth = 4;
  fiscalYear = fiscalYear(4);
  receiptPrefix = 'RCPT';
  registrations: RegistrationDraft[] = [];
  /** The form row each registration sent with the last check came from. Blank rows are not sent. */
  private keptRows: number[] = [];
  readonly codeTyped = debounced(() => void this.checkCode(), 400);

  constructor() {
    this.restore();
    // Back from the fresh two-factor check: the form is restored, so open the review ready to confirm.
    const stepUpId = this.route.snapshot.queryParamMap.get('stepUpId');
    const pending = stepUpId ? readPending('onboard', this.code.trim().toLowerCase()) : undefined;
    if (pending?.payload['kind'] === 'onboard') {
      this.reason = pending.payload['reason'] ?? '';
      this.review.set(true);
      this.stepUpReady.set(true);
    }
    if (this.api.can('onboard')) {
      void this.api.onboardingOptions().then((options) => {
        this.options.set(options);
        // A new form starts with Donations ticked, as it always has. A restored draft keeps what the operator chose.
        if (!this.drafted() && !this.modules.length && options.modules.some((m) => m.key === 'donations')) this.modules = ['donations'];
        if (options.languages.length) this.languages.set(options.languages);
      }).catch(() => undefined);
      if (this.code.trim()) void this.checkCode();
    }
  }

  /** The step shown in the progress list: details, then review, then done. */
  step(): number { return this.done() ? 3 : this.review() ? 2 : 1; }

  /** Saves the draft now, and says when. The draft is also saved as the operator types. */
  saveNow(): void {
    this.touch();
    this.savedAt.set(new Date().toISOString());
  }

  /** The regions organisations already use, plus the one on the form, so a saved value is never lost from the list. */
  regionChoices(): string[] {
    return [...new Set([...(this.options()?.regions ?? []), this.region].filter(Boolean))];
  }

  /**
   * The request id stays the same while the form is unchanged, so retrying after a failure is the same request. A changed
   * form gets a new id, because the server refuses an id that is reused for different content.
   */
  private requestFor(body: unknown): string {
    const key = fingerprint(JSON.stringify(body));
    if (!this.requestId || this.requestKey !== key) {
      this.requestId = newRequestId();
      this.requestKey = key;
      this.touch();
    }
    return this.requestId;
  }

  fieldError(name: string): string { return this.fieldErrors()[name] ?? ''; }
  invalid(name: string): 'true' | null { return this.fieldErrors()[name] ? 'true' : null; }

  addRegistration(): void { this.registrations = [...this.registrations, { type: '', number: '' }]; this.touch(); }
  toggleModule(key: string): void {
    this.modules = this.modules.includes(key) ? this.modules.filter((item) => item !== key) : [...this.modules, key];
    this.touch();
  }
  async validate(): Promise<void> { await this.run(true); }

  /** Until the options arrive, assume approval: it is the safer reading, and the server decides in the end. */
  needsApproval(): boolean { return this.options()?.approvalRequired !== false; }

  async submit(): Promise<void> {
    if (this.needsApproval()) { await this.run(false); return; }
    const reason = this.reason.trim();
    if (!reason) { this.error.set('Give the reason, which is kept in the audit.'); return; }
    const target = this.code.trim().toLowerCase();
    const stepUpId = this.route.snapshot.queryParamMap.get('stepUpId') ?? undefined;
    if (this.api.stepUpRequired()) {
      const pending = stepUpId ? readPending('onboard', target) : undefined;
      if (!stepUpId || pending?.payload['kind'] !== 'onboard') {
        // The form is already kept in this browser, so it is waiting when the operator comes back from the check.
        this.touch();
        savePending({ action: 'onboard', target, payload: { kind: 'onboard', reason } });
        try { await this.api.stepUp('onboard', target, returnPath()); } catch (error) { this.error.set(messageOf(error)); }
        return;
      }
    }
    await this.run(false, { reason, ...(stepUpId ? { stepUpId } : {}) });
    // The server spends a step-up whatever the outcome, so the next try needs a new check.
    clearPending();
    this.stepUpReady.set(false);
    await this.router.navigate([], { queryParams: { stepUpId: null }, queryParamsHandling: 'merge', replaceUrl: true });
  }

  outcomeLabel(status: string): string {
    return ['awaiting_approval', 'rejected', 'cancelled', 'expired'].includes(status) ? onboardingStateLabel(status) : organisationStatusLabel(status);
  }
  stamp(value: string): string { return new Date(value).toLocaleString(); }

  /** Whether the code can be used, asked while typing so a taken code is found before the whole form is filled in. */
  async checkCode(): Promise<void> {
    const code = this.code.trim();
    if (!code) { this.codeCheck.set(null); return; }
    try { this.codeCheck.set(await this.api.checkCode(code)); } catch { this.codeCheck.set(null); }
  }

  touch(): void {
    const draft: Draft = {
      code: this.code, displayName: this.displayName, legalName: this.legalName, email: this.email, phone: this.phone,
      website: this.website, line1: this.line1, line2: this.line2, city: this.city, stateName: this.stateName, postalCode: this.postalCode,
      country: this.country, timezone: this.timezone, language: this.language, region: this.region, adminName: this.adminName,
      adminEmail: this.adminEmail, modules: this.modules, startMonth: Number(this.startMonth), fiscalYear: this.fiscalYear,
      receiptPrefix: this.receiptPrefix, registrations: this.registrations, requestId: this.requestId, requestKey: this.requestKey,
    };
    saveDraft(draft);
  }

  discard(): void {
    clearDraft();
    location.reload();
  }

  private restore(): void {
    try {
      const raw = readDraft();
      if (!raw) return;
      const draft = JSON.parse(raw) as Partial<Draft>;
      const text = (value: unknown, fallback: string): string => typeof value === 'string' ? value : fallback;
      this.code = text(draft.code, ''); this.displayName = text(draft.displayName, '');
      this.legalName = text(draft.legalName, ''); this.email = text(draft.email, ''); this.phone = text(draft.phone, '');
      this.website = text(draft.website, ''); this.line1 = text(draft.line1, ''); this.line2 = text(draft.line2, ''); this.city = text(draft.city, '');
      this.stateName = text(draft.stateName, ''); this.postalCode = text(draft.postalCode, ''); this.country = text(draft.country, this.country);
      this.timezone = text(draft.timezone, this.timezone); this.language = text(draft.language, this.language); this.region = text(draft.region, this.region);
      this.adminName = text(draft.adminName, ''); this.adminEmail = text(draft.adminEmail, '');
      this.modules = Array.isArray(draft.modules) ? draft.modules.filter((m): m is string => typeof m === 'string') : [];
      this.startMonth = typeof draft.startMonth === 'number' ? draft.startMonth : this.startMonth;
      this.fiscalYear = text(draft.fiscalYear, this.fiscalYear); this.receiptPrefix = text(draft.receiptPrefix, this.receiptPrefix);
      this.registrations = Array.isArray(draft.registrations)
        ? draft.registrations.filter((r): r is RegistrationDraft => !!r && typeof r.type === 'string' && typeof r.number === 'string') : [];
      this.requestId = typeof draft.requestId === 'string' && REQUEST_ID_SHAPE.test(draft.requestId) ? draft.requestId : '';
      this.requestKey = typeof draft.requestKey === 'string' ? draft.requestKey : '';
      this.drafted.set(!!(this.code || this.displayName || this.adminEmail));
    } catch { /* A damaged draft is ignored. */ }
  }

  private plan(): Record<string, unknown> {
    const blank = (value: string): string | null => value.trim() || null;
    const kept = this.registrations
      .map((row, index) => ({ row, index }))
      .filter(({ row }) => row.type.trim() && row.number.trim());
    this.keptRows = kept.map(({ index }) => index);
    return {
      organisation: {
        code: this.code.trim().toLowerCase(), displayName: this.displayName.trim(), legalName: this.legalName.trim(),
        contact: { email: blank(this.email), phone: blank(this.phone), website: blank(this.website) },
        address: { line1: this.line1.trim(), line2: blank(this.line2), city: this.city.trim(), state: blank(this.stateName), postalCode: this.postalCode.trim(), country: this.country.trim().toUpperCase() },
        timezone: this.timezone.trim(), defaultLanguage: this.language, region: this.region.trim(),
        registrations: kept.map(({ row }) => ({
          type: row.type.trim().toLowerCase(), number: row.number.trim(), issuingAuthority: null, issuedOn: null, expiresOn: null, notes: null,
        })),
      },
      administrator: { name: this.adminName.trim(), email: this.adminEmail.trim() },
      modules: this.modules,
      financialYear: { startMonth: Number(this.startMonth), current: this.fiscalYear.trim() },
      receiptPrefix: this.receiptPrefix.trim() ? this.receiptPrefix.trim().toUpperCase() : null,
    };
  }

  private async run(validateOnly: boolean, extra: { reason?: string; stepUpId?: string } = {}): Promise<void> {
    this.error.set(''); this.problems.set([]); this.fieldErrors.set({});
    try {
      // The id is the same for a check and the onboard that follows it, unless the form changed in between.
      const body = this.plan();
      const input = { requestId: this.requestFor(body), ...body };
      const result = await this.api.onboard({ input, validateOnly, ...extra });
      if (validateOnly) { this.review.set(true); return; }
      this.done.set({ ...result, displayName: this.displayName.trim() });
      this.requestId = '';
      this.requestKey = '';
      clearDraft();
    } catch (error) {
      this.review.set(false);
      this.error.set(messageOf(error));
      this.showProblems(error);
    }
  }

  /** Puts each problem under its own field. Problems with no field, such as the request id, stay in the summary. */
  private showProblems(error: unknown): void {
    const issues = error instanceof OperatorRequestError ? error.fields : [];
    const under: Record<string, string> = {};
    const summary: string[] = [];
    for (const issue of issues) {
      const control = controlOf(issue.path, this.keptRows);
      if (control) under[control] = under[control] ? `${under[control]} ${issue.message}` : issue.message;
      else summary.push(issue.message);
    }
    this.fieldErrors.set(under);
    this.problems.set(summary);
    // Move to the first field with a problem, so the person is not left looking at the top of a long form.
    if (Object.keys(under).length) setTimeout(() => document.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
  }
}
