import { FLOW_KINDS } from '../core/builder/catalogue';
import type { BuilderGateway } from '../core/builder/http-builder';
import type { CatalogueItem, DefinitionKind } from '../core/models';
import type { OrganisationGateway } from '../core/organisation/organisation';
import { SIGNATORIES_PER_DOCUMENT, withSignatory, withoutSignatory } from '../core/organisation/signatory-sets';

/**
 * The Builder flow map's model: which definitions link to which, where each
 * node sits, and what a link means when it is made or removed. No Angular
 * here, so every rule can be tested on plain data.
 */

type Body = Record<string, unknown>;

/** A node is a definition, or a person who signs documents (the organisation's roster). */
export type FlowKind = DefinitionKind | 'signatory';

/** `changed`: published, with a newer draft. `roster`: not a definition, so it has no state. */
export type NodeState = 'published' | 'draft' | 'changed' | 'roster';

export interface FlowNode {
  id: string;
  kind: FlowKind;
  key: string;
  label: string;
  state: NodeState;
  /** False for a definition that came with a module (changed in its editor) and for the roster. */
  editable: boolean;
}

/**
 * What a link means. `listView`, `workflow`, `action`, `receiptRule` and
 * `automation` are the record type a definition belongs to. `automationWorkflow`
 * and `automationCreates` are what an automation watches and what it creates.
 */
export type EdgeType =
  | 'listView'
  | 'workflow'
  | 'action'
  | 'receiptRule'
  | 'automation'
  | 'automationWorkflow'
  | 'automationCreates'
  | 'pageRecord'
  | 'pageList'
  | 'pageLink'
  | 'reportData'
  | 'signedBy';

export interface FlowEdge {
  id: string;
  type: EdgeType;
  from: string;
  to: string;
  /** Whether the map can make and remove it. */
  writable: boolean;
}

export interface FlowGraph {
  nodes: FlowNode[];
  edges: FlowEdge[];
}

export interface Position {
  x: number;
  y: number;
}
export type Positions = Record<string, Position>;

export const NODE_W = 196;
export const NODE_H = 72;
export const COLUMN_W = 280;
export const ROW_H = 108;
export const MIN_ZOOM = 0.2;
export const MAX_ZOOM = 2.5;

/** The kinds the map draws, in the order the toolbar chips show them. */
export const FLOW_NODE_KINDS: readonly FlowKind[] = [...FLOW_KINDS, 'signatory'];

/** Kinds that belong to a record type, set by the definition's own `recordType`. */
const RECORD_TYPE_FIELD = new Set<DefinitionKind>(['listView', 'workflow', 'action', 'receiptRule', 'automation']);

export const nodeId = (kind: FlowKind, key: string): string => `${kind}:${key}`;

/** `kind:key` as the flow map's address names a node; null when it is not one. */
export function parseFocus(value: string | null | undefined): { kind: FlowKind; key: string } | null {
  const at = (value ?? '').indexOf(':');
  if (at < 1) return null;
  const kind = value!.slice(0, at);
  const key = value!.slice(at + 1);
  return key && (FLOW_NODE_KINDS as readonly string[]).includes(kind) ? { kind: kind as FlowKind, key } : null;
}

/** The kinds in `?kinds=a,b`, dropping what is not drawn; every kind when none is named. */
export function parseKinds(value: string | null | undefined): Set<FlowKind> {
  const named = (value ?? '').split(',').filter((k): k is FlowKind => (FLOW_NODE_KINDS as readonly string[]).includes(k));
  return new Set(named.length ? named : FLOW_NODE_KINDS);
}

const isBody = (v: unknown): v is Body => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v: unknown): Body[] => (Array.isArray(v) ? v.filter(isBody) : []);
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

/** The page a page's link points at (`/pages/<key>`, or `/` for Home); null for anything else. */
export function pageKeyOf(to: string): string | null {
  const path = to.split(/[?#]/)[0] ?? '';
  const match = /^\/pages\/([^/]+)\/?$/.exec(path);
  if (match) return decodeURIComponent(match[1]!);
  return path === '/' ? 'home' : null;
}

/** The key a document's signatories are kept under: `report:<key>`, or `receipt:<key>` for a receipt rule. */
export function documentKeyOf(node: Pick<FlowNode, 'kind' | 'key'>): string | null {
  if (node.kind === 'report') return `report:${node.key}`;
  if (node.kind === 'receiptRule') return `receipt:${node.key}`;
  return null;
}

const BODY_WRITES = new Set<EdgeType>(['listView', 'workflow', 'action', 'receiptRule', 'automation', 'pageRecord', 'pageList']);

const nodeState = (item: CatalogueItem): NodeState => (item.draftVersion ? (item.publishedVersion ? 'changed' : 'draft') : 'published');

/**
 * The graph for a catalogue. `bodies` holds each definition's draft body, or
 * its published one, by `kind:key`; a definition with neither is left out.
 * Signatories are the roster; `sets` says who signs each document.
 */
export function buildGraph(
  items: CatalogueItem[],
  bodies: Record<string, Body>,
  roster: { id: string; name: string; designation: string }[] = [],
  sets: Record<string, string[]> = {},
): FlowGraph {
  const nodes: FlowNode[] = [];
  const byId = new Map<string, FlowNode>();
  const add = (node: FlowNode) => {
    if (byId.has(node.id)) return;
    byId.set(node.id, node);
    nodes.push(node);
  };
  for (const item of items) {
    if (!(FLOW_KINDS as readonly string[]).includes(item.kind) || item.disabled) continue;
    if (!item.publishedVersion && !item.draftVersion) continue;
    add({ id: nodeId(item.kind, item.key), kind: item.kind, key: item.key, label: item.label || item.key, state: nodeState(item), editable: item.owner !== 'base' });
  }
  for (const person of roster) {
    add({ id: nodeId('signatory', person.id), kind: 'signatory', key: person.id, label: person.designation ? `${person.name}, ${person.designation}` : person.name, state: 'roster', editable: true });
  }

  const edges: FlowEdge[] = [];
  const seen = new Set<string>();
  const link = (type: EdgeType, from: string, to: string) => {
    const a = byId.get(from);
    const b = byId.get(to);
    const id = `${type}|${from}|${to}`;
    if (!a || !b || from === to || seen.has(id)) return;
    seen.add(id);
    edges.push({ id, type, from, to, writable: type === 'signedBy' || (BODY_WRITES.has(type) && b.editable) });
  };

  for (const node of nodes) {
    const body = bodies[node.id];
    if (!body || node.kind === 'signatory') continue;
    if ((RECORD_TYPE_FIELD as ReadonlySet<string>).has(node.kind)) {
      const recordType = text(body['recordType']);
      if (recordType) link(node.kind as EdgeType, nodeId('recordType', recordType), node.id);
    }
    if (node.kind === 'automation') {
      // The workflow whose status changes start it (when one is named), and the record types its create steps make.
      const trigger = body['trigger'];
      const workflow = isBody(trigger) ? text(trigger['workflow']) : '';
      if (workflow) link('automationWorkflow', node.id, nodeId('workflow', workflow));
      for (const action of list(body['actions'])) {
        const created = text(action['recordType']);
        if (action['type'] === 'createRecord' && created) link('automationCreates', node.id, nodeId('recordType', created));
      }
    }
    if (node.kind === 'report') {
      for (const dataset of list(body['datasets'])) {
        const recordType = text(dataset['recordType']);
        if (recordType) link('reportData', nodeId('recordType', recordType), node.id);
      }
    }
    if (node.kind === 'page') {
      for (const widget of list(body['widgets'])) {
        const type = text(widget['type']);
        if ((type === 'stat' || type === 'chart') && text(widget['recordType'])) link('pageRecord', nodeId('recordType', text(widget['recordType'])), node.id);
        if (type === 'list' && text(widget['listView'])) link('pageList', nodeId('listView', text(widget['listView'])), node.id);
        if (type === 'links' || type === 'wizards') {
          for (const item of list(widget['items'])) {
            const page = pageKeyOf(text(item['to']));
            if (page) link('pageLink', node.id, nodeId('page', page));
          }
        }
      }
    }
  }
  for (const node of nodes) {
    const document = documentKeyOf(node);
    if (!document) continue;
    for (const id of sets[document] ?? []) link('signedBy', node.id, nodeId('signatory', id));
  }
  return { nodes, edges };
}

/** Reads every definition's body, a few at a time, and the signatories; a failure to read the signatories leaves them out. */
export async function loadGraph(builder: Pick<BuilderGateway, 'catalogue' | 'detail'>, organisation: Pick<OrganisationGateway, 'documentSignatories'> | null, concurrency = 6): Promise<FlowGraph> {
  const items = (await builder.catalogue()).filter((i) => (FLOW_KINDS as readonly string[]).includes(i.kind) && !i.disabled && (i.publishedVersion || i.draftVersion));
  const bodies: Record<string, Body> = {};
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++]!;
      try {
        const detail = await builder.detail(item.kind, item.key);
        const body = detail.draft?.body ?? detail.published?.body;
        if (body) bodies[nodeId(item.kind, item.key)] = body;
      } catch {
        // A definition that will not load is drawn without its links.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
  let roster: { id: string; name: string; designation: string }[] = [];
  let sets: Record<string, string[]> = {};
  if (organisation) {
    try {
      const people = await organisation.documentSignatories();
      roster = people.signatories;
      sets = people.sets;
    } catch {
      // Without permission to read them, the map has no signatories.
    }
  }
  return buildGraph(items, bodies, roster, sets);
}

// ---------------------------------------------------------------- relations

export const neighbourIds = (edges: FlowEdge[], id: string): Set<string> =>
  new Set([id, ...edges.filter((e) => e.from === id).map((e) => e.to), ...edges.filter((e) => e.to === id).map((e) => e.from)]);

export const degree = (edges: FlowEdge[], id: string): number => edges.filter((e) => e.from === id || e.to === id).length;

/**
 * The node itself and everything it leads to, following the arrows forward.
 * From a record type that is its lists, automations, workflows, actions, receipt
 * rules, reports and pages, the pages those lead to, the workflows its
 * automations start from, and the signatories of its reports and receipts. Nothing is followed backwards, so a signatory's other
 * documents, or the other record types a page shows, are not pulled in.
 */
export function reachableIds(edges: FlowEdge[], id: string): Set<string> {
  const after = new Map<string, FlowEdge[]>();
  for (const e of edges) after.set(e.from, [...(after.get(e.from) ?? []), e]);
  const seen = new Set([id]);
  const todo = [id];
  while (todo.length) {
    const at = todo.pop()!;
    for (const e of after.get(at) ?? []) {
      if (seen.has(e.to)) continue;
      seen.add(e.to);
      // A record type an automation creates is shown, but its own links are not followed: that would bring in its whole chain.
      if (e.type !== 'automationCreates') todo.push(e.to);
    }
  }
  return seen;
}

export interface FlowFilter {
  kinds: ReadonlySet<FlowKind>;
  orphansOnly: boolean;
  /** A node id: when set, only that node and what it reaches are shown. */
  scope?: string | null;
}

/** The nodes the toolbar leaves showing. */
export function visibleIds(graph: FlowGraph, filter: FlowFilter): Set<string> {
  const linked = new Set(graph.edges.flatMap((e) => [e.from, e.to]));
  const reach = filter.scope ? reachableIds(graph.edges, filter.scope) : null;
  return new Set(
    graph.nodes
      .filter((n) => filter.kinds.has(n.kind) && (!filter.orphansOnly || !linked.has(n.id)) && (!reach || reach.has(n.id)))
      .map((n) => n.id),
  );
}

/** Nodes whose label or key holds the text, case-insensitively. */
export function searchNodes(nodes: FlowNode[], query: string): FlowNode[] {
  const q = query.trim().toLowerCase();
  return q ? nodes.filter((n) => n.label.toLowerCase().includes(q) || n.key.toLowerCase().includes(q)) : [];
}

// ---------------------------------------------------------------- wiring

const LINKS: Partial<Record<FlowKind, Partial<Record<FlowKind, EdgeType>>>> = {
  recordType: { listView: 'listView', workflow: 'workflow', action: 'action', receiptRule: 'receiptRule', automation: 'automation', page: 'pageRecord' },
  listView: { page: 'pageList' },
  report: { signatory: 'signedBy' },
  receiptRule: { signatory: 'signedBy' },
};

/** The link a source kind can make to a target kind, if any. */
export const linkType = (from: FlowKind, to: FlowKind): EdgeType | null => LINKS[from]?.[to] ?? null;

/** The kinds a node can be linked to, for "Add linked". Roster people are not created here. */
export const linkableKinds = (from: FlowKind): DefinitionKind[] => Object.keys(LINKS[from] ?? {}).filter((k): k is DefinitionKind => k !== 'signatory');

export interface LinkCheck {
  type: EdgeType;
  /** The target already belongs to another record type, which the link replaces. */
  replaces: string | null;
}

/**
 * Whether `from` may be linked to `to`: the kinds fit, the link is not there
 * yet, the target can be changed here, and a document has room for another
 * signatory. Null when not.
 */
export function checkLink(graph: FlowGraph, from: FlowNode, to: FlowNode): LinkCheck | null {
  if (from.id === to.id) return null;
  const type = linkType(from.kind, to.kind);
  if (!type) return null;
  if (graph.edges.some((e) => e.type === type && e.from === from.id && e.to === to.id)) return null;
  if (type === 'signedBy') {
    return graph.edges.filter((e) => e.type === 'signedBy' && e.from === from.id).length < SIGNATORIES_PER_DOCUMENT ? { type, replaces: null } : null;
  }
  if (!to.editable) return null;
  if ((RECORD_TYPE_FIELD as ReadonlySet<string>).has(to.kind)) {
    const current = graph.edges.find((e) => e.type === type && e.to === to.id);
    return { type, replaces: current ? current.from : null };
  }
  return { type, replaces: null };
}

/** The body with the link made: a record type set, or a widget added that points at the source. A copy; the body is not changed. */
export function withLink(type: EdgeType, body: Body, source: { key: string; label: string }): Body {
  const next = structuredClone(body);
  if (type === 'listView' || type === 'workflow' || type === 'action' || type === 'receiptRule' || type === 'automation') {
    next['recordType'] = source.key;
    return next;
  }
  const widgets = list(next['widgets']);
  if (type === 'pageRecord' && !widgets.some((w) => ['stat', 'chart'].includes(text(w['type'])) && w['recordType'] === source.key)) {
    widgets.push({ type: 'stat', label: source.label, recordType: source.key, measure: 'count' });
  }
  if (type === 'pageList' && !widgets.some((w) => w['type'] === 'list' && w['listView'] === source.key)) {
    widgets.push({ type: 'list', label: source.label, listView: source.key, limit: 5 });
  }
  next['widgets'] = widgets;
  return next;
}

/** The body with the link removed: the record type cleared, or the widgets that point at the source taken out. A copy. */
export function withoutLink(type: EdgeType, body: Body, source: { key: string }): Body {
  const next = structuredClone(body);
  if (type === 'listView' || type === 'workflow' || type === 'action' || type === 'receiptRule' || type === 'automation') {
    if (next['recordType'] === source.key) next['recordType'] = '';
    return next;
  }
  const points = (w: Body) => (type === 'pageRecord' ? ['stat', 'chart'].includes(text(w['type'])) && w['recordType'] === source.key : w['type'] === 'list' && w['listView'] === source.key);
  next['widgets'] = list(next['widgets']).filter((w) => !points(w));
  return next;
}

/** A document's signatories with one added (at the end) or taken out; unchanged when it is full or not there. */
export const signatoriesWith = (ids: readonly string[], id: string): string[] => withSignatory(ids, id);
export const signatoriesWithout = (ids: readonly string[], id: string): string[] => withoutSignatory(ids, ids.indexOf(id));

// ---------------------------------------------------------------- layout

/** The order of the columns, left to right: one column for each kind, so a kind is always found in the same place. */
const LANES: readonly string[] = ['recordType', 'listView', 'automation', 'workflow', 'action', 'receiptRule', 'report', 'page', 'signatory'];

/** The kinds that have a node, in column order, with the x each column starts at. Empty kinds take no room. */
export function lanes(graph: FlowGraph): { kind: string; x: number }[] {
  const present = LANES.filter((k) => graph.nodes.some((n) => n.kind === k));
  return present.map((kind, i) => ({ kind, x: 40 + i * COLUMN_W }));
}

/**
 * A first layout: a column for each kind, record types on the left, then
 * lists, automations, workflows, actions, receipt rules, reports, pages and signatories.
 * Within a column nodes follow the row of their first parent in an earlier
 * column, then name; nodes with no links come last. The same graph always
 * gives the same positions.
 */
export function autoLayout(graph: FlowGraph): Positions {
  const xOf = new Map(lanes(graph).map((l, i) => [l.kind, i]));
  const column = new Map(graph.nodes.map((n) => [n.id, xOf.get(n.kind) ?? 0]));
  const linked = new Set(graph.edges.flatMap((e) => [e.from, e.to]));
  const row = new Map<string, number>();
  const out: Positions = {};
  for (let c = 0; c < xOf.size; c++) {
    const parentRow = (id: string) => {
      const parent = graph.edges.filter((e) => e.to === id && (column.get(e.from) ?? 0) < c).map((e) => row.get(e.from) ?? 0);
      return parent.length ? Math.min(...parent) : Number.MAX_SAFE_INTEGER;
    };
    const here = graph.nodes
      .filter((n) => column.get(n.id) === c)
      .sort((a, b) => Number(!linked.has(a.id)) - Number(!linked.has(b.id)) || parentRow(a.id) - parentRow(b.id) || a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
    let at = 0;
    let gap = false;
    for (const n of here) {
      if (!linked.has(n.id) && !gap && at > 0) {
        at += 0.5;
        gap = true;
      }
      row.set(n.id, at);
      out[n.id] = { x: 40 + c * COLUMN_W, y: 40 + at * ROW_H };
      at += 1;
    }
  }
  return out;
}

/** The auto layout, with any position the person saved for a node that is still there laid over it. */
export function layoutWith(graph: FlowGraph, saved: Positions): Positions {
  const auto = autoLayout(graph);
  const kept: Position[] = [];
  const fresh: string[] = [];
  for (const n of graph.nodes) {
    const p = saved[n.id];
    if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
      auto[n.id] = { x: p.x, y: p.y };
      kept.push(auto[n.id]!);
    } else fresh.push(n.id);
  }
  // A node with no saved place keeps its automatic one, moved down past any card already standing there.
  if (kept.length) {
    const taken = [...kept];
    for (const id of fresh) {
      const at = { ...auto[id]! };
      while (taken.some((o) => Math.abs(o.x - at.x) < NODE_W && Math.abs(o.y - at.y) < NODE_H)) at.y += ROW_H / 2;
      auto[id] = at;
      taken.push(at);
    }
  }
  return auto;
}

// ---------------------------------------------------------------- saved layout

export interface LayoutStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const layoutKey = (tenant: string): string => `ngo.builder.flow.layout.${tenant}`;

export function readLayout(store: LayoutStore | null, tenant: string): Positions {
  try {
    const raw = store?.getItem(layoutKey(tenant));
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (!isBody(parsed)) return {};
    const out: Positions = {};
    for (const [id, p] of Object.entries(parsed)) {
      if (isBody(p) && typeof p['x'] === 'number' && typeof p['y'] === 'number' && Number.isFinite(p['x']) && Number.isFinite(p['y'])) out[id] = { x: p['x'], y: p['y'] };
    }
    return out;
  } catch {
    return {};
  }
}

export function writeLayout(store: LayoutStore | null, tenant: string, positions: Positions): void {
  try {
    store?.setItem(layoutKey(tenant), JSON.stringify(positions));
  } catch {
    // Private mode or a full store: the layout is simply not remembered.
  }
}

export function clearLayout(store: LayoutStore | null, tenant: string): void {
  try {
    store?.removeItem(layoutKey(tenant));
  } catch {
    // Nothing to forget.
  }
}

// ---------------------------------------------------------------- drawing

export interface View {
  x: number;
  y: number;
  k: number;
}
export interface Bounds {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

const clampZoom = (k: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, k));

/** The view after zooming by `factor` around a point of the canvas, so that point stays where it is. */
export function zoomAt(view: View, mx: number, my: number, factor: number): View {
  const k = clampZoom(view.k * factor);
  const wx = (mx - view.x) / view.k;
  const wy = (my - view.y) / view.k;
  return { k, x: mx - wx * k, y: my - wy * k };
}

export function boundsOf(positions: Positions, ids: Iterable<string>): Bounds | null {
  const points = [...ids].map((id) => positions[id]).filter((p): p is Position => !!p);
  if (!points.length) return null;
  return {
    x1: Math.min(...points.map((p) => p.x)),
    y1: Math.min(...points.map((p) => p.y)),
    x2: Math.max(...points.map((p) => p.x + NODE_W)),
    y2: Math.max(...points.map((p) => p.y + NODE_H)),
  };
}

/** The view that shows the whole of `bounds` in a canvas of that size, centred, never larger than 120%. */
export function fitView(bounds: Bounds | null, width: number, height: number, pad = 40): View {
  if (!bounds || width <= 0 || height <= 0) return { x: 20, y: 20, k: 1 };
  const w = bounds.x2 - bounds.x1;
  const h = bounds.y2 - bounds.y1;
  const k = clampZoom(Math.min(1.2, (width - pad * 2) / w, (height - pad * 2) / h));
  return { k, x: (width - w * k) / 2 - bounds.x1 * k, y: (height - h * k) / 2 - bounds.y1 * k };
}

/** The view with a node in the middle of the canvas, at the zoom it has. */
export function centreOn(view: View, at: Position, width: number, height: number): View {
  return { ...view, x: width / 2 - (at.x + NODE_W / 2) * view.k, y: height / 2 - (at.y + NODE_H / 2) * view.k };
}

export const portOut = (p: Position): Position => ({ x: p.x + NODE_W, y: p.y + NODE_H / 2 });
export const portIn = (p: Position): Position => ({ x: p.x, y: p.y + NODE_H / 2 });

/** A cubic curve from one point to another, leaving rightwards and arriving from the left. */
export function curve(a: Position, b: Position): string {
  const dx = Math.max(50, Math.abs(b.x - a.x) / 2);
  return `M${a.x} ${a.y} C${a.x + dx} ${a.y},${b.x - dx} ${b.y},${b.x} ${b.y}`;
}

/** The curve of an edge between two placed nodes. */
export const edgePath = (from: Position, to: Position): string => curve(portOut(from), portIn(to));
