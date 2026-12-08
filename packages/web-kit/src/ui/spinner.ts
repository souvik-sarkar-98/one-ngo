import { Component } from '@angular/core';

/**
 * A small spinner for work in one place: a card, a list, a button. It never covers the page, so the rest of the
 * screen stays usable. It is hidden from screen readers; put it in `app-loading-state` (or give its container
 * `role="status"` and a text) so the wait is announced. Size it with `--spinner-size`.
 */
@Component({
  selector: 'app-spinner',
  template: `<span class="spin" aria-hidden="true"></span>`,
  styles: `
    :host {
      display: inline-flex;
      flex: 0 0 auto;
      width: var(--spinner-size, 16px);
      height: var(--spinner-size, 16px);
    }
    .spin {
      width: 100%;
      height: 100%;
      box-sizing: border-box;
      border-radius: 50%;
      border: 2px solid var(--spinner-track, rgba(148, 163, 184, 0.35));
      border-top-color: var(--brand, #1f5f8b);
      animation: app-spinner-turn 0.8s linear infinite;
    }
    @keyframes app-spinner-turn {
      to {
        transform: rotate(360deg);
      }
    }
    @media (prefers-reduced-motion: reduce) {
      .spin {
        animation-duration: 2.4s;
      }
    }
  `,
})
export class Spinner {}
