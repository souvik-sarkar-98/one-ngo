import { Component, ElementRef, computed, effect, inject, signal, viewChild } from '@angular/core';
import { Btn, Icon, LoadingState, PageFrame } from '@onengo/web-kit';
import { t } from '../core/i18n/i18n';
import type { DefinitionKind } from '../core/models';
import { kindName } from '../core/starters';
import { TranslatePipe } from '../services/i18n';
import { MobileFormSheet } from '../ui/form-panel';
import { NoticeFocus } from '../ui/notice-focus';
import { PageBack } from '../ui/page-back';
import { FLOW_NODE_KINDS, NODE_H, NODE_W, boundsOf, curve, edgePath, lanes, linkType, portOut, type FlowEdge, type FlowKind, type FlowNode, type Position } from './builder-flow-graph';
import { BuilderFlowStore, edgeLabel } from './builder-flow-store';

/** Two letters that name a kind on a card, so it can be told apart without colour. */
const CODES: Record<string, string> = { recordType: 'RT', listView: 'LV', automation: 'AU', page: 'PG', workflow: 'WF', action: 'AC', report: 'RP', receiptRule: 'RR', signatory: 'SG' };

/** Kinds a link can start from: a card shows a live output port only for these. */
const SOURCES = new Set<FlowKind>(FLOW_NODE_KINDS.filter((from) => FLOW_NODE_KINDS.some((to) => linkType(from, to))));

type Drag =
  | { type: 'wire' }
  | { type: 'node'; id: string; sx: number; sy: number; at: Position; moved: boolean }
  | { type: 'edge'; id: string; sx: number; sy: number; moved: boolean }
  | { type: 'pan'; sx: number; sy: number; x: number; y: number; moved: boolean };

/** Pointer travel that still counts as a click. */
const CLICK_SLOP = 4;

/**
 * Builder flow map: every record type, list view, page, workflow, action,
 * report and receipt rule as a card, with the links between them drawn as
 * curves. Drag the background to pan, the wheel to zoom, a card to move it,
 * or an output port onto a card it can link to. Links are saved as drafts of
 * the definition they belong to; signatories are saved to the organisation.
 */
@Component({
  selector: 'app-builder-flow-screen',
  imports: [Btn, Icon, LoadingState, MobileFormSheet, NoticeFocus, PageBack, PageFrame, TranslatePipe],
  providers: [BuilderFlowStore],
  styleUrls: ['./builder.css', './builder-flow.css'],
  host: { '(document:keydown.escape)': 'escape()', '(document:fullscreenchange)': 'syncFullscreen()' },
  template: `
    <app-page-frame>
      <header class="builder-head">
        <app-page-back />
        <h1>{{ 'ui.builder.flow.title' | t }}</h1>
        <span class="builder-spacer"></span>
        <button appBtn size="sm" type="button" (click)="store.backToCatalogue()">{{ 'ui.builder.flow.catalogue' | t }}</button>
      </header>
      <p class="muted">{{ (store.canEdit() ? 'ui.builder.flow.intro' : 'ui.builder.flow.introReadOnly') | t }}</p>
      @if (store.error()) { <div class="notice error" role="alert" appNotice appNoticeError>{{ store.error() }}</div> }
      @if (store.notice()) { <div class="notice ok" role="status" appNotice>{{ store.notice() }}</div> }
    </app-page-frame>

    @if (store.loading() && !store.graph().nodes.length) {
      <app-loading-state showLabel [label]="'ui.common.loading' | t" />
    } @else if (!store.graph().nodes.length) {
      <p class="muted">{{ 'ui.builder.flow.empty' | t }}</p>
    } @else {
      <div #fullBox class="flow" [class.is-busy]="store.busy()" [class.is-full]="full()">
        <div class="flow-toolbar" role="toolbar" [attr.aria-label]="'ui.builder.flow.toolbar' | t">
          <div class="flow-search">
            <input
              type="search"
              [value]="store.query()"
              [placeholder]="'ui.builder.flow.searchPlaceholder' | t"
              [attr.aria-label]="'ui.builder.flow.search' | t"
              (input)="store.query.set($any($event.target).value)"
              (keydown.enter)="firstResult()" />
            @if (store.results().length) {
              <ul class="flow-results">
                @for (n of store.results(); track n.id) {
                  <li>
                    <button type="button" class="flow-pick" (click)="store.goTo(n.id)">
                      <span class="flow-code" [class]="'flow-code flow-k-' + n.kind">{{ code(n.kind) }}</span>
                      <span class="flow-results__label">{{ n.label }}</span>
                      <span class="muted">{{ n.key }}</span>
                    </button>
                  </li>
                }
              </ul>
            }
          </div>
          <div class="flow-scope">
            <label>
              <span>{{ 'ui.builder.flow.scope' | t }}</span>
              <select (change)="store.setScope($any($event.target).value || null)">
                <option value="" [selected]="!store.activeScope()">{{ 'ui.builder.flow.scopeAll' | t }}</option>
                @for (n of store.scopeOptions(); track n.id) {
                  <option [value]="n.id" [selected]="store.activeScope() === n.id">{{ n.label }}</option>
                }
              </select>
            </label>
            @if (store.activeScope()) {
              <span class="flow-scope__count" aria-live="polite">{{ 'ui.builder.flow.scopeCount' | t: { shown: store.nodes().length, total: store.graph().nodes.length } }}</span>
              <button appBtn size="sm" type="button" (click)="store.setScope(null)">{{ 'ui.builder.flow.scopeClear' | t }}</button>
            }
          </div>
          <div class="flow-chips" role="group" [attr.aria-label]="'ui.builder.flow.kinds' | t">
            @for (k of kinds; track k) {
              <button type="button" [class]="'flow-chip flow-k-' + k" [attr.aria-pressed]="store.kinds().has(k)" (click)="store.toggleKind(k)">
                <i aria-hidden="true"></i>{{ kindLabel(k) }}
              </button>
            }
          </div>
          <div class="flow-tools">
            <button appBtn size="sm" type="button" (click)="toggleFullscreen()">{{ (full() ? 'ui.builder.flow.exitFullscreen' : 'ui.builder.flow.fullscreen') | t }}</button>
            <button appBtn size="sm" type="button" [attr.aria-pressed]="store.orphansOnly()" [class.is-on]="store.orphansOnly()" (click)="store.toggleOrphans()">{{ 'ui.builder.flow.orphans' | t }}</button>
            <button appBtn size="sm" type="button" (click)="store.resetLayout()">{{ 'ui.builder.flow.resetLayout' | t }}</button>
            <span class="flow-zoom">
              <button appBtn size="sm" type="button" [attr.aria-label]="'ui.builder.flow.zoomOut' | t" (click)="store.zoomBy(1 / 1.2)">&minus;</button>
              <span class="flow-zoom__value" aria-live="polite">{{ zoomText() }}</span>
              <button appBtn size="sm" type="button" [attr.aria-label]="'ui.builder.flow.zoomIn' | t" (click)="store.zoomBy(1.2)">+</button>
              <button appBtn size="sm" type="button" (click)="store.fit()">{{ 'ui.builder.flow.fit' | t }}</button>
            </span>
          </div>
        </div>

        <div class="flow-body">
          <div
            #viewport
            class="flow-viewport"
            [class.is-wiring]="!!store.wiring()"
            [class.is-panning]="panning()"
            tabindex="0"
            role="application"
            [attr.aria-label]="'ui.builder.flow.canvas' | t"
            (pointerdown)="down($event)"
            (pointermove)="move($event)"
            (pointerup)="up($event)"
            (pointercancel)="cancel()"
            (wheel)="wheel($event)">
            <div class="flow-world" [style.transform]="transform()">
              @for (l of laneViews(); track l.kind) {
                <div [class]="'flow-lane flow-k-' + l.kind" [style.left.px]="l.x" [style.width.px]="nodeW" aria-hidden="true">{{ l.label }}</div>
              }
              <svg class="flow-edges" aria-hidden="true">
                <defs>
                  <marker id="flow-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto"><path d="M0 0L10 5L0 10z" class="flow-arrow" /></marker>
                  <marker id="flow-arrow-sel" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto"><path d="M0 0L10 5L0 10z" class="flow-arrow is-selected" /></marker>
                </defs>
                @for (e of edgeViews(); track e.id) {
                  <g [class]="e.cls" [attr.data-edge]="e.id">
                    <path class="flow-edge__hit" [attr.d]="e.d" />
                    <path class="flow-edge__line" [attr.d]="e.d" [attr.marker-end]="e.selected ? 'url(#flow-arrow-sel)' : 'url(#flow-arrow)'" />
                    @if (e.selected) { <text class="flow-edge__label" [attr.x]="e.mx" [attr.y]="e.my - 8">{{ e.label }}</text> }
                  </g>
                }
                @if (rubber(); as r) { <path class="flow-rubber" [attr.d]="r" marker-end="url(#flow-arrow-sel)" /> }
              </svg>
              @for (n of nodeViews(); track n.id) {
                <div
                  [class]="n.cls"
                  [attr.data-id]="n.id"
                  [style.left.px]="n.x"
                  [style.top.px]="n.y"
                  [style.width.px]="nodeW"
                  [style.height.px]="nodeH"
                  tabindex="0"
                  role="button"
                  [attr.aria-pressed]="n.selected"
                  [attr.aria-label]="n.aria"
                  (keydown.enter)="store.selectNode(n.id)"
                  (keydown.space)="$event.preventDefault(); store.selectNode(n.id)">
                  <span class="flow-port flow-port--in" aria-hidden="true"></span>
                  <div class="flow-node__top">
                    <span class="flow-code" aria-hidden="true">{{ n.code }}</span>
                    <span class="flow-node__kind">{{ n.kind }}</span>
                    @if (n.state) { <span class="flow-state" [class]="'flow-state is-' + n.stateId">{{ n.state }}</span> }
                  </div>
                  <div class="flow-node__label">{{ n.node.label }}</div>
                  <div class="flow-node__key">{{ n.node.key }}</div>
                  <span class="flow-port flow-port--out" [class.is-live]="n.live" [attr.data-out]="n.live ? '' : null" aria-hidden="true"></span>
                </div>
              }
            </div>

            @if (store.wiring()) {
              <div class="flow-overlay flow-hint" role="status">{{ 'ui.builder.flow.wiringHint' | t }}</div>
            }
            @if (store.focusId(); as id) {
              <div class="flow-overlay flow-focus">
                <span>{{ 'ui.builder.flow.focusing' | t: { name: store.nodeById().get(id)?.label ?? id } }}</span>
                <button appBtn size="sm" type="button" (click)="store.focusId.set(null)">{{ 'ui.builder.flow.clearFocus' | t }}</button>
              </div>
            }
            <div class="flow-overlay flow-legend" aria-hidden="true">
              @for (k of kinds; track k) {
                <span [class]="'flow-k-' + k"><i></i>{{ kindLabel(k) }}</span>
              }
            </div>
            @if (mini(); as m) {
              <div class="flow-overlay flow-mini" aria-hidden="true" (pointerdown)="miniDown($event, m)">
                <svg #mini [attr.viewBox]="m.box" preserveAspectRatio="xMidYMid meet">
                  @for (r of m.rects; track r.id) { <rect [class]="r.cls" [attr.x]="r.x" [attr.y]="r.y" [attr.width]="nodeW" [attr.height]="nodeH" rx="8" /> }
                  <rect class="flow-mini__view" [attr.x]="m.view.x" [attr.y]="m.view.y" [attr.width]="m.view.w" [attr.height]="m.view.h" [attr.stroke-width]="m.stroke" />
                </svg>
              </div>
            }
          </div>

          @if (store.selection()) {
            <aside class="flow-inspector" [attr.aria-label]="'ui.builder.flow.inspector' | t">
              <div class="flow-inspector__head">
                <h2>{{ inspectorTitle() }}</h2>
                <button appBtn size="sm" type="button" [attr.aria-label]="'ui.common.close' | t" (click)="store.clearSelection()"><app-icon name="close" /></button>
              </div>
              <div class="flow-inspector__body">
                @if (store.selectedNode(); as n) {
                  <dl>
                    <dt>{{ 'ui.builder.kindLabel' | t }}</dt>
                    <dd><span class="flow-code" [class]="'flow-code flow-k-' + n.kind">{{ code(n.kind) }}</span> {{ kindLabel(n.kind) }}</dd>
                    <dt>{{ 'ui.builder.key' | t }}</dt>
                    <dd><code>{{ n.key }}</code></dd>
                    @if (stateText(n); as s) {
                      <dt>{{ 'ui.builder.catalogue.state' | t }}</dt>
                      <dd><span [class]="'flow-state is-' + n.state">{{ s }}</span></dd>
                    }
                  </dl>
                  @if (n.state === 'changed' || n.state === 'draft') { <p class="flow-note">{{ 'ui.builder.flow.unpublished' | t }}</p> }
                  @if (!n.editable && n.kind !== 'signatory') { <p class="flow-note">{{ 'ui.builder.flow.moduleNote' | t }}</p> }

                  <h3>{{ 'ui.builder.flow.incoming' | t: { count: store.incoming().length } }}</h3>
                  <ul class="flow-links">
                    @for (l of store.incoming(); track l.edge.id) {
                      <li>
                        <button type="button" class="flow-pick" (click)="store.selectEdge(l.edge.id)">
                          <span [class]="'flow-code flow-k-' + l.other.kind">{{ code(l.other.kind) }}</span>
                          <span class="flow-links__label">{{ l.other.label }}</span>
                          <span class="muted">{{ label(l.edge.type) }}</span>
                        </button>
                      </li>
                    } @empty { <li class="muted">{{ 'ui.builder.flow.none' | t }}</li> }
                  </ul>
                  <h3>{{ 'ui.builder.flow.outgoing' | t: { count: store.outgoing().length } }}</h3>
                  <ul class="flow-links">
                    @for (l of store.outgoing(); track l.edge.id) {
                      <li>
                        <button type="button" class="flow-pick" (click)="store.selectEdge(l.edge.id)">
                          <span [class]="'flow-code flow-k-' + l.other.kind">{{ code(l.other.kind) }}</span>
                          <span class="flow-links__label">{{ l.other.label }}</span>
                          <span class="muted">{{ label(l.edge.type) }}</span>
                        </button>
                      </li>
                    } @empty { <li class="muted">{{ 'ui.builder.flow.none' | t }}</li> }
                  </ul>

                  <div class="flow-actions">
                    <button appBtn="primary" type="button" (click)="store.open(n)">{{ 'ui.builder.flow.openEditor' | t }}</button>
                    <button appBtn type="button" [attr.aria-pressed]="store.focusId() === n.id" (click)="store.toggleFocus(n.id)">{{ 'ui.builder.flow.focusConnected' | t }}</button>
                    @if (store.addable().length) {
                      <button appBtn type="button" [attr.aria-expanded]="addOpen()" (click)="addOpen.set(!addOpen())">{{ 'ui.builder.flow.addLinked' | t }}</button>
                      @if (addOpen()) {
                        <div class="flow-add" role="group">
                          @for (k of store.addable(); track k) {
                            <button appBtn size="sm" type="button" (click)="startAdd(k)">{{ 'ui.builder.flow.addKind' | t: { kind: kindLabel(k) } }}</button>
                          }
                        </div>
                      }
                    }
                    @if (!store.canEdit()) { <p class="flow-note">{{ 'ui.builder.flow.readOnly' | t }}</p> }
                  </div>
                } @else if (store.selectedEdge(); as e) {
                  @let from = store.nodeById().get(e.from);
                  @let to = store.nodeById().get(e.to);
                  <dl>
                    <dt>{{ 'ui.builder.flow.relationship' | t }}</dt>
                    <dd><strong>{{ label(e.type) }}</strong></dd>
                    <dt>{{ 'ui.builder.flow.from' | t }}</dt>
                    <dd>@if (from) { <button type="button" class="link" (click)="store.selectNode(from.id)">{{ from.label }}</button> }</dd>
                    <dt>{{ 'ui.builder.flow.to' | t }}</dt>
                    <dd>@if (to) { <button type="button" class="link" (click)="store.selectNode(to.id)">{{ to.label }}</button> }</dd>
                  </dl>
                  <div class="flow-actions">
                    @if (e.writable && store.canEdit()) {
                      <button appBtn type="button" [disabled]="store.busy()" (click)="store.unlink(e)">{{ 'ui.builder.flow.removeLink' | t }}</button>
                      <p class="flow-note">{{ (e.type === 'signedBy' ? 'ui.builder.flow.removeNoteSigned' : 'ui.builder.flow.removeNote') | t }}</p>
                    } @else {
                      <p class="flow-note">{{ (e.writable ? 'ui.builder.flow.readOnly' : 'ui.builder.flow.linkReadOnly') | t }}</p>
                    }
                  </div>
                }
              </div>
            </aside>
          }
        </div>
      </div>
    }

    <app-mobile-form-sheet
      [open]="!!store.adding()"
      [title]="addTitle()"
      [saving]="store.busy()"
      [saveLabel]="'ui.common.create' | t"
      (dismissed)="store.cancelAdding()"
      (save)="store.addLinked(newName())">
      <div class="field">
        <label for="flow-new-name">{{ 'ui.builder.name' | t }}</label>
        <input id="flow-new-name" [placeholder]="'ui.builder.namePlaceholder' | t" [value]="newName()" (input)="newName.set($any($event.target).value)" />
      </div>
      @if (store.addError()) { <div class="error" role="alert">{{ store.addError() }}</div> }
    </app-mobile-form-sheet>
  `,
})
export class BuilderFlowScreen {
  readonly store = inject(BuilderFlowStore);
  private readonly viewport = viewChild<ElementRef<HTMLElement>>('viewport');
  private readonly miniMap = viewChild<ElementRef<SVGSVGElement>>('mini');
  private readonly fullBox = viewChild<ElementRef<HTMLElement>>('fullBox');
  /** The map fills the screen: the browser's full screen, or the window where that is not offered. */
  readonly full = signal(false);

  readonly kinds = FLOW_NODE_KINDS;
  readonly nodeW = NODE_W;
  /** A heading over each kind's column, for the kinds that are shown. */
  readonly laneViews = computed(() =>
    lanes(this.store.graph())
      .filter((l) => this.store.kinds().has(l.kind as FlowKind))
      .map((l) => ({ kind: l.kind, x: l.x, label: this.kindLabel(l.kind as FlowKind) })),
  );
  readonly nodeH = NODE_H;
  readonly panning = signal(false);
  readonly addOpen = signal(false);
  readonly newName = signal('');
  private drag: Drag | null = null;

  readonly transform = computed(() => {
    const v = this.store.view();
    return `translate(${v.x}px, ${v.y}px) scale(${v.k})`;
  });
  readonly zoomText = computed(() => `${Math.round(this.store.view().k * 100)}%`);

  readonly nodeViews = computed(() => {
    const store = this.store;
    const positions = store.positions();
    const selection = store.selection();
    const bright = store.bright();
    const wiring = store.wiring();
    const targets = store.targets();
    const editing = store.canEdit();
    return store.nodes().flatMap((node) => {
      const at = positions[node.id];
      if (!at) return [];
      const selected = selection?.type === 'node' && selection.id === node.id;
      const classes = [
        'flow-node',
        `flow-k-${node.kind}`,
        selected && 'is-selected',
        store.found() === node.id && 'is-found',
        bright && !bright.has(node.id) && 'is-dim',
        wiring && wiring.from === node.id && 'is-source',
        wiring && targets.has(node.id) && 'is-target',
        wiring && wiring.from !== node.id && !targets.has(node.id) && 'is-blocked',
      ].filter(Boolean);
      const kind = this.kindLabel(node.kind);
      const state = this.stateText(node);
      return [
        {
          id: node.id,
          node,
          x: at.x,
          y: at.y,
          selected,
          cls: classes.join(' '),
          code: this.code(node.kind),
          kind,
          state,
          stateId: node.state,
          live: editing && SOURCES.has(node.kind),
          aria: `${kind}: ${node.label}${state ? `, ${state}` : ''}`,
        },
      ];
    });
  });

  readonly edgeViews = computed(() => {
    const store = this.store;
    const positions = store.positions();
    const selection = store.selection();
    const bright = store.bright();
    return store.edges().flatMap((edge) => {
      const a = positions[edge.from];
      const b = positions[edge.to];
      if (!a || !b) return [];
      const selected = selection?.type === 'edge' && selection.id === edge.id;
      const dim = !!bright && !(bright.has(edge.from) && bright.has(edge.to));
      return [
        {
          id: edge.id,
          d: edgePath(a, b),
          selected,
          label: edgeLabel(edge.type),
          mx: (a.x + NODE_W + b.x) / 2,
          my: (a.y + b.y) / 2 + NODE_H / 2,
          cls: ['flow-edge', selected && 'is-selected', dim && 'is-dim', !edge.writable && 'is-fixed'].filter(Boolean).join(' '),
        },
      ];
    });
  });

  /** The curve from the card a link starts at to the pointer. */
  readonly rubber = computed(() => {
    const w = this.store.wiring();
    const from = w ? this.store.positions()[w.from] : undefined;
    return w && from ? curve(portOut(from), w.to) : null;
  });

  readonly mini = computed(() => {
    const store = this.store;
    const positions = store.positions();
    const bounds = boundsOf(positions, store.visible());
    const { w, h } = store.size();
    if (!bounds || w <= 0) return null;
    const v = store.view();
    const view = { x: -v.x / v.k, y: -v.y / v.k, w: w / v.k, h: h / v.k };
    const pad = 40;
    const x1 = Math.min(bounds.x1, view.x) - pad;
    const y1 = Math.min(bounds.y1, view.y) - pad;
    const width = Math.max(bounds.x2, view.x + view.w) + pad - x1;
    const height = Math.max(bounds.y2, view.y + view.h) + pad - y1;
    return {
      box: `${x1} ${y1} ${width} ${height}`,
      x1,
      y1,
      width,
      height,
      view,
      stroke: (width / 190) * 1.5,
      rects: store.nodes().flatMap((n) => (positions[n.id] ? [{ id: n.id, x: positions[n.id]!.x, y: positions[n.id]!.y, cls: `flow-k-${n.kind}` }] : [])),
    };
  });

  readonly inspectorTitle = computed(() => {
    const n = this.store.selectedNode();
    return n ? n.label : t('ui.builder.flow.link');
  });

  readonly addTitle = computed(() => {
    const adding = this.store.adding();
    const from = this.store.selectedNode();
    return adding ? t('ui.builder.flow.addTitle', { kind: kindName(adding.kind).toLowerCase(), from: from?.label ?? '' }) : '';
  });

  constructor() {
    // The canvas only exists once there is something to draw, so its size is watched from whenever it appears.
    effect((onCleanup) => {
      const el = this.viewport()?.nativeElement;
      if (!el || typeof ResizeObserver === 'undefined') return;
      const size = () => this.store.size.set({ w: el.clientWidth, h: el.clientHeight });
      size();
      const observer = new ResizeObserver(size);
      observer.observe(el);
      onCleanup(() => observer.disconnect());
    });
  }

  code(kind: FlowKind): string {
    return CODES[kind] ?? '';
  }

  kindLabel(kind: FlowKind): string {
    return kind === 'signatory' ? t('ui.builder.flow.kind.signatory') : kindName(kind as DefinitionKind);
  }

  label(type: FlowEdge['type']): string {
    return edgeLabel(type);
  }

  stateText(node: FlowNode): string {
    return node.state === 'roster' ? '' : t(`ui.builder.flow.state.${node.state}`);
  }

  firstResult(): void {
    const first = this.store.results()[0];
    if (first) this.store.goTo(first.id);
  }

  startAdd(kind: DefinitionKind): void {
    this.newName.set('');
    this.addOpen.set(false);
    this.store.startAdding(kind);
  }

  escape(): void {
    if (this.store.wiring()) {
      this.drag = null;
      this.store.cancelWiring();
      return;
    }
    // The browser leaves its own full screen on Escape; the window fallback has to be left here.
    if (this.full() && !document.fullscreenElement) this.exitFullscreen();
  }

  toggleFullscreen(): void {
    if (this.full()) {
      this.exitFullscreen();
      return;
    }
    const el = this.fullBox()?.nativeElement;
    if (!el) return;
    if (document.fullscreenEnabled && el.requestFullscreen) {
      el.requestFullscreen().catch(() => this.full.set(true));
    } else {
      this.full.set(true);
      this.refit();
    }
  }

  /** Follows the browser: leaving its full screen by its own control clears the flag. */
  syncFullscreen(): void {
    this.full.set(document.fullscreenElement !== null && document.fullscreenElement === this.fullBox()?.nativeElement);
    this.refit();
  }

  private exitFullscreen(): void {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    this.full.set(false);
    this.refit();
  }

  /** The map's size changes with the window; fit once the new size has been measured. */
  private refit(): void {
    setTimeout(() => this.store.fit(), 100);
  }

  // ------------------------------------------------------------- pointer

  private canvas(): DOMRect {
    return this.viewport()!.nativeElement.getBoundingClientRect();
  }

  /** A pointer position as a point of the canvas world. */
  private world(ev: PointerEvent): Position {
    const r = this.canvas();
    const v = this.store.view();
    return { x: (ev.clientX - r.left - v.x) / v.k, y: (ev.clientY - r.top - v.y) / v.k };
  }

  down(ev: PointerEvent): void {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    const target = ev.target as Element;
    if (target.closest('.flow-overlay')) return;
    const node = target.closest<HTMLElement>('[data-id]');
    const edge = target.closest<SVGElement>('[data-edge]');
    this.viewport()!.nativeElement.setPointerCapture(ev.pointerId);
    if (node && target.closest('[data-out]')) {
      this.drag = { type: 'wire' };
      this.store.startWiring(node.dataset['id']!, this.world(ev));
      ev.preventDefault();
      return;
    }
    if (node) {
      const id = node.dataset['id']!;
      this.drag = { type: 'node', id, sx: ev.clientX, sy: ev.clientY, at: this.store.positions()[id] ?? { x: 0, y: 0 }, moved: false };
      return;
    }
    if (edge) {
      this.drag = { type: 'edge', id: edge.getAttribute('data-edge')!, sx: ev.clientX, sy: ev.clientY, moved: false };
      return;
    }
    const v = this.store.view();
    this.drag = { type: 'pan', sx: ev.clientX, sy: ev.clientY, x: v.x, y: v.y, moved: false };
  }

  move(ev: PointerEvent): void {
    const drag = this.drag;
    if (!drag) return;
    if (drag.type === 'wire') return this.store.moveWiring(this.world(ev));
    const dx = ev.clientX - drag.sx;
    const dy = ev.clientY - drag.sy;
    if (!drag.moved && Math.hypot(dx, dy) < CLICK_SLOP) return;
    drag.moved = true;
    if (drag.type === 'pan') {
      this.panning.set(true);
      this.store.pan(dx, dy, { ...this.store.view(), x: drag.x, y: drag.y });
    } else if (drag.type === 'node') {
      const k = this.store.view().k;
      this.store.moveNode(drag.id, { x: Math.round(drag.at.x + dx / k), y: Math.round(drag.at.y + dy / k) });
    }
  }

  up(ev: PointerEvent): void {
    const drag = this.drag;
    this.drag = null;
    this.panning.set(false);
    if (this.viewport()!.nativeElement.hasPointerCapture(ev.pointerId)) this.viewport()!.nativeElement.releasePointerCapture(ev.pointerId);
    if (!drag) return;
    if (drag.type === 'wire') {
      const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>('[data-id]');
      void this.store.finishWiring(over?.dataset['id'] ?? null);
    } else if (drag.type === 'node') {
      if (drag.moved) this.store.saveLayout();
      else this.store.selectNode(drag.id);
    } else if (drag.type === 'edge') {
      if (!drag.moved) this.store.selectEdge(drag.id);
    } else if (!drag.moved) {
      this.store.clearSelection();
    }
  }

  cancel(): void {
    this.drag = null;
    this.panning.set(false);
    this.store.cancelWiring();
  }

  wheel(ev: WheelEvent): void {
    ev.preventDefault();
    const r = this.canvas();
    this.store.zoomBy(ev.deltaY < 0 ? 1.1 : 1 / 1.1, { x: ev.clientX - r.left, y: ev.clientY - r.top });
  }

  /** A press on the mini-map centres the canvas on that spot. */
  miniDown(ev: PointerEvent, m: { x1: number; y1: number; width: number; height: number }): void {
    const svg = this.miniMap()?.nativeElement;
    if (!svg) return;
    const r = svg.getBoundingClientRect();
    const scale = Math.min(r.width / m.width, r.height / m.height);
    const wx = m.x1 + (ev.clientX - r.left - (r.width - m.width * scale) / 2) / scale;
    const wy = m.y1 + (ev.clientY - r.top - (r.height - m.height * scale) / 2) / scale;
    const { w, h } = this.store.size();
    this.store.view.update((v) => ({ ...v, x: w / 2 - wx * v.k, y: h / 2 - wy * v.k }));
  }
}
