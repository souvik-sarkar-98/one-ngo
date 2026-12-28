import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { currentDeviceName } from '../core/auth/device-name';
import { createPasskey, passkeysSupported } from '../core/auth/passkey';
import { t } from '../core/i18n/i18n';
import { Btn } from '@onengo/web-kit';
import { ApiError } from '../services/api';
import { TranslatePipe } from '../services/i18n';
import { Passkeys } from '../services/passkeys';
import { Session } from '../services/session';

/** Remembered per person on this device, so "Not now" and a saved passkey both stop the card. */
const dismissedKey = (userId: string) => `ngo.passkeyNudge.dismissed.${userId}`;

/**
 * Home's invitation to save a passkey on this device. It shows only when this
 * browser can use passkeys, the organisation offers them, and the person has
 * none saved. The device's name fills the name field, which the person may change.
 */
@Component({
  selector: 'app-passkey-nudge',
  imports: [Btn, TranslatePipe],
  styles: `
    :host {
      display: block;
    }
    .nudge {
      margin: 0 0 var(--section-gap, 20px);
      padding: var(--space-4, 16px);
      border: 1px solid var(--card-border);
      border-radius: calc(var(--card-radius, 14px) + 4px);
      background: var(--card);
      box-shadow: var(--card-shadow);
    }
    .nudge__title {
      margin: 0 0 4px;
      font-size: 1rem;
      font-weight: 700;
    }
    .nudge__text {
      margin: 0 0 12px;
      font-size: 0.85rem;
    }
    /* The action row stacks full-width buttons; here the save button is only as wide as its label, with "Not now" beside it. */
    .nudge .acts {
      flex-direction: row;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px 12px;
      margin-top: 4px;
      padding-top: 0;
      border-top: 0;
    }
    .nudge .acts > .app-btn {
      flex: 0 0 auto;
      width: auto;
    }
  `,
  template: `
    @if (show()) {
      <section class="nudge" aria-labelledby="nudge-title">
        <h2 id="nudge-title" class="nudge__title">{{ 'ui.passkeys.nudgeTitle' | t }}</h2>
        @if (done()) {
          <div class="notice info" role="status">{{ 'ui.passkeys.added' | t }}</div>
        } @else {
          <p class="muted nudge__text">{{ 'ui.passkeys.nudgeText' | t }}</p>
          @if (error()) { <div class="notice error" role="alert">{{ error() }}</div> }
          <form (submit)="save($event)">
            <div class="field">
              <label for="nudge-name">{{ 'ui.passkeys.name' | t }}</label>
              <input id="nudge-name" name="passkeyName" type="text" maxlength="60" [placeholder]="'ui.passkeys.namePlaceholder' | t" [value]="name()" (input)="editName(value($event))" />
            </div>
            @if (twoStep()) {
              <div class="field">
                <label for="nudge-password">{{ 'ui.auth.password' | t }}</label>
                <input id="nudge-password" name="password" type="password" autocomplete="current-password" [placeholder]="'ui.auth.passwordPlaceholder' | t" [value]="password()" (input)="password.set(value($event))" required />
              </div>
              <div class="field">
                <label for="nudge-code">{{ 'ui.auth.totp' | t }}</label>
                <input id="nudge-code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" [placeholder]="'ui.auth.totpPlaceholder' | t" [value]="code()" (input)="code.set(value($event))" required />
              </div>
              <p class="muted nudge__text">{{ 'ui.passkeys.reauthHint' | t }}</p>
            }
            <div class="acts">
              <button appBtn="primary" type="submit" [disabled]="busy()">{{ 'ui.passkeys.add' | t }}</button>
              <button appBtn="link" type="button" [disabled]="busy()" (click)="dismiss()">{{ 'ui.passkeys.nudgeLater' | t }}</button>
            </div>
          </form>
        }
      </section>
    }
  `,
})
export class PasskeyNudge implements OnInit {
  private readonly session = inject(Session);
  private readonly passkeys = inject(Passkeys);

  readonly show = signal(false);
  readonly done = signal(false);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly password = signal('');
  readonly code = signal('');
  /** The name for the passkey: the device's name until the person types their own. */
  readonly name = signal('');
  private nameEdited = false;
  readonly twoStep = computed(() => !!this.session.me()?.twoStepEnabled);

  async ngOnInit(): Promise<void> {
    void this.suggestName();
    const me = this.session.me();
    if (!me || this.isDismissed(me.userId)) return;
    if (!(await passkeysSupported())) return;
    if (!(await this.session.passkeysOffered(me.tenant.key))) return;
    try {
      if (!(await this.passkeys.list()).length) this.show.set(true);
    } catch {
      // The card stays hidden; it is offered again on the next visit.
    }
  }

  value(e: Event): string {
    return (e.target as HTMLInputElement).value;
  }

  editName(text: string): void {
    this.nameEdited = true;
    this.name.set(text);
  }

  async save(e: Event): Promise<void> {
    e.preventDefault();
    const me = this.session.me();
    if (!me) return;
    this.busy.set(true);
    this.error.set('');
    try {
      const reauth = this.twoStep() ? { password: this.password(), totpCode: this.code().trim() } : {};
      const begun = await this.passkeys.begin(reauth);
      const response = await createPasskey(begun.options);
      // An empty name falls back to the device's name, so nothing has to be typed.
      const name = this.name().trim() || (await currentDeviceName());
      await this.passkeys.confirm(begun.challengeId, response, name);
      this.password.set('');
      this.code.set('');
      this.session.rememberPasskey(me.tenant.key);
      this.remember(me.userId);
      this.done.set(true);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'NotAllowedError') return;
      this.error.set(err instanceof ApiError ? err.message : t('ui.passkeys.failed'));
    } finally {
      this.busy.set(false);
    }
  }

  dismiss(): void {
    const me = this.session.me();
    if (me) this.remember(me.userId);
    this.show.set(false);
  }

  /** Fills the name with the device's name, unless the person has already typed one. */
  private async suggestName(): Promise<void> {
    const suggested = await currentDeviceName();
    if (!this.nameEdited) this.name.set(suggested);
  }

  private isDismissed(userId: string): boolean {
    try {
      return localStorage.getItem(dismissedKey(userId)) === '1';
    } catch {
      return false;
    }
  }

  private remember(userId: string): void {
    try {
      localStorage.setItem(dismissedKey(userId), '1');
    } catch {
      // Private browsing can refuse storage; the card may show again later.
    }
  }
}
