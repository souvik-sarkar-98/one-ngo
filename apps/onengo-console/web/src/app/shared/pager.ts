import { Component, computed, input, output } from '@angular/core';
import { Btn } from '@onengo/web-kit';

/** The page controls under a list: what is shown, out of how many, and Previous and Next. */
@Component({
  selector: 'op-pager',
  standalone: true, imports: [Btn],
  template: `@if (total() > 0) {
    <div class="pager">
      <span role="status">{{ summary() }}</span>
      @if (total() > limit()) {
        <span class="pages">
          <button appBtn size="sm" type="button" [disabled]="offset() === 0" (click)="moved.emit(Math.max(0, offset() - limit()))">Previous</button>
          <button appBtn size="sm" type="button" [disabled]="offset() + shown() >= total()" (click)="moved.emit(offset() + limit())">Next</button>
        </span>
      }
    </div>
  }`,
})
export class Pager {
  protected readonly Math = Math;
  readonly total = input(0);
  readonly offset = input(0);
  readonly limit = input(50);
  /** How many rows this page holds. */
  readonly shown = input(0);
  readonly moved = output<number>();
  readonly summary = computed(() =>
    this.shown() ? `Showing ${this.offset() + 1}–${this.offset() + this.shown()} of ${this.total()}` : `${this.total()} in all`);
}

/** Runs `fn` once typing has paused, so a list is not asked for on every key. */
export function debounced(fn: () => void, wait = 250): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return () => {
    clearTimeout(timer);
    timer = setTimeout(fn, wait);
  };
}