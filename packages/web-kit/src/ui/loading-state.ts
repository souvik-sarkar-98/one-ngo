import { Component, booleanAttribute, input } from '@angular/core';
import { Spinner } from './spinner.js';

/**
 * "This part is loading": a spinner and a label, announced to screen readers as a status. The label is always
 * in the page for assistive technology; it is drawn on screen only with `showLabel`. It takes the space of the
 * thing that is loading, not the whole page. `inline` keeps it on a text line.
 *
 *     <app-loading-state [label]="'Loading…'" />
 */
@Component({
  selector: 'app-loading-state',
  imports: [Spinner],
  template: `
    <span class="ls" [class.ls--inline]="inline()" role="status" aria-live="polite">
      <app-spinner />
      <span [class.ls__text]="showLabel()" [class.ls__hidden]="!showLabel()">{{ label() }}</span>
    </span>
  `,
  styles: `
    :host {
      display: block;
    }
    :host([inline]) {
      display: inline-block;
    }
    .ls {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: var(--space-2, 8px);
      padding: var(--space-6, 24px) var(--space-4, 16px);
      color: var(--muted, #5b6878);
      font-size: 0.78rem;
    }
    .ls--inline {
      display: inline-flex;
      padding: 0;
    }
    .ls__hidden {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip: rect(0 0 0 0);
      white-space: nowrap;
    }
  `,
})
export class LoadingState {
  /** What a screen reader says, and what shows when `showLabel` is on. */
  readonly label = input.required<string>();
  readonly showLabel = input(false, { transform: booleanAttribute });
  readonly inline = input(false, { transform: booleanAttribute });
}
