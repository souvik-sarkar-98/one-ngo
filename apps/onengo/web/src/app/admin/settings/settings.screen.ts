import { Component, computed, inject, signal } from '@angular/core';
import { Btn, PageFrame, LoadingState } from '@onengo/web-kit';
import { SETTINGS_TABS, type SettingsTab, type SignInSwitches } from '../../core/admin/settings';
import { TranslatePipe } from '../../services/i18n';
import { Session } from '../../services/session';
import { CfForm } from '../../ui/cf-form';
import { ScreenHeading } from '../../ui/screen-heading';
import { FinancialYearsPanel } from './financial-years-panel';
import { SettingsStore } from './settings-store';

/** The title of each tab, from the keys the cards used. */
const TAB_TITLE: Record<SettingsTab, string> = {
  storage: 'ui.admin.settings.storage',
  mail: 'ui.admin.settings.mailTitle',
  emails: 'ui.admin.settings.emailsTitle',
  api: 'ui.admin.settings.apiTitle',
  books: 'ui.admin.settings.booksTitle',
  signIn: 'ui.admin.settings.signIn',
};

/**
 * Organisation settings by topic, one tab each: storage, mail, sign-in emails, API and data feeds, books and numbering,
 * and sign-in methods. The tabs and the one Save share a card; Save sends the edits from every tab in a single request. Sign-in methods are
 * read-only, as the platform operator sets them, except passkey and email-code sign-in: their switches are part of Save, which sends them to the sign-in endpoint and every other edit to the settings endpoint.
 */
@Component({
  selector: 'app-admin-settings',
  imports: [LoadingState, Btn, CfForm, ScreenHeading, TranslatePipe, PageFrame, FinancialYearsPanel],
  providers: [SettingsStore],
  styleUrl: '../admin.css',
  template: `
    <app-page-frame>
      <app-screen-heading [text]="'ui.crumbs.admin.settings' | t" />
      <p class="muted">{{ 'ui.admin.settings.intro' | t }}</p>
      @if (store.notice(); as n) {
        <div class="notice" [class.error]="n.level === 'error'" [class.ok]="n.level === 'success'" role="status">{{ n.message }}</div>
      }
      @if (store.error()) {
        <div class="notice error" role="alert">{{ store.error() }}</div>
      }
      @if (store.loading()) {
        <app-loading-state showLabel [label]="'ui.common.loading' | t" />
      } @else if (store.settings()) {
        <section class="card" [attr.aria-label]="'ui.crumbs.admin.settings' | t">
        <div class="admin__tabs admin__tabs--scroll" role="tablist">
          @for (tab of tabs; track tab) {
            <button
              type="button"
              role="tab"
              class="admin__tab"
              [id]="'settings-tab-' + tab"
              [class.admin__tab--on]="store.tab() === tab"
              [attr.aria-selected]="store.tab() === tab"
              [attr.aria-controls]="'settings-panel-' + tab"
              [attr.tabindex]="store.tab() === tab ? 0 : -1"
              (click)="store.showTab(tab)"
              (keydown)="onKey($event, tab)"
            >
              {{ titles[tab] | t }}
              @if (store.edited().includes(tab)) {
                <span class="admin__tab-dot" aria-hidden="true"></span>
                <span class="admin__sr">{{ 'ui.admin.settings.unsaved' | t }}</span>
              }
            </button>
          }
        </div>
        <div class="admin__panel" role="tabpanel" [id]="'settings-panel-' + store.tab()" [attr.aria-labelledby]="'settings-tab-' + store.tab()">
          @switch (store.tab()) {
            @case ('storage') {
              <div class="admin__line">
                <span class="admin__grow"></span>
                <span class="muted">{{ store.used() }}</span>
              </div>
              <div class="admin__bar" role="progressbar" [attr.aria-label]="'ui.admin.settings.storage' | t" [attr.aria-valuetext]="store.used()" [attr.aria-valuenow]="store.percent()" aria-valuemin="0" aria-valuemax="100"><i [style.width.%]="store.percent()"></i></div>
              <cf-form [fields]="store.storage()" [values]="store.values()" [errors]="store.errors()" idPrefix="org-storage" [columns]="2" (valuesChange)="store.values.set($event)" />
            }
            @case ('mail') {
              <p class="muted">{{ 'ui.admin.settings.mailIntro' | t }}</p>
              <cf-form [fields]="store.mail()" [values]="store.values()" [errors]="store.errors()" idPrefix="org-mail" (valuesChange)="store.values.set($event)" />
            }
            @case ('emails') {
              <p class="muted">{{ 'ui.admin.settings.emailsIntro' | t }}</p>
              <cf-form [fields]="store.emails()" [values]="store.values()" [errors]="store.errors()" idPrefix="org-emails" [columns]="2" (valuesChange)="store.values.set($event)" />
            }
            @case ('api') {
              <cf-form [fields]="store.api()" [values]="store.values()" [errors]="store.errors()" idPrefix="org-api" [columns]="2" [fullWidth]="['corsOrigins']" (valuesChange)="store.values.set($event)" />
            }
            @case ('books') {
              @if (store.settings()!.financialYearFixed) {
                <dl class="admin__kv">
                  <dt>{{ 'ui.admin.settings.fyStart' | t }}</dt>
                  <dd>{{ store.fyMonthLabel() }}</dd>
                </dl>
                <p class="muted">{{ 'ui.admin.settings.fyStartFixed' | t }}</p>
              } @else {
                <cf-form [fields]="store.finance()" [values]="store.values()" [errors]="store.errors()" idPrefix="org-books" (valuesChange)="store.values.set($event)" />
              }
              <app-financial-years-panel />
            }
            @case ('signIn') {
              <p>{{ 'ui.admin.settings.signInIntro' | t }}</p>
              @if (providers(); as list) {
                @if (list.length) {
                  <p>{{ 'ui.admin.settings.signInProviders' | t }}</p>
                  <ul>
                    @for (p of list; track p.id) { <li>{{ p.label }}</li> }
                  </ul>
                } @else {
                  <p>{{ 'ui.admin.settings.signInNone' | t }}</p>
                }
              }
              @switch (store.signIn().state) {
                @case ('loading') {
                  <app-loading-state showLabel [label]="'ui.admin.settings.signInLoading' | t" />
                }
                @case ('ready') {
                  <h3>{{ 'ui.admin.settings.passkeyTitle' | t }}</h3>
                  <label class="admin__line" for="passkey-enabled">
                    <input
                      id="passkey-enabled"
                      type="checkbox"
                      role="switch"
                      data-testid="passkey-enabled"
                      aria-describedby="passkey-help passkey-status"
                      [checked]="isOn('passkeyEnabled')"
                      [disabled]="store.saving()"
                      (change)="onSwitch('passkeyEnabled', $any($event.target))"
                    />
                    <span>{{ 'ui.admin.settings.passkeyLabel' | t }}</span>
                  </label>
                  <p id="passkey-help" class="muted">{{ 'ui.admin.settings.passkeyDescription' | t }}</p>
                  <p id="passkey-status" role="status">{{ (isOn('passkeyEnabled') ? 'ui.admin.settings.passkeyStatusOn' : 'ui.admin.settings.passkeyStatusOff') | t }}</p>

                  <h3>{{ 'ui.admin.settings.emailCodeTitle' | t }}</h3>
                  <label class="admin__line" for="email-code-enabled">
                    <input
                      id="email-code-enabled"
                      type="checkbox"
                      role="switch"
                      data-testid="email-code-enabled"
                      aria-describedby="email-code-help email-code-status"
                      [checked]="isOn('emailCodeEnabled')"
                      [disabled]="store.saving()"
                      (change)="onSwitch('emailCodeEnabled', $any($event.target))"
                    />
                    <span>{{ 'ui.admin.settings.emailCodeLabel' | t }}</span>
                  </label>
                  <p id="email-code-help" class="muted">{{ 'ui.admin.settings.emailCodeDescription' | t }}</p>
                  <p id="email-code-status" role="status">{{ (isOn('emailCodeEnabled') ? 'ui.admin.settings.emailCodeStatusOn' : 'ui.admin.settings.emailCodeStatusOff') | t }}</p>
                }
                @case ('noaccess') {
                  <p class="muted" data-testid="sign-in-noaccess">{{ 'ui.admin.settings.signInNoAccess' | t }}</p>
                }
                @case ('error') {
                  <div class="notice error" role="alert">{{ signInError() }}</div>
                }
              }
            }
          }
        </div>
        <div class="admin__line admin__line--footer admin__savebar">
          @if (store.dirty()) {
            <span class="muted" role="status">{{ 'ui.admin.settings.unsaved' | t }}</span>
          }
          <span class="admin__grow"></span>
          <button appBtn type="button" [disabled]="store.saving() || !store.dirty()" (click)="store.reset()">{{ 'ui.common.reset' | t }}</button>
          <button appBtn="primary" type="button" [disabled]="store.saving() || !store.dirty()" (click)="store.saveAll()">{{ (store.saving() ? 'ui.common.saving' : 'ui.common.save') | t }}</button>
        </div>
        </section>
      }
    </app-page-frame>
  `,
})
export class SettingsScreen {
  readonly store = inject(SettingsStore);
  private readonly session = inject(Session);
  readonly tabs = SETTINGS_TABS;
  readonly titles = TAB_TITLE;
  /** The single sign-on providers the sign-in page offers. The operator sets them; this is read-only. */
  readonly providers = signal<{ id: string; label: string }[] | null>(null);

  /** Whether a sign-in switch is on in the form. Save is what sends it. */
  isOn(which: keyof SignInSwitches): boolean {
    return this.store.signInDraft()?.[which] ?? false;
  }
  readonly signInError = computed(() => {
    const s = this.store.signIn();
    return s.state === 'error' ? s.message : '';
  });

  /** Keeps the switch on the form until Save. */
  onSwitch(which: keyof SignInSwitches, input: HTMLInputElement): void {
    this.store.editSignIn(which, input.checked);
    input.checked = this.isOn(which);
  }

  constructor() {
    const key = this.session.me()?.tenant.key;
    if (key) void this.session.providers(key).then((list) => this.providers.set(list), () => this.providers.set([]));
  }

  /** Left and right move between the tabs; Home and End go to the first and last. */
  onKey(event: KeyboardEvent, tab: SettingsTab): void {
    const at = this.tabs.indexOf(tab);
    const to =
      event.key === 'ArrowRight' ? (at + 1) % this.tabs.length
      : event.key === 'ArrowLeft' ? (at - 1 + this.tabs.length) % this.tabs.length
      : event.key === 'Home' ? 0
      : event.key === 'End' ? this.tabs.length - 1
      : -1;
    if (to < 0) return;
    event.preventDefault();
    const next = this.tabs[to]!;
    this.store.showTab(next);
    queueMicrotask(() => document.getElementById(`settings-tab-${next}`)?.focus());
  }
}
