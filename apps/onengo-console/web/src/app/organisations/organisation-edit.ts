import { Component, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { OperatorOnboardingOptionsContract, OperatorProfileChange } from '@onengo/platform/contracts';
import { Btn, FormProblems } from '@onengo/web-kit';
import { OperatorApi, OperatorRequestError } from '../services/operator-api';

const messageOf = (error: unknown): string => error instanceof Error ? error.message : 'The request failed.';
const problemsOf = (error: unknown): string[] => error instanceof OperatorRequestError ? error.problems : [];

/**
 * Corrections after onboarding: the names and contact details, and modules switched on later. Both need the
 * onboard action and a reason that the audit keeps; the audit records which fields changed, never their values.
 */
@Component({
  selector: 'op-organisation-edit',
  standalone: true, imports: [Btn, FormsModule, FormProblems],
  template: `<section class="card"><h2>Details</h2>
    <app-form-problems [message]="error()" [problems]="problems()" />
    @if (!editing()) {
      <p class="muted">Correct the names or contact details. Fields you leave empty keep their value.</p>
      <button appBtn type="button" (click)="editing.set(true)">Edit details</button>
    } @else {
      <form (ngSubmit)="saveDetails()">
        <div class="grid">
          <label>Display name<input placeholder="Enter display name" name="displayName" [(ngModel)]="displayName" autocomplete="off"></label>
          <label>Legal name<input placeholder="Enter legal name" name="legalName" [(ngModel)]="legalName" autocomplete="off"></label>
          <label>Contact email<input placeholder="Enter email address" name="email" [(ngModel)]="email" autocomplete="off"></label>
          <label>Phone<input placeholder="Enter phone number" name="phone" [(ngModel)]="phone" autocomplete="off"></label>
          <label>Website<input placeholder="Enter website address" name="website" [(ngModel)]="website" autocomplete="off"></label>
        </div>
        <label class="check"><input type="checkbox" name="clearPhone" [(ngModel)]="clearPhone">Remove the phone number</label>
        <label class="check"><input type="checkbox" name="clearWebsite" [(ngModel)]="clearWebsite">Remove the website</label>
        <label>Reason (kept in the audit)<textarea placeholder="Enter a reason" name="reason" rows="2" [(ngModel)]="reason"></textarea></label>
        <div class="row">
          <button appBtn type="button" (click)="editing.set(false)">Cancel</button>
          <button appBtn="primary" type="submit" [disabled]="!reason.trim() || !anyChange()">Save details</button>
        </div>
      </form>
    }
    @if (active()) {
      <h3 class="cap">Modules</h3>
      @if (!choosing()) {
        <p class="muted">Switched on: {{ enabled().length ? enabled().join(', ') : 'none' }}.</p>
        <button appBtn type="button" (click)="startModules()">Add modules</button>
      } @else {
        @if (available().length) {
          @for (module of available(); track module.key) {
            <label class="check"><input type="checkbox" [checked]="picked().includes(module.key)" (change)="pick(module.key)">{{ module.label }}@if (module.dependsOn.length) { <span class="muted"> needs {{ module.dependsOn.join(', ') }}</span> }</label>
          }
          <label>Reason (kept in the audit)<textarea placeholder="Enter a reason" name="moduleReason" rows="2" [(ngModel)]="moduleReason"></textarea></label>
          <div class="row">
            <button appBtn type="button" (click)="choosing.set(false)">Cancel</button>
            <button appBtn="primary" type="button" [disabled]="!picked().length || !moduleReason.trim()" (click)="addModules()">Add the chosen modules</button>
          </div>
        } @else {
          <p class="muted">Every module this installation offers is already on.</p>
          <button appBtn type="button" (click)="choosing.set(false)">Close</button>
        }
      }
    }
  </section>`,
})
export class OrganisationEditCards {
  readonly api = inject(OperatorApi);
  readonly code = input.required<string>();
  readonly active = input(false);
  readonly enabled = input<string[]>([]);
  readonly changed = output<void>();
  readonly error = signal('');
  readonly problems = signal<string[]>([]);
  readonly editing = signal(false);
  readonly choosing = signal(false);
  readonly available = signal<OperatorOnboardingOptionsContract['modules']>([]);
  readonly picked = signal<string[]>([]);
  displayName = '';
  legalName = '';
  email = '';
  phone = '';
  website = '';
  clearPhone = false;
  clearWebsite = false;
  reason = '';
  moduleReason = '';

  anyChange(): boolean {
    return !!(this.displayName.trim() || this.legalName.trim() || this.email.trim() || this.phone.trim() || this.website.trim() || this.clearPhone || this.clearWebsite);
  }

  async saveDetails(): Promise<void> {
    const change: OperatorProfileChange = { reason: this.reason.trim() };
    if (this.displayName.trim()) change.displayName = this.displayName.trim();
    if (this.legalName.trim()) change.legalName = this.legalName.trim();
    if (this.email.trim()) change.email = this.email.trim();
    if (this.clearPhone) change.phone = '';
    else if (this.phone.trim()) change.phone = this.phone.trim();
    if (this.clearWebsite) change.website = '';
    else if (this.website.trim()) change.website = this.website.trim();
    await this.run(async () => {
      await this.api.updateProfile(this.code(), change);
      this.editing.set(false);
      this.displayName = this.legalName = this.email = this.phone = this.website = this.reason = '';
      this.clearPhone = this.clearWebsite = false;
    });
  }

  async startModules(): Promise<void> {
    this.error.set('');
    try {
      const options = await this.api.onboardingOptions();
      this.available.set(options.modules.filter((module) => !this.enabled().includes(module.key)));
      this.picked.set([]);
      this.choosing.set(true);
    } catch (error) { this.error.set(messageOf(error)); }
  }

  pick(key: string): void {
    const current = this.picked();
    this.picked.set(current.includes(key) ? current.filter((item) => item !== key) : [...current, key]);
  }

  async addModules(): Promise<void> {
    await this.run(async () => {
      await this.api.addModules(this.code(), { modules: this.picked(), reason: this.moduleReason.trim() });
      this.choosing.set(false);
      this.moduleReason = '';
    });
  }

  private async run(action: () => Promise<void>): Promise<void> {
    this.error.set(''); this.problems.set([]);
    try { await action(); this.changed.emit(); } catch (error) { this.error.set(messageOf(error)); this.problems.set(problemsOf(error)); }
  }
}