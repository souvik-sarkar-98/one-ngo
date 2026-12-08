import { Component, input } from '@angular/core';
import { Icon } from './icon.js';

/**
 * Nothing to show yet: an icon in a tinted circle, a title, a short explanation and, optionally, actions
 * (anything put inside the tag). It sizes to its content, so a short list never leaves a large blank area.
 * `tone` picks the circle's colour; the title and text carry the meaning, so colour is never the only signal.
 *
 *     <app-empty-state icon="check" tone="ok" title="You're all caught up!" text="New requests appear here." />
 */
@Component({
  selector: 'app-empty-state',
  imports: [Icon],
  template: `
    <div class="es" role="status">
      <span class="es__icon" [class.es__icon--ok]="tone() === 'ok'" [class.es__icon--warn]="tone() === 'warn'"><app-icon [name]="icon()" /></span>
      <p class="es__title">{{ title() }}</p>
      @if (text()) {
        <p class="es__text">{{ text() }}</p>
      }
      <div class="es__actions"><ng-content /></div>
    </div>
  `,
  styles: `
    :host {
      display: block;
    }
    .es {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: var(--space-2, 8px);
      padding: var(--space-6, 24px) var(--space-4, 16px);
      text-align: center;
    }
    .es__icon {
      display: grid;
      place-items: center;
      width: 48px;
      height: 48px;
      border-radius: 50%;
      background: var(--brand-tint-strong, #e8eef4);
      color: var(--brand, #1f5f8b);
      --icon-size: 24px;
    }
    .es__icon--ok {
      background: var(--badge-ok-bg, #e3f4ea);
      color: var(--ok, #1d7a46);
    }
    .es__icon--warn {
      background: var(--badge-warn-bg, #fdf1dc);
      color: var(--warn, #9a6200);
    }
    .es__title {
      margin: var(--space-1, 4px) 0 0;
      font-size: 1rem;
      font-weight: 700;
      color: var(--fg, #1d2733);
    }
    .es__text {
      margin: 0;
      max-width: 34ch;
      font-size: 0.82rem;
      line-height: 1.45;
      color: var(--muted, #5b6878);
    }
    .es__actions:empty {
      display: none;
    }
    .es__actions {
      margin-top: var(--space-2, 8px);
    }
  `,
})
export class EmptyState {
  readonly icon = input('check');
  readonly title = input.required<string>();
  readonly text = input('');
  readonly tone = input<'' | 'ok' | 'warn'>('');
}
