import { NgTemplateOutlet } from '@angular/common';
import { Component, inject, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { ActivatedRoute } from '@angular/router';
import { passkeysSupported } from '../core/auth/passkey';
import { signInRefusalKey } from '../core/auth/sign-in-notice';
import { t } from '../core/i18n/i18n';
import { PRODUCT, browserTitle, type SignInOrganisation } from '../core/organisation/organisation';
import { ANOTHER_ORGANISATION, organisationCode } from '../core/organisation/sign-in';
import { Btn, safeNext } from '@onengo/web-kit';
import { organisationLogo } from '../core/shell/shell';
import { applyTheme } from '../core/theme';
import { pointAppleTitle, pointAppleTouchIcon, pointManifest } from '../pwa/install';
import { ApiError } from '../services/api';
import { TranslatePipe } from '../services/i18n';
import { Session } from '../services/session';
import { SignInStore } from './sign-in-store';

/**
 * The credential tabs and the one-off modes drawn in their place. `password`
 * and `code` are the two tabs; `forgot` (reset link), `ticket` (an
 * authenticator step) and `codeonly` (the generic organisation-code form) take
 * the whole card instead.
 */
type Mode = 'password' | 'code' | 'forgot' | 'ticket' | 'codeonly';

/**
 * Signing in. At `/o/<code>/sign-in` it is the organisation's own page: OneNGO
 * with the NGO's name and logo, its credential tabs, its sign-in provider and
 * no organisation code to type. At `/sign-in` it asks only for the
 * organisation code, then opens that organisation's own page.
 */
@Component({
  selector: 'app-sign-in',
  imports: [Btn, NgTemplateOutlet, TranslatePipe],
  providers: [SignInStore],
  styles: `
    :host {
      display: grid;
      min-height: 100dvh;
      place-items: center;
      box-sizing: border-box;
      padding: 32px 16px;
      background:
        radial-gradient(ellipse 80% 48% at 50% -8%, color-mix(in srgb, var(--brand, #1f5f8b) 22%, transparent), transparent),
        var(--bg, #f5f7fa);
      color: var(--fg, #1c2430);
    }
    .auth {
      margin: 0;
    }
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
      color: var(--brand, #1f5f8b);
    }
    .brand__logo {
      width: 88px;
      height: 88px;
      object-fit: contain;
      padding: 10px;
      box-sizing: border-box;
      border-radius: 24px;
      background: var(--card, #fff);
      border: 1px solid var(--line, #d8dee6);
      box-shadow: 0 10px 28px color-mix(in srgb, var(--fg, #1c2430) 8%, transparent);
    }
    .brand__org {
      margin: 4px 0 0;
      font-size: 1.55rem;
      font-weight: 700;
      line-height: 1.2;
    }
    .tabs {
      margin: -2px -2px 12px;
    }
    .tabs button {
      flex: 1;
      padding: 4px 6px 10px;
      font-weight: 600;
    }
    .field__hint {
      margin: 0 0 12px;
      font-size: 0.85rem;
    }
    /* "Forgot password?" sits close under the password field and above the rule. */
    .auth__more.forgot {
      margin: -4px 0 0;
    }
    /* On phones the link's 44px tap area is mostly empty space, so its margins pull the link in to the text. */
    @media (max-width: 759.98px) {
      .auth__more.forgot {
        margin: -12px 0 -12px;
      }
    }
    /* "or" between the sign-in form and the other ways in. */
    .or {
      display: grid;
      grid-template-columns: 1fr auto 1fr;
      align-items: center;
      gap: 12px;
      margin: 8px 0;
      font-size: 0.82rem;
      color: var(--muted, #5b6878);
    }
    .or::before,
    .or::after {
      content: '';
      height: 1px;
      background: var(--line, #d8dee6);
    }
    /* The other ways in: outlined, so "Sign in" stays the one filled button. */
    .others {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .others .app-btn {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      box-sizing: border-box;
      width: 100%;
    }
    .others .device svg {
      width: 18px;
      height: 18px;
      color: var(--muted, #5b6878);
    }
  `,
  template: `
    <ng-template #passkeyButton>
      <button appBtn type="button" class="device" [disabled]="busy()" (click)="signInWithPasskey()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="15" r="4"/><path d="M10.8 12.2 20 3"/><path d="m16 7 3 3"/><path d="m14 9 2 2"/></svg>{{ 'ui.auth.passkeySignIn' | t }}</button>
    </ng-template>
    <div class="auth">
      <div class="brand">
        <span class="brand__product">{{ product }}</span>
        @if (org(); as o) {
          @if (logo()) {
            <img class="brand__logo" [src]="logo()" alt="" />
          }
          <p class="brand__org">{{ o.displayName }}</p>
        }
      </div>

      @if (orgState() === 'loading') {
        <p class="muted" role="status">{{ 'ui.common.loading' | t }}</p>
      } @else if (orgState() === 'not-found') {
        <h1>{{ 'ui.auth.orgNotFound' | t }}</h1>
        <div class="card">
          <div class="acts">
            <button appBtn="primary" type="button" (click)="useAnother()">{{ 'ui.auth.signInWithCode' | t }}</button>
          </div>
        </div>
      } @else if (mode() === 'codeonly') {
        <h1>{{ 'ui.auth.codeFormTitle' | t }}</h1>
        <form class="card" (submit)="submit($event)">
          @if (error()) { <div class="notice error" role="alert">{{ error() }}</div> }
          <div class="field">
            <label for="org">{{ 'ui.auth.organisationCode' | t }}</label>
            <input id="org" name="org" autocomplete="organization" spellcheck="false" [placeholder]="'ui.auth.organisationCodePlaceholder' | t" [value]="tenant()" (input)="tenant.set(value($event))" required />
          </div>
          <div class="acts">
            <button appBtn="primary" type="submit" [disabled]="busy()">{{ 'ui.auth.continue' | t }}</button>
          </div>
          @if (passkeyCapable()) {
            <div class="or">{{ 'ui.auth.or' | t }}</div>
            <div class="others">
              <ng-container [ngTemplateOutlet]="passkeyButton" />
            </div>
          }
        </form>
        <p class="auth__hint muted">{{ 'ui.auth.codeFormHint' | t }}</p>
      } @else {
        <h1>{{ (mode() === 'forgot' ? 'ui.auth.resetTitle' : 'ui.auth.signIn') | t }}</h1>
        <form class="card" (submit)="submit($event)">
          @if (mode() === 'password' || mode() === 'code') {
            <div class="tabs" role="tablist">
              <button type="button" class="sign-in__tab" role="tab" [attr.aria-selected]="mode() === 'password'" [class.active]="mode() === 'password'" (click)="tab($event, 'password')">{{ 'ui.auth.tabPassword' | t }}</button>
              <button type="button" class="sign-in__tab" role="tab" [attr.aria-selected]="mode() === 'code'" [class.active]="mode() === 'code'" (click)="tab($event, 'code')">{{ 'ui.auth.tabCode' | t }}</button>
            </div>
          }

          @if (error()) { <div class="notice error" role="alert">{{ error() }}</div> }
          @if (info()) { <div class="notice info" role="status">{{ info() }}</div> }

          @if (mode() !== 'ticket') {
            <div class="field">
              <label for="email">{{ 'ui.auth.email' | t }}</label>
              <input id="email" name="email" type="email" autocomplete="username" [placeholder]="'ui.auth.emailPlaceholder' | t" [value]="email()" (input)="email.set(value($event))" required />
            </div>
          }
          @if (mode() === 'password') {
            <div class="field">
              <label for="password">{{ 'ui.auth.password' | t }}</label>
              <input id="password" name="password" type="password" autocomplete="current-password" [placeholder]="'ui.auth.passwordPlaceholder' | t" (input)="password.set(value($event))" required />
            </div>
            <p class="auth__more forgot"><button appBtn="link" type="button" (click)="switchMode($event, 'forgot')">{{ 'ui.auth.forgot' | t }}</button></p>
          } @else if (mode() === 'code' && !codeSent()) {
            <p class="field__hint muted">{{ 'ui.auth.codeHint' | t }}</p>
          } @else if (mode() === 'code' && codeSent()) {
            <div class="field">
              <label for="code">{{ 'ui.auth.emailCode' | t }}</label>
              <input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" [placeholder]="'ui.auth.codePlaceholder' | t" (input)="code.set(value($event))" required />
            </div>
          }
          @if (needTotp() || mode() === 'ticket') {
            <div class="field">
              <label for="totp">{{ 'ui.auth.totp' | t }}</label>
              <input id="totp" name="totp" inputmode="numeric" autocomplete="one-time-code" maxlength="6" [placeholder]="'ui.auth.totpPlaceholder' | t" (input)="totp.set(value($event))" required />
            </div>
          }

          <div class="acts">
            <button appBtn="primary" type="submit" [disabled]="busy()">{{ submitLabel() | t }}</button>
          </div>
          @if (mode() === 'forgot') {
            <p class="auth__more"><button appBtn="link" type="button" (click)="switchMode($event, 'password')">{{ 'ui.auth.backToPassword' | t }}</button></p>
          }

          @let passkey = passkeys() && (mode() === 'password' || mode() === 'code');
          @let sso = mode() === 'ticket' ? [] : providers();
          @if (passkey || sso.length) {
            <div class="or">{{ 'ui.auth.or' | t }}</div>
            <div class="others">
              @if (passkey) {
                <ng-container [ngTemplateOutlet]="passkeyButton" />
              }
              @for (p of sso; track p.id) {
                <a appBtn [href]="providerUrl(p.id)">{{ 'ui.auth.signInWith' | t: { provider: p.label } }}</a>
              }
            </div>
          }
        </form>

        @if (org()) {
          <p class="auth__more switchorg"><button appBtn="link" type="button" (click)="useAnother()">{{ 'ui.auth.useAnother' | t }}</button></p>
        }
      }
    </div>
  `,
})
export class SignInPage {
  private readonly session = inject(Session);
  private readonly store = inject(SignInStore);
  private readonly route = inject(ActivatedRoute);
  private readonly title = inject(Title);

  readonly product = PRODUCT;
  /** Set once the organisation is known to offer passkeys and this browser can use them. */
  readonly passkeys = signal(false);
  /** On the generic code form, whether this browser can use passkeys; the organisation is checked when the button is used. */
  readonly passkeyCapable = signal(false);
  readonly mode = signal<Mode>('password');
  readonly tenant = signal(this.session.lastOrganisation);
  readonly email = signal('');
  readonly password = signal('');
  readonly code = signal('');
  readonly totp = signal('');
  readonly codeSent = signal(false);
  readonly needTotp = signal(false);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly info = signal('');
  readonly providers = signal<{ id: string; label: string }[]>([]);
  /** The organisation of an `/o/<code>/sign-in` page once found. */
  readonly org = signal<SignInOrganisation | null>(null);
  readonly orgState = signal<'none' | 'loading' | 'ready' | 'not-found'>('none');
  readonly logo = signal<string | null>(null);
  private ticket = '';
  /** The document theme colour before an organisation theme replaces it. */
  private themeColor: string | null = null;

  constructor() {
    const q = this.route.snapshot.queryParamMap;
    const refusal = signInRefusalKey(q.get('reason'));
    if (refusal) this.error.set(t(refusal));
    const ticket = q.get('ticket');
    if (ticket) {
      this.ticket = ticket;
      this.mode.set('ticket');
      this.info.set(t('ui.auth.ticketInfo'));
    }
    if (q.has('reason') || q.has('message') || ticket) history.replaceState(null, '', location.pathname);
    const code = this.route.snapshot.paramMap.get('code');
    this.title.setTitle(browserTitle(t('ui.auth.signIn')));
    if (code === null) {
      // The generic /sign-in only collects the organisation code; credentials
      // are entered on that organisation's own page. A two-step ticket is the
      // one exception that stays here. It keeps the default colours.
      this.paintTheme(null);
      if (!ticket) {
        this.mode.set('codeonly');
        void passkeysSupported().then((supported) => this.passkeyCapable.set(supported));
      }
      if (q.has(ANOTHER_ORGANISATION)) this.tenant.set('');
    } else void this.loadOrganisation(code);
  }

  value(e: Event): string {
    return (e.target as HTMLInputElement).value;
  }

  /** The key of the submit button's text. */
  submitLabel(): string {
    switch (this.mode()) {
      case 'forgot':
        return 'ui.auth.sendReset';
      case 'code':
        return this.codeSent() ? 'ui.auth.signIn' : 'ui.auth.sendCode';
      default:
        return 'ui.auth.signIn';
    }
  }

  providerUrl(id: string): string {
    return this.session.providerUrl(id, this.orgCode(), safeNext(this.next()));
  }

  async loadOrganisation(code: string): Promise<void> {
    this.orgState.set('loading');
    try {
      const found = await this.store.organisationFor(code);
      if (found === 'not-found') {
        pointAppleTouchIcon(null);
        pointAppleTitle(null);
        pointManifest(null);
        this.paintTheme(null);
        this.orgState.set('not-found');
        this.title.setTitle(browserTitle(t('ui.auth.signIn')));
        return;
      }
      this.org.set(found);
      this.tenant.set(found.code);
      this.providers.set(found.providers);
      const logo = organisationLogo(found.logoUrl);
      this.logo.set(logo);
      pointAppleTouchIcon(logo ? `/api/auth/organisations/${found.code}/icon/180` : null);
      pointAppleTitle(found.displayName);
      pointManifest(found.code);
      this.paintTheme(found);
      this.title.setTitle(browserTitle(found.displayName));
      this.orgState.set('ready');
      // A passkey saved or used on this device starts by itself, unless the person just signed out
      // or arrived with a message or a two-step ticket to read.
      const auto = this.session.shouldAutoPasskey(found.code);
      void this.session.passkeysOffered(found.code).then((offered) => {
        this.passkeys.set(offered);
        if (offered && auto && this.mode() === 'password' && !this.error() && !this.busy()) void this.signInWithPasskey(true);
      });
    } catch (err) {
      this.paintTheme(null);
      this.orgState.set('none');
      this.error.set(err instanceof ApiError ? err.message : t('ui.auth.failed'));
    }
  }

  /**
   * Paints the published organisation colours. The signed-in shell applies its
   * own theme as it opens, so this page does not clear the colours when it
   * leaves — that would wipe the shell's theme.
   */
  private paintTheme(org: SignInOrganisation | null): void {
    const theme = org?.theme ?? null;
    applyTheme(theme ? { key: 'organisation', ...theme } : null);
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) return;
    if (this.themeColor === null) this.themeColor = meta.getAttribute('content') ?? '';
    meta.setAttribute('content', theme?.brand?.trim() || this.themeColor);
  }

  useAnother(): void {
    void this.store.useAnother(this.next());
  }

  /** Switch between the Password and Email code tabs, keeping the typed email. */
  tab(e: Event, mode: 'password' | 'code'): void {
    e.preventDefault();
    if (this.mode() === mode) return;
    this.mode.set(mode);
    this.codeSent.set(false);
    this.error.set('');
    this.info.set('');
  }

  switchMode(e: Event, mode: Mode): void {
    e.preventDefault();
    this.mode.set(mode);
    this.codeSent.set(false);
    this.error.set('');
    this.info.set('');
  }

  async submit(e: Event): Promise<void> {
    e.preventDefault();
    if (this.mode() === 'codeonly') {
      void this.store.openOrganisation(this.tenant(), this.next());
      return;
    }
    this.busy.set(true);
    this.error.set('');
    const tenant = this.orgCode();
    const totpCode = this.needTotp() ? this.totp().trim() : undefined;
    try {
      switch (this.mode()) {
        case 'forgot':
          await this.session.requestPasswordReset(tenant, this.email());
          this.info.set(t('ui.auth.resetSent'));
          return;
        case 'code':
          if (!this.codeSent()) {
            await this.session.requestCode(tenant, this.email());
            this.codeSent.set(true);
            this.info.set(t('ui.auth.codeSent'));
            return;
          }
          await this.session.signInWithCode({ tenant, email: this.email(), code: this.code().trim(), totpCode });
          break;
        case 'ticket':
          await this.session.completeTwoStepTicket(this.ticket, this.totp().trim());
          break;
        default:
          await this.session.signInWithPassword({ tenant, email: this.email(), password: this.password(), totpCode });
      }
      await this.store.continue(this.next());
    } catch (err) {
      const message = err instanceof ApiError ? err.message : t('ui.auth.failed');
      if (/authenticator app/i.test(message) && this.mode() !== 'ticket') {
        this.needTotp.set(true);
        this.info.set(message);
      } else this.error.set(message);
    } finally {
      this.busy.set(false);
    }
  }

  /**
   * Signs in with a passkey saved on this device. When the prompt is cancelled or there is no
   * passkey here, a tap on the button says so and points to the other ways in; a prompt that
   * started by itself stays quiet and leaves the form as it was.
   */
  async signInWithPasskey(auto = false): Promise<void> {
    const tenant = this.mode() === 'codeonly' ? organisationCode(this.tenant()) : this.orgCode();
    if (!tenant) {
      this.error.set(t('ui.auth.orgNotFound'));
      return;
    }
    this.busy.set(true);
    this.error.set('');
    this.info.set('');
    try {
      const ticket = await this.session.signInWithPasskey(tenant);
      if (ticket) {
        this.ticket = ticket;
        this.mode.set('ticket');
        this.info.set(t('ui.auth.ticketInfo'));
        return;
      }
      await this.store.continue(this.next());
    } catch (err) {
      if (err instanceof DOMException && err.name === 'NotAllowedError') {
        if (!auto) this.error.set(t('ui.auth.passkeyFailed'));
        return;
      }
      // A passkey that started by itself and was refused stays quiet too: the form is right there.
      if (!auto) this.error.set(err instanceof ApiError ? err.message : t('ui.auth.passkeyFailed'));
    } finally {
      this.busy.set(false);
    }
  }

  private next(): string | null {
    return this.route.snapshot.queryParamMap.get('next');
  }

  private orgCode(): string {
    return this.org()?.code ?? this.tenant().trim().toLowerCase();
  }
}
