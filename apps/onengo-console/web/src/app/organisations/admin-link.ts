import { Component, inject, input, signal } from '@angular/core';
import type { OperatorAdministratorLinkContract } from '@onengo/platform/contracts';
import { Btn, FormProblems } from '@onengo/web-kit';
import { OperatorApi } from '../services/operator-api';

const messageOf = (error: unknown): string => error instanceof Error ? error.message : 'The request failed.';

/**
 * Gives the organisation's first administrator a way in when the organisation cannot send email yet. The link lets
 * them choose their own password, so no password is ever handed over. It is shown here once and the console keeps
 * nothing: leaving the page loses it, and a new one stops the old one working.
 */
@Component({
  selector: 'op-admin-link',
  standalone: true, imports: [Btn, FormProblems],
  template: `<section class="card"><h2>First administrator's access</h2>
    <app-form-problems [message]="error()" />
    @if (link(); as made) {
      <p class="notice warn" role="status"><b>Shown once.</b> Anyone with this link can set the password for {{ made.administrator.name }} ({{ made.administrator.email }}). Send it only to them, by a way you trust. It works once and stops working on {{ expires(made.expiresAt) }}.</p>
      <label>Set-password link<input placeholder="Link appears here" readonly [value]="made.url" (focus)="select($event)" aria-label="Set-password link"></label>
      <div class="row">
        <button appBtn="primary" type="button" (click)="copy(made.url)">{{ copied() ? 'Copied' : 'Copy link' }}</button>
        <button appBtn type="button" (click)="done()">Done</button>
        <span class="sp"></span>
      </div>
    } @else {
      <p class="muted">A new organisation has no email set up, so nothing was sent. Make a link and give it to the administrator; they choose their own password. A new link stops the earlier one working.</p>
      <div class="row"><span class="sp"></span><button appBtn="primary" type="button" [disabled]="busy()" (click)="make()">Create set-password link</button></div>
    }
  </section>`,
})
export class AdminLink {
  readonly requestId = input.required<string>();
  private readonly api = inject(OperatorApi);
  readonly link = signal<OperatorAdministratorLinkContract | null>(null);
  readonly error = signal('');
  readonly busy = signal(false);
  readonly copied = signal(false);

  expires(iso: string): string { return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }); }
  select(event: Event): void { (event.target as HTMLInputElement).select(); }

  async make(): Promise<void> {
    this.error.set(''); this.busy.set(true);
    try { this.link.set(await this.api.administratorLink(this.requestId())); this.copied.set(false); }
    catch (error) { this.error.set(messageOf(error)); }
    finally { this.busy.set(false); }
  }

  async copy(url: string): Promise<void> {
    try { await navigator.clipboard.writeText(url); this.copied.set(true); }
    catch { this.error.set('The link could not be copied. Select it and copy it by hand.'); }
  }

  /** Forgets the link. The next one has to be made again. */
  done(): void { this.link.set(null); this.copied.set(false); }
}
