import { NgTemplateOutlet } from '@angular/common';
import { Component, inject } from '@angular/core';
import { EmptyState, Icon, PageFrame, opensInPlace } from '@onengo/web-kit';
import { TranslatePipe } from '../services/i18n';
import { ChipFilterBar } from '../ui/chip-bar';
import { PasskeyNudge } from './passkey-nudge';
import { MobileFormSheet } from '../ui/form-panel';
import { ScreenHeading } from '../ui/screen-heading';
import { Widget } from '../ui/widget';
import { HomeStore } from './home-store';

/**
 * Home (`/`) and a page from More (`/pages/:key`), drawn the same way: the
 * person's pinned lists (Home only); the task cards (the links of the page's
 * task-card widgets, one filter pill per widget, each link a card that opens a
 * form or screen); then the other widgets, two per row on wider screens.
 *
 * Home also greets the person and ends with the record groups, folded away once
 * there is something above them. Its search box narrows the task cards and the
 * record groups together; a page from More has one only when it has task cards.
 */
@Component({
  selector: 'app-home',
  imports: [Widget, MobileFormSheet, ScreenHeading, TranslatePipe, PageFrame, ChipFilterBar, NgTemplateOutlet, Icon, EmptyState, PasskeyNudge],
  providers: [HomeStore],
  styles: `
    :host {
      display: block;
    }
    /* The greeting, in a banner tinted with the organisation's colour. */
    .home__hero {
      margin: 0 0 var(--section-gap, 20px);
      padding: var(--space-3, 12px) var(--space-4, 16px);
      border: 1px solid var(--brand-tint-line);
      border-radius: calc(var(--card-radius, 14px) + 4px);
      background: linear-gradient(135deg, var(--brand-tint-strong), var(--brand-tint) 55%, var(--card));
      box-shadow: var(--card-shadow);
    }
    .home__welcome {
      margin: 0;
      font-size: 1.2rem;
      font-weight: 700;
      text-align: center;
      color: var(--brand);
    }
    /* One block of Home (a group of numbers, Needs attention, Pinned, Start): a light panel with its heading. */
    .home__section {
      margin: 0 0 var(--section-gap, 20px);
      padding: var(--space-4, 16px);
      border: 1px solid var(--card-border);
      border-radius: calc(var(--card-radius, 14px) + 4px);
      background: color-mix(in srgb, var(--card) 70%, transparent);
      box-shadow: var(--card-shadow);
    }
    @media (max-width: 759.98px) {
      .home__section {
        padding: var(--space-3, 12px);
      }
    }
    /* Numbers as compact cards: two across on phones, more on wider screens. A lone last card spans the row on phones. */
    .home__summary {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: var(--space-3, 12px);
      margin: 0;
    }
    .home__summary > app-widget:last-child:nth-child(odd) {
      grid-column: 1 / -1;
    }
    @media (min-width: 760px) {
      .home__summary {
        grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
      }
      .home__summary > app-widget:last-child:nth-child(odd) {
        grid-column: auto;
      }
    }
    .home__attention {
      margin: 0;
    }
    .home__attention .list-row {
      min-height: var(--touch-target, 44px);
      gap: var(--space-3, 12px);
      --icon-size: 20px;
    }
    .home__attention .list-row > app-icon:first-child {
      color: var(--warn);
    }
    .home__updated {
      margin: 0 0 10px;
      font-size: 0.78rem;
    }
    .home__grid {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      column-gap: 12px;
      align-items: start;
    }
    .home__grid--two {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .home__grid--panel {
      row-gap: var(--space-3, 12px);
    }
    .home__full {
      grid-column: 1 / -1;
    }
    .home__field {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    /* A panel's heading, marked by a short bar in the organisation's colour. */
    .home__h {
      display: flex;
      align-items: center;
      gap: var(--space-2, 8px);
      margin: 0 0 var(--space-3, 12px);
      font-size: 0.95rem;
      font-weight: 700;
    }
    .home__h::before {
      content: '';
      flex: 0 0 auto;
      width: 4px;
      height: 1em;
      border-radius: 2px;
      background: var(--brand);
    }
    .home__tasks {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(min(100%, 140px), 1fr));
      gap: var(--space-2, 8px);
      margin: 0;
      padding: 0;
      list-style: none;
    }
    .home__task {
      display: flex;
      flex-direction: column;
      justify-content: center;
      gap: 2px;
      height: 100%;
      min-height: 56px;
      padding: 10px 12px;
      border: 1px solid var(--card-border);
      border-radius: var(--card-radius, 14px);
      background: var(--card);
      color: var(--fg);
      text-decoration: none;
      box-sizing: border-box;
      --icon-size: 18px;
    }
    .home__task:hover,
    .home__task:focus-visible {
      border-color: var(--brand);
      box-shadow: 0 6px 18px rgba(15, 23, 42, 0.08);
    }
    .home__task-area {
      color: var(--help-color, #5b6878);
      font-size: 0.66rem;
      font-weight: 700;
      letter-spacing: 0.04em;
      text-transform: uppercase;
    }
    .home__task-label {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 0.9rem;
      font-weight: 700;
    }
    .home__task-label app-icon {
      color: var(--brand);
    }
    .home__browse {
      margin: var(--space-2, 8px) 0 var(--space-3, 12px);
      border: 1px solid var(--card-border);
      border-radius: var(--card-radius, 14px);
      background: var(--card);
    }
    .home__browse > summary {
      display: flex;
      align-items: center;
      justify-content: space-between;
      min-height: 48px;
      padding: 0 var(--space-4, 16px);
      font-weight: 700;
      font-size: 0.95rem;
      cursor: pointer;
      list-style: none;
    }
    .home__browse > summary::-webkit-details-marker {
      display: none;
    }
    .home__browse > summary::after {
      content: '';
      width: 8px;
      height: 8px;
      border-right: 2px solid currentColor;
      border-bottom: 2px solid currentColor;
      transform: rotate(45deg);
      transition: transform 0.15s ease;
    }
    .home__browse[open] > summary::after {
      transform: rotate(-135deg);
    }
    .home__browse > summary:focus-visible {
      outline: var(--focus-ring);
      outline-offset: -2px;
    }
    .home__browse[open] > summary {
      border-bottom: 1px solid var(--divider);
    }
    .home__browse-body {
      padding: var(--space-1, 4px) var(--space-4, 16px) var(--space-3, 12px);
    }
    @media (prefers-reduced-motion: reduce) {
      .home__browse > summary::after {
        transition: none;
      }
    }
  `,
  template: `
    <app-page-frame>
      @let plan = store.plan();
      @if (store.heading()) {
        <app-screen-heading [text]="store.heading()" />
      }
      @if (store.notice()) {
        <div class="notice error" role="alert">{{ store.notice() }}</div>
      }
      @if (store.denied()) {
        <div class="notice error" role="alert">{{ 'ui.pages.noAccess' | t }}</div>
      }
      @if (!plan) {
        <div class="notice info">{{ 'ui.pages.noAccess' | t }}</div>
      } @else {
        @if (store.isHome()) {
          <div class="home__hero">
            <h1 class="home__welcome">{{ store.welcome() }}</h1>
          </div>
          <app-passkey-nudge />
          @if (store.noRecords()) {
            <div class="notice info">{{ 'ui.home.noAccess' | t }}</div>
          }
        } @else if (store.updated()) {
          <p class="muted home__updated">{{ store.updated() }}</p>
        }
        @if (!store.isHome() && store.areas().length) {
          <input
            type="search"
            class="search-input"
            [attr.aria-label]="'ui.home.search' | t"
            [placeholder]="'ui.home.search' | t"
            [value]="store.query()"
            (input)="search($event)" />
        }

        @for (s of store.summarySections(); track $index) {
          <section class="home__section">
            @if (s.heading) {
              <h2 class="home__h">{{ s.heading }}</h2>
            }
            <div class="home__summary">
              @for (w of s.items; track w.id) {
                <ng-container [ngTemplateOutlet]="widgetTpl" [ngTemplateOutletContext]="{ $implicit: w }" />
              }
            </div>
          </section>
        }

        @let actions = store.attentionCard();
        @if (actions.visible) {
          <section class="home__section">
            <h2 class="home__h">{{ 'ui.home.attention' | t }}</h2>
            @if (actions.items.length) {
              <ul class="panel list-rows home__attention">
                @for (a of actions.items; track a.id) {
                  <li>
                    <a class="list-row" [attr.href]="a.to" (click)="follow($event, a.to)">
                      <app-icon [name]="a.icon" />
                      <span class="list-row__text">
                        <strong>{{ a.label }}</strong>
                      </span>
                      <span class="badge warn">{{ a.count }}</span>
                      <app-icon name="next" />
                    </a>
                  </li>
                }
              </ul>
            } @else {
              <app-empty-state icon="check" tone="ok" [title]="actions.emptyTitle" [text]="actions.emptyText" />
            }
          </section>
        }

        @if (store.pinned().length) {
          <section class="home__section">
            <h2 class="home__h">{{ 'ui.home.pinned' | t }}</h2>
            <div class="home__grid home__grid--panel" [class.home__grid--two]="!store.narrow()">
              @for (w of store.pinned(); track w.id) {
                <ng-container [ngTemplateOutlet]="widgetTpl" [ngTemplateOutletContext]="{ $implicit: w }" />
              }
            </div>
          </section>
        }

        @if (store.areas().length) {
          <section class="home__section">
            <h2 class="home__h">{{ 'ui.home.start' | t }}</h2>
            @if (store.areas().length > 1) {
              <app-chip-filter-bar [chips]="store.areaChips()" [activeId]="store.area() ?? ''" (chipSelect)="store.area.set($event || null)" />
            }
            @if (store.tasks().length) {
              <ul class="home__tasks">
                @for (c of store.tasks(); track c.area + c.to + c.label) {
                  <li>
                    <a class="home__task" [attr.href]="c.to" (click)="follow($event, c.to)">
                      <span class="home__task-area">{{ c.area }}</span>
                      <span class="home__task-label">
                        <span>{{ c.label }}</span>
                        <app-icon name="add" />
                      </span>
                    </a>
                  </li>
                }
              </ul>
            } @else {
              <p class="muted" role="status">{{ 'ui.home.searchEmpty' | t }}</p>
            }
          </section>
        }

        @if (store.others().length) {
          <div class="home__grid" [class.home__grid--two]="!store.narrow()">
            @for (w of store.others(); track w.id) {
              <ng-container [ngTemplateOutlet]="widgetTpl" [ngTemplateOutletContext]="{ $implicit: w }" />
            }
          </div>
        }

        @if (store.groups().length) {
          <details class="home__browse" [open]="store.browseOpen()">
            <summary>{{ 'ui.home.browse' | t }}</summary>
            <div class="home__browse-body">
              @for (w of store.groups(); track w.id) {
                <ng-container [ngTemplateOutlet]="widgetTpl" [ngTemplateOutletContext]="{ $implicit: w }" />
              }
            </div>
          </details>
        } @else if (store.isHome() && store.searching() && !store.areas().length) {
          <p class="muted" role="status">{{ 'ui.home.searchEmpty' | t }}</p>
        }
      }
      <ng-template #widgetTpl let-w>
        <app-widget
          [class.home__full]="w.full"
          [widget]="w.model"
          [loading]="w.loading"
          [error]="w.error"
          [format]="store.format"
          [tag]="w.tag"
          [menu]="w.menu"
          (navigate)="store.open($event)"
          (rowClick)="store.openRow(w.id, $event)"
          (retry)="store.retry(w.id)"
          (menuChoose)="store.choosePinAction(w.id, $event)" />
      </ng-template>
      @defer (when store.renaming()) {
        @if (store.renaming(); as r) {
          <app-mobile-form-sheet [open]="true" [title]="'ui.pins.renameTitle' | t" [saving]="store.saving()" (dismissed)="store.renaming.set(null)" (save)="store.saveRename()">
            <label class="home__field">
              <span>{{ 'ui.pins.name' | t }}</span>
              <input [placeholder]="'ui.placeholder.enterName' | t" type="text" maxlength="80" [value]="r.label" (input)="rename(r.id, $event)" (keydown.enter)="store.saveRename()" />
            </label>
          </app-mobile-form-sheet>
        }
      }
    </app-page-frame>
  `,
})
export class HomeScreen {
  readonly store = inject(HomeStore);

  rename(id: string, e: Event): void {
    this.store.renaming.set({ id, label: (e.target as HTMLInputElement).value });
  }

  search(e: Event): void {
    this.store.query.set((e.target as HTMLInputElement).value);
  }

  /** Follows an in-app link without reloading, unless the person meant a new tab or window. */
  follow(e: MouseEvent, link: string): void {
    if (!opensInPlace(e)) return;
    e.preventDefault();
    this.store.open(link);
  }
}
