import { Component, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { OperatorApi } from '../services/operator-api';
import { Btn } from '@onengo/web-kit';

const REFUSED: Record<string, string> = {
  unknown: 'This login is not an operator on this console. Copy the provider and subject below for the person who manages operators.',
  used: 'This temporary login has already been used. A temporary operator can sign in once. Ask the person who manages operators for a new account.',
  reauth: 'Sign in again to confirm this action.',
  provider: 'The identity provider did not complete sign-in. Try again in a moment.',
  mfa: 'The required operator assurance level was not met. Sign in again with two-step verification.',
  ended: 'Your session has ended. Sign in again.',
};

@Component({
  imports: [Btn],
  standalone: true,
  template: `<section class="card"><h1>Sign in</h1>
    <p>Sign in with your identity provider. The account must already be an operator on this console.</p>
    @if (notice(); as text) { <p class="notice error">{{ text }}</p> }
    @if (issuer || subject) {
      <div class="kv">
        <div><b>Provider</b><code>{{ issuer }}</code></div>
        <div><b>Subject</b><code>{{ subject }}</code></div>
      </div>
    }
    <button appBtn="primary" type="button" (click)="signIn()">Continue</button>
  </section>`,
})
export class SignInPage {
  private readonly api = inject(OperatorApi);
  private readonly route = inject(ActivatedRoute);
  readonly issuer = this.route.snapshot.queryParamMap.get('issuer') ?? '';
  readonly subject = this.route.snapshot.queryParamMap.get('subject') ?? '';
  notice(): string { return REFUSED[this.route.snapshot.queryParamMap.get('refused') ?? ''] ?? ''; }
  signIn(): void { this.api.signIn(this.route.snapshot.queryParamMap.get('next') ?? '/home'); }
}

@Component({ standalone: true, template: `<section class="card"><h1>Completing sign-in</h1><p>The console is checking the identity provider response.</p></section>` })
export class CallbackPage {}

@Component({ standalone: true, template: `<section class="card"><h1>Additional verification</h1><p>Go back to the action and sign in again to confirm it. It can be used once, within five minutes.</p></section>` })
export class StepUpPage {}
