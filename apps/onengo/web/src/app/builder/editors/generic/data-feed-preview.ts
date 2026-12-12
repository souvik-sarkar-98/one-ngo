import { Component, computed, inject, input, signal } from '@angular/core';
import { Session } from '../../../services/session';

/**
 * Shows the published URL for a data feed (`GET /api/data/:code/:feed`)
 * with a one-click copy button.
 */
@Component({
  selector: 'app-data-feed-preview',
  styleUrl: './preview.css',
  template: `
    <div class="notice info" style="margin-bottom: 1rem;">
      @if (url(); as u) {
        <div class="pv__row" style="margin: 0;">
          <span>The feed will be accessible here:</span>
          <code class="pv__mono" style="overflow-wrap: anywhere; flex: 1;">{{ u }}</code>
          <button type="button" class="btn btn--sm" (click)="copy(curl(u))">
            {{ copied() ? 'Copied' : 'Copy curl' }}
          </button>
        </div>
      } @else {
        <span>Set a feed key to see its URL.</span>
      }
    </div>
  `,
})
export class DataFeedPreview {
  private readonly session = inject(Session);
  readonly value = input<unknown>();
  readonly body = input<unknown>();
  readonly copied = signal(false);

  readonly url = computed(() => {
    const tenantKey = this.session.me()?.tenant.key;
    const body = this.body();
    const feedKey = body && typeof body === 'object' && 'key' in body && typeof body.key === 'string' ? body.key.trim() : '';
    if (!tenantKey || !feedKey) return null;
    return `${window.location.origin}/api/data/${encodeURIComponent(tenantKey)}/${encodeURIComponent(feedKey)}`;
  });

  curl(url: string): string {
    return `curl -H "Authorization: ApiKey <key>" "${url}"`;
  }

  copy(text: string): void {
    void navigator.clipboard?.writeText(text).then(() => {
      this.copied.set(true);
      setTimeout(() => this.copied.set(false), 2000);
    });
  }
}
