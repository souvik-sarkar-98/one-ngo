import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { failure } from '../core/admin/roles';
import { needsRecordType, newDefinitionBody } from '../core/builder/catalogue';
import { httpBuilder } from '../core/builder/http-builder';
import { toKey } from '../core/fields/fields';
import { t } from '../core/i18n/i18n';
import type { DefinitionKind } from '../core/models';
import { kindName } from '../core/starters';
import { Api } from '../services/api';
import { Organisation } from '../services/organisation';
import { Session } from '../services/session';
import { Viewport } from '../ui/viewport';
import {
  autoLayout,
  boundsOf,
  centreOn,
  checkLink,
  clearLayout,
  documentKeyOf,
  fitView,
  layoutWith,
  linkableKinds,
  loadGraph,
  neighbourIds,
  nodeId,
  parseFocus,
  parseKinds,
  readLayout,
  searchNodes,
  signatoriesWith,
  signatoriesWithout,
  visibleIds,
  withLink,
  withoutLink,
  writeLayout,
  zoomAt,
  type EdgeType,
  type FlowEdge,
  type FlowGraph,
  type FlowKind,
  type FlowNode,
  type LayoutStore,
  type Position,
  type Positions,
  type View,
} from './builder-flow-graph';

export type Selection = { type: 'node' | 'edge'; id: string };

/** A link the person is dragging out of a node, and where the pointer is on the canvas. */
export interface Wiring {
  from: string;
  to: Position;
}

const storage = (): LayoutStore | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
};

/**
 * The flow map's state: the graph and where its nodes sit, what is shown, what
 * is selected, and the links made or removed. A change to a link is saved as
 * a draft of the definition it belongs to (or to the organisation, for
 * signatories), then the map is read again.
 */
@Injectable()
export class BuilderFlowStore {
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly session = inject(Session);
  private readonly organisation = inject(Organisation).gateway;
  private readonly gateway = httpBuilder(inject(Api));
  readonly narrow = inject(Viewport).narrow;

  readonly graph = signal<FlowGraph>({ nodes: [], edges: [] });
  readonly positions = signal<Positions>({});
  readonly view = signal<View>({ x: 20, y: 20, k: 1 });
  /** The canvas's size in pixels; the screen keeps it current. */
  readonly size = signal({ w: 0, h: 0 });
  readonly loading = signal(true);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly notice = signal('');

  readonly kinds = signal<ReadonlySet<FlowKind>>(parseKinds(null));
  readonly orphansOnly = signal(false);
  /** The record type the map is limited to, as a node id; null shows everything. */
  readonly scope = signal<string | null>(null);
  /** The record types the scope picker offers, by name. */
  readonly scopeOptions = computed(() => this.graph().nodes.filter((n) => n.kind === 'recordType').sort((a, b) => a.label.localeCompare(b.label)));
  readonly query = signal('');
  readonly selection = signal<Selection | null>(null);
  /** The node whose neighbours stay bright while the rest dim. */
  readonly focusId = signal<string | null>(null);
  /** The node the search last took the person to. */
  readonly found = signal<string | null>(null);
  readonly wiring = signal<Wiring | null>(null);

  readonly adding = signal<{ kind: DefinitionKind } | null>(null);
  readonly addError = signal('');

  /** Whoever may publish may change links, on a screen big enough to wire on. */
  readonly canEdit = computed(() => !!this.session.me()?.capabilities.publish && !this.narrow());
  private readonly tenant = computed(() => this.session.me()?.tenant.key ?? '');

  /** The scope, if it names a record type that exists; an address with an unknown one shows everything. */
  readonly activeScope = computed(() => {
    const s = this.scope();
    return s && this.nodeById().get(s)?.kind === 'recordType' ? s : null;
  });
  readonly visible = computed(() => visibleIds(this.graph(), { kinds: this.kinds(), orphansOnly: this.orphansOnly(), scope: this.activeScope() }));
  readonly nodes = computed(() => this.graph().nodes.filter((n) => this.visible().has(n.id)));
  readonly edges = computed(() => this.graph().edges.filter((e) => this.visible().has(e.from) && this.visible().has(e.to)));
  readonly nodeById = computed(() => new Map(this.graph().nodes.map((n) => [n.id, n])));
  readonly results = computed(() => searchNodes(this.graph().nodes, this.query()).slice(0, 8));

  /** With a node in focus, the ones that stay bright. */
  readonly bright = computed(() => {
    const id = this.focusId();
    return id ? neighbourIds(this.graph().edges, id) : null;
  });

  readonly selectedNode = computed(() => {
    const s = this.selection();
    return s?.type === 'node' ? (this.nodeById().get(s.id) ?? null) : null;
  });
  readonly selectedEdge = computed(() => {
    const s = this.selection();
    return s?.type === 'edge' ? (this.graph().edges.find((e) => e.id === s.id) ?? null) : null;
  });

  /** The links of the selected node, with the node at the other end. */
  readonly incoming = computed(() => this.linksOf('in'));
  readonly outgoing = computed(() => this.linksOf('out'));

  /** While a link is being dragged: each node it could end on, with what it would be. */
  readonly targets = computed(() => {
    const w = this.wiring();
    const from = w ? this.nodeById().get(w.from) : undefined;
    const out = new Map<string, ReturnType<typeof checkLink>>();
    if (!from) return out;
    for (const n of this.nodes()) {
      const check = checkLink(this.graph(), from, n);
      if (check) out.set(n.id, check);
    }
    return out;
  });

  /** The kinds "Add linked" offers for the selected node. */
  readonly addable = computed(() => {
    const n = this.selectedNode();
    return n && this.canEdit() ? linkableKinds(n.kind).filter((k) => needsRecordType(k) || k === 'page') : [];
  });

  private placed = false;
  private focusParam = signal('');
  /** The address the map wrote itself, so reading it back does not move the view. */
  private written: string | null = null;
  private lastFocused = '';

  constructor() {
    this.route.queryParamMap.pipe(takeUntilDestroyed()).subscribe((p) => {
      this.focusParam.set(p.get('focus') ?? '');
      if (p.has('kinds')) this.kinds.set(parseKinds(p.get('kinds')));
      const record = p.get('recordType');
      this.scope.set(record ? nodeId('recordType', record) : null);
    });
    effect(() => {
      if (this.loading() || this.size().w <= 0) return;
      const focus = this.focusParam();
      untracked(() => {
        if (!this.placed) {
          this.placed = true;
          if (!this.applyFocus(focus)) this.fit();
        } else if (focus !== this.lastFocused) this.applyFocus(focus);
      });
    });
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set('');
    try {
      const graph = await loadGraph(this.gateway, this.organisation);
      this.graph.set(graph);
      this.positions.set(layoutWith(graph, { ...readLayout(storage(), this.tenant()), ...this.positions() }));
      const s = this.selection();
      if (s && !(s.type === 'node' ? graph.nodes.some((n) => n.id === s.id) : graph.edges.some((e) => e.id === s.id))) this.selection.set(null);
    } catch (e) {
      this.error.set(failure(e));
    } finally {
      this.loading.set(false);
    }
  }

  // ------------------------------------------------------------ what is shown

  toggleKind(kind: FlowKind): void {
    const next = new Set(this.kinds());
    if (!next.delete(kind)) next.add(kind);
    this.kinds.set(next);
  }

  toggleOrphans(): void {
    this.orphansOnly.update((v) => !v);
    this.fit();
  }

  /**
   * Limits the map to one record type and what it reaches, or lifts the limit
   * with null. The record type's chip is switched on so it can be seen, the
   * address records the choice, and the view fits what is left.
   */
  setScope(id: string | null): void {
    if (id && !this.kinds().has('recordType')) this.kinds.set(new Set([...this.kinds(), 'recordType']));
    this.scope.set(id);
    const sel = this.selection();
    if (sel?.type === 'node' && !this.visible().has(sel.id)) this.selection.set(null);
    this.focusId.set(null);
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { recordType: id ? id.slice('recordType:'.length) : null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
    this.fit();
  }

  // ---------------------------------------------------------------- the view

  fit(): void {
    const { w, h } = this.size();
    this.view.set(fitView(boundsOf(this.positions(), this.visible()), w, h));
  }

  zoomBy(factor: number, at?: { x: number; y: number }): void {
    const { w, h } = this.size();
    this.view.update((v) => zoomAt(v, at?.x ?? w / 2, at?.y ?? h / 2, factor));
  }

  pan(dx: number, dy: number, from: View): void {
    this.view.set({ ...from, x: from.x + dx, y: from.y + dy });
  }

  centreOnNode(id: string): void {
    const p = this.positions()[id];
    const { w, h } = this.size();
    if (p) this.view.update((v) => centreOn(v, p, w, h));
  }

  /** Goes to a node the search found: shows its kind if hidden, selects it and centres on it. */
  goTo(id: string): void {
    const node = this.nodeById().get(id);
    if (!node) return;
    if (!this.kinds().has(node.kind)) this.kinds.set(new Set([...this.kinds(), node.kind]));
    if (this.orphansOnly()) this.orphansOnly.set(false);
    this.found.set(id);
    this.query.set('');
    this.selectNode(id);
    this.centreOnNode(id);
  }

  // ------------------------------------------------------------- the layout

  moveNode(id: string, to: Position): void {
    this.positions.update((p) => ({ ...p, [id]: to }));
  }

  saveLayout(): void {
    writeLayout(storage(), this.tenant(), this.positions());
  }

  resetLayout(): void {
    clearLayout(storage(), this.tenant());
    this.positions.set(autoLayout(this.graph()));
    this.fit();
    this.say(t('ui.builder.flow.layoutReset'));
  }

  // ------------------------------------------------------------- selection

  selectNode(id: string | null): void {
    this.selection.set(id ? { type: 'node', id } : null);
    this.found.set(null);
    this.writeFocus(id ?? '');
  }

  selectEdge(id: string): void {
    this.selection.set({ type: 'edge', id });
    this.found.set(null);
  }

  clearSelection(): void {
    this.selectNode(null);
  }

  toggleFocus(id: string): void {
    this.focusId.update((v) => (v === id ? null : id));
  }

  // ---------------------------------------------------------------- wiring

  startWiring(from: string, to: Position): void {
    if (this.canEdit()) this.wiring.set({ from, to });
  }

  moveWiring(to: Position): void {
    this.wiring.update((w) => (w ? { ...w, to } : w));
  }

  cancelWiring(): void {
    this.wiring.set(null);
  }

  /** The drag ended over `to`: makes the link when that is a node it can end on. */
  async finishWiring(to: string | null): Promise<void> {
    const w = this.wiring();
    this.wiring.set(null);
    if (!w || !to || !this.targets().has(to)) return;
    await this.link(w.from, to);
  }

  /** Makes a link: sets the target's record type or adds a widget (saved as its draft), or adds a signatory to a document. */
  async link(fromId: string, toId: string): Promise<void> {
    const from = this.nodeById().get(fromId);
    const to = this.nodeById().get(toId);
    const check = from && to ? checkLink(this.graph(), from, to) : null;
    if (!from || !to || !check || !this.canEdit()) return;
    if (check.type === 'signedBy') {
      if (!confirm(t('ui.builder.flow.confirmSignatory', { person: to.label, document: from.label }))) return;
    } else if (check.replaces && !confirm(t('ui.builder.flow.confirmReplace', { name: to.label, from: this.nodeById().get(check.replaces)?.label ?? check.replaces, to: from.label }))) {
      return;
    }
    await this.write(async () => {
      if (check.type === 'signedBy') await this.saveSignatories(from, (ids) => signatoriesWith(ids, to.key));
      else await this.saveBody(to, (body) => withLink(check.type, body, { key: from.key, label: from.label }));
    }, check.type === 'signedBy' ? t('ui.builder.flow.linkedSigned', { person: to.label, document: from.label }) : t('ui.builder.flow.linked', { from: from.label, to: to.label }));
  }

  /** Removes a link by undoing what made it. */
  async unlink(edge: FlowEdge): Promise<void> {
    const from = this.nodeById().get(edge.from);
    const to = this.nodeById().get(edge.to);
    if (!from || !to || !edge.writable || !this.canEdit()) return;
    const message = edge.type === 'signedBy' ? t('ui.builder.flow.confirmUnsign', { person: to.label, document: from.label }) : t('ui.builder.flow.confirmUnlink', { from: from.label, to: to.label });
    if (!confirm(message)) return;
    await this.write(async () => {
      if (edge.type === 'signedBy') await this.saveSignatories(from, (ids) => signatoriesWithout(ids, to.key));
      else await this.saveBody(to, (body) => withoutLink(edge.type, body, { key: from.key }));
      this.selection.set(null);
    }, t('ui.builder.flow.unlinked', { from: from.label, to: to.label }));
  }

  // ---------------------------------------------------------------- add linked

  startAdding(kind: DefinitionKind): void {
    this.addError.set('');
    this.adding.set({ kind });
  }

  cancelAdding(): void {
    this.adding.set(null);
  }

  /** A new draft of `kind`, linked from the selected node, then shown and selected on the map. */
  async addLinked(name: string): Promise<void> {
    const adding = this.adding();
    const source = this.selectedNode();
    const key = toKey(name);
    if (!adding || !source) return;
    if (!key) return this.addError.set(t('ui.builder.catalogue.nameRequired'));
    this.busy.set(true);
    this.addError.set('');
    try {
      if ((await this.gateway.catalogue()).some((i) => i.kind === adding.kind && i.key === key)) {
        return this.addError.set(t('ui.builder.exists', { kind: kindName(adding.kind).toLowerCase(), key }));
      }
      let body = newDefinitionBody(adding.kind, key, name, { recordType: source.kind === 'recordType' ? source.key : '' });
      const type = checkLink(this.graph(), source, { id: `${adding.kind}:${key}`, kind: adding.kind, key, label: name, state: 'draft', editable: true });
      if (type && (type.type === 'pageRecord' || type.type === 'pageList')) body = withLink(type.type, body, { key: source.key, label: source.label });
      await this.gateway.saveDraft(adding.kind, key, body);
      this.adding.set(null);
      await this.load();
      this.say(t('ui.builder.flow.added', { name, from: source.label }));
      const id = `${adding.kind}:${key}`;
      if (this.nodeById().has(id)) this.goTo(id);
    } catch (e) {
      this.addError.set(failure(e));
    } finally {
      this.busy.set(false);
    }
  }

  open(node: FlowNode): void {
    void this.router.navigate(node.kind === 'signatory' ? ['/admin/organisation/signatories'] : ['/builder', node.kind, node.key]);
  }

  backToCatalogue(): void {
    void this.router.navigate(['/builder']);
  }

  // --------------------------------------------------------------- private

  private linksOf(side: 'in' | 'out'): { edge: FlowEdge; other: FlowNode }[] {
    const n = this.selectedNode();
    if (!n) return [];
    return this.graph()
      .edges.filter((e) => (side === 'in' ? e.to : e.from) === n.id)
      .flatMap((edge) => {
        const other = this.nodeById().get(side === 'in' ? edge.from : edge.to);
        return other ? [{ edge, other }] : [];
      });
  }

  private say(message: string): void {
    this.notice.set(message);
  }

  /** The target's draft with a change made to it, saved as its draft. */
  private async saveBody(node: FlowNode, change: (body: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
    const detail = await this.gateway.detail(node.kind, node.key);
    const body = detail.draft?.body ?? detail.published?.body;
    if (!body) throw new Error(t('ui.builder.missing'));
    await this.gateway.saveDraft(node.kind, node.key, change(body));
  }

  private async saveSignatories(document: FlowNode, change: (ids: readonly string[]) => string[]): Promise<void> {
    const key = documentKeyOf(document);
    if (!key) return;
    const current = await this.organisation.documentSignatories();
    await this.organisation.saveDocumentSignatories(key, change(current.sets[key] ?? []));
  }

  private async write(change: () => Promise<void>, done: string): Promise<void> {
    this.busy.set(true);
    this.error.set('');
    this.notice.set('');
    try {
      await change();
      await this.load();
      this.say(done);
    } catch (e) {
      this.error.set(failure(e));
    } finally {
      this.busy.set(false);
    }
  }

  /** Keeps the selected node in the address, so the editor's back button returns to it. */
  private writeFocus(focus: string): void {
    this.written = focus;
    this.lastFocused = focus;
    void this.router.navigate([], { relativeTo: this.route, queryParams: { focus: focus || null }, queryParamsHandling: 'merge', replaceUrl: true });
  }

  /** Selects and centres the node `?focus=` names; false when there is none to show. */
  private applyFocus(focus: string): boolean {
    this.lastFocused = focus;
    if (focus === this.written) return false;
    const target = parseFocus(focus);
    const id = target ? `${target.kind}:${target.key}` : '';
    const node = id ? this.nodeById().get(id) : undefined;
    if (!node) return false;
    if (!this.kinds().has(node.kind)) this.kinds.set(new Set([...this.kinds(), node.kind]));
    this.selection.set({ type: 'node', id });
    this.found.set(id);
    this.view.update((v) => ({ ...v, k: 1 }));
    this.centreOnNode(id);
    return true;
  }
}

/** What an edge between two kinds is called, for the inspector. */
export const edgeLabel = (type: EdgeType): string => t(`ui.builder.flow.edge.${type}`);
