import { Component, inject, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { PASSWORD_MIN_LENGTH, newPasswordProblem } from '../core/auth/password-rules';
import { t } from '../core/i18n/i18n';
import { PRODUCT, browserTitle, type SignInOrganisation } from '../core/organisation/organisation';
import { afterPasswordSet, organisationCode } from '../core/organisation/sign-in';
import { organisationLogo } from '../core/shell/shell';
import { applyTheme } from '../core/theme';
import { ApiError } from '../services/api';
import { TranslatePipe } from '../services/i18n';
import { Organisation } from '../services/organisation';
import { Session } from '../services/session';
import { Btn } from '@onengo/web-kit';

@Component({
  selector: 'app-reset-password',
  imports: [Btn, RouterLink, TranslatePipe],
  styles: `
    .brand {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 8px;
      margin-bottom: 16px;
      text-align: center;
    }
    .brand__product {
      font-weight: 700;
      letter-spacing: 0.16em;
      text-transform: uppercase;
      font-size: 0.72rem;
      color: var(--brand);
    }
    .brand__logo {
      width: 88px;
      height: 88px;
      object-fit: contain;
      padding: 10px;
      box-sizing: border-box;
      border-radius: var(--radius);
      background: var(--card);
      border: 1px solid var(--line);
      box-shadow: 0 10px 28px color-mix(in srgb, var(--fg) 8%, transparent);
    }
    .brand__org {
      margin: 4px 0 0;
      font-size: 1.55rem;
      font-weight: 700;
      line-height: 1.2;
      color: var(--fg);
    }
  `,
  template: `
    <div class="auth">
      @if (org(); as o) {
        <div class="brand">
          <span class="brand__product">{{ product }}</span>
          @if (logo()) {
            <img class="brand__logo" [src]="logo()" alt="" />
          }
          <p class="brand__org">{{ o.displayName }}</p>
        </div>
      }
      <h1>{{ (invite ? 'ui.reset.inviteTitle' : 'ui.reset.title') | t }}</h1>
      <div class="card">
        @if (done()) {
          <div class="notice ok" role="status">{{ 'ui.reset.done' | t }}</div>
          <a appBtn="primary" [routerLink]="signIn">{{ 'ui.reset.goToSignIn' | t }}</a>
        } @else if (!token) {
          <div class="notice error">{{ 'ui.reset.incomplete' | t }}</div>
        } @else if (expired()) {
          <div class="notice error">{{ 'ui.reset.expired' | t }}</div>
        } @else if (checking()) {
          <div class="notice" role="status">{{ 'ui.common.loading' | t }}</div>
        } @else {
          <form (submit)="submit($event)" novalidate>
            @if (error()) { <div class="notice error" role="alert">{{ error() }}</div> }
            <div class="field">
              <label for="pw">{{ 'ui.reset.newPassword' | t }}</label>
              <input [placeholder]="'ui.placeholder.enterNewPassword' | t" id="pw" type="password" autocomplete="new-password" [attr.minlength]="minLength" (input)="password.set(value($event))" required />
              <div class="help">{{ 'ui.reset.help' | t }}</div>
            </div>
            <div class="field">
              <label for="pw2">{{ 'ui.reset.again' | t }}</label>
              <input [placeholder]="'ui.placeholder.enterThePasswordAgain' | t" id="pw2" type="password" autocomplete="new-password" (input)="confirm.set(value($event))" required />
            </div>
            <button appBtn="primary" type="submit" [disabled]="busy()">{{ 'ui.reset.save' | t }}</button>
          </form>
        }
      </div>
    </div>
  `,
})
export class ResetPasswordPage {
  private readonly session = inject(Session);
  private readonly organisation = inject(Organisation);
  readonly product = PRODUCT;
  readonly token: string;
  readonly invite: boolean;
  /** The organisation's own sign-in page when the link named it. */
  readonly signIn: string;
  /** The organisation named on the link, once its public identity has loaded. */
  readonly org = signal<SignInOrganisation | null>(null);
  readonly logo = signal<string | null>(null);
  readonly password = signal('');
  readonly confirm = signal('');
  readonly busy = signal(false);
  readonly error = signal('');
  readonly done = signal(false);
  readonly checking = signal(false);
  readonly expired = signal(false);
  readonly minLength = PASSWORD_MIN_LENGTH;
  /** The document theme colour before an organisation theme replaces it. */
  private themeColor: string | null = null;

  constructor() {
    const q = inject(ActivatedRoute).snapshot.queryParamMap;
    this.token = q.get('token') ?? '';
    this.invite = q.get('kind') === 'invite';
    const org = q.get('org');
    if (org) localStorage.setItem('ngo.lastOrganisation', org);
    this.signIn = afterPasswordSet(org);
    inject(Title).setTitle(browserTitle(t(this.invite ? 'ui.reset.inviteTitle' : 'ui.reset.title')));
    // Keep the one-time token out of browser history and any later page addresses.
    history.replaceState(null, '', '/reset-password');
    const code = organisationCode(org);
    if (code) void this.loadOrganisation(code);
    if (this.token) void this.check();
  }

  /**
   * The name, logo and published colours the sign-in page shows. A missing
   * organisation leaves the form as it is: the link can still set a password.
   */
  private async loadOrganisation(code: string): Promise<void> {
    try {
      const found = await this.organisation.gateway.signInOrganisation(code);
      this.org.set(found);
      this.logo.set(organisationLogo(found.logoUrl));
      this.paintTheme(found);
    } catch {
      // The form stays. The organisation is shown only when this lookup succeeds.
    }
  }

  /**
   * Paints the published organisation colours. The sign-in page that follows
   * applies its own theme, so this page does not clear the colours when it leaves.
   */
  private paintTheme(org: SignInOrganisation | null): void {
    const theme = org?.theme ?? null;
    applyTheme(theme ? { key: 'organisation', ...theme } : null);
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) return;
    if (this.themeColor === null) this.themeColor = meta.getAttribute('content') ?? '';
    meta.setAttribute('content', theme?.brand?.trim() || this.themeColor);
  }

  value(e: Event): string {
    return (e.target as HTMLInputElement).value;
  }

  /** An expired or used link is said so here, rather than after a password has been typed and sent. */
  private async check(): Promise<void> {
    this.checking.set(true);
    try {
      this.expired.set(!(await this.session.passwordTokenUsable(this.token)));
    } catch {
      // The form stays: submitting says what went wrong.
    } finally {
      this.checking.set(false);
    }
  }

  async submit(e: Event): Promise<void> {
    e.preventDefault();
    this.error.set('');
    const problem = newPasswordProblem(this.password(), this.confirm());
    if (problem) {
      this.error.set(t(problem));
      return;
    }
    this.busy.set(true);
    try {
      await this.session.completePasswordReset(this.token, this.password());
      this.done.set(true);
    } catch (err) {
      this.error.set(err instanceof ApiError ? err.message : t('ui.reset.failed'));
    } finally {
      this.busy.set(false);
    }
  }
}
