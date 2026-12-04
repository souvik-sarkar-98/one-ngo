import { Component, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { OperatorAttentionItem, OperatorHomeContract } from '@onengo/platform/contracts';
import { Btn, FormProblems, PageHead } from '@onengo/web-kit';
import { OperatorApi } from '../services/operator-api';
import { ago } from '../services/labels';

const messageOf = (error: unknown): string => error instanceof Error ? error.message : 'The request failed.';

/**
 * The landing page: what needs an operator, before anything is searched for. Every section is filled by the
 * server only for the actions the operator holds, so an empty section means "not yours" and not "nothing there".
 */
@Component({
  standalone: true, imports: [Btn, FormProblems, PageHead, RouterLink],
  template: `<app-page-head title="Home">
      <button pageHeadActions appBtn size="sm" type="button" (click)="load()">Refresh</button>
    </app-page-head>
    <app-form-problems [message]="error()" />
    @if (home(); as view) {
      @if (view.organisations; as counts) {
        <div class="tiles">
          <a class="tile ok" routerLink="/organisations" [queryParams]="{ status: 'active' }"><span>Active</span><b>{{ counts.active }}</b></a>
          <a class="tile warn" routerLink="/organisations" [queryParams]="{ status: 'suspended' }"><span>Suspended</span><b>{{ counts.suspended }}</b></a>
          <a class="tile bad" routerLink="/organisations/requests" [queryParams]="{ state: 'failed' }"><span>Failed onboardings</span><b>{{ counts.failed }}</b></a>
          <a class="tile" routerLink="/organisations" [queryParams]="{ status: 'closed' }"><span>Closed</span><b>{{ counts.closed }}</b></a>
        </div>
      }
      @if (view.approvals; as waiting) {
        <div class="tiles">
          <a class="tile" [class.warn]="waiting.pending > 0" routerLink="/approvals"><span>Closes waiting for approval</span><b>{{ waiting.pending }}</b></a>
        </div>
      }
      <h2 class="cap">Needs attention</h2>
      @if (notice()) { <p class="notice ok">{{ notice() }}</p> }
      <div class="list">
        @for (item of view.attention; track item.kind + (item.requestId ?? item.code ?? item.operatorId ?? item.title)) {
          <div class="line attn">
            <span class="who"><b>{{ item.title }}</b><span class="muted">{{ item.detail }} · {{ when(item.at) }}</span></span>
            <span class="row">
              @if (item.kind === 'onboarding_failed' && api.can('retry') && item.requestId) {
                <button appBtn="primary" size="sm" type="button" [disabled]="busy() === item.requestId" (click)="retry(item)">Retry</button>
              }
              <a class="open" [routerLink]="link(item).path" [queryParams]="link(item).query">Open</a>
            </span>
          </div>
        } @empty {
          <p class="muted" style="padding:12px">{{ view.organisations || view.security ? 'Nothing needs attention.' : 'Nothing here is yours to act on. Use the menu.' }}</p>
        }
      </div>
      @if (view.security; as security) {
        <h2 class="cap">Security</h2>
        <div class="list">
          <a class="line" routerLink="/activity" [queryParams]="{ tab: 'security' }">
            <span class="who"><b>{{ security.refusedSignIns }} refused console {{ security.refusedSignIns === 1 ? 'sign-in' : 'sign-ins' }}</b><span class="muted">In the last {{ security.days }} days</span></span>
            <span class="open">View</span>
          </a>
        </div>
      }
    }`,
})
export class HomeScreen {
  readonly api = inject(OperatorApi);
  readonly home = signal<OperatorHomeContract | null>(null);
  readonly error = signal('');
  readonly notice = signal('');
  readonly busy = signal('');
  constructor() { void this.load(); }
  when(value: string): string { return ago(value); }

  /** Where Open goes for each kind of item. */
  link(item: OperatorAttentionItem): { path: string[]; query: Record<string, string> } {
    if (item.kind === 'close_pending') return { path: ['/approvals'], query: {} };
    if (item.kind === 'invitation_unused') return { path: ['/operators'], query: {} };
    if (item.kind === 'provider_secret_missing' && this.api.can('sign_in') && item.code) return { path: ['/organisations/sign-in'], query: { code: item.code } };
    if (item.kind === 'temporary_unused' && item.operatorId) return { path: ['/operators', item.operatorId], query: {} };
    if ((item.kind === 'onboarding_failed' || item.kind === 'onboarding_pending') && item.requestId) return { path: ['/organisations/status'], query: { requestId: item.requestId } };
    return { path: ['/organisations/status'], query: { code: item.code ?? '' } };
  }

  async load(): Promise<void> {
    this.error.set('');
    try { this.home.set(await this.api.home()); } catch (error) { this.error.set(messageOf(error)); }
  }

  async retry(item: OperatorAttentionItem): Promise<void> {
    if (!item.requestId) return;
    this.busy.set(item.requestId); this.notice.set(''); this.error.set('');
    try {
      await this.api.retry(item.requestId);
      this.notice.set(`Retried ${item.code ?? item.requestId}.`);
      await this.load();
    } catch (error) { this.error.set(messageOf(error)); }
    finally { this.busy.set(''); }
  }
}
