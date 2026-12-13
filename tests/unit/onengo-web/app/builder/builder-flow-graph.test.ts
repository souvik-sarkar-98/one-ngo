import { describe, expect, it } from 'vitest';
import type { CatalogueItem } from '../../../../../apps/onengo/web/src/app/core/models';
import {
  MAX_ZOOM,
  MIN_ZOOM,
  NODE_H,
  NODE_W,
  COLUMN_W,
  autoLayout,
  lanes,
  boundsOf,
  buildGraph,
  centreOn,
  checkLink,
  clearLayout,
  curve,
  edgePath,
  fitView,
  layoutKey,
  layoutWith,
  linkType,
  linkableKinds,
  loadGraph,
  neighbourIds,
  nodeId,
  pageKeyOf,
  parseFocus,
  parseKinds,
  readLayout,
  searchNodes,
  signatoriesWith,
  signatoriesWithout,
  reachableIds,
  visibleIds,
  withLink,
  withoutLink,
  writeLayout,
  zoomAt,
  type FlowGraph,
  type FlowKind,
  type LayoutStore,
} from '../../../../../apps/onengo/web/src/app/builder/builder-flow-graph';

const item = (kind: CatalogueItem['kind'], key: string, extra: Partial<CatalogueItem> = {}): CatalogueItem => ({
  kind,
  key,
  label: null,
  publishedVersion: 1,
  draftVersion: null,
  owner: 'tenant',
  moduleKey: null,
  ...extra,
});

const ITEMS: CatalogueItem[] = [
  item('recordType', 'invoice', { label: 'Invoice' }),
  item('recordType', 'customer', { label: 'Customer' }),
  item('recordType', 'unused', { label: 'Unused' }),
  item('workflow', 'invoice-flow', { label: 'Invoice flow', draftVersion: 2 }),
  item('listView', 'invoices', { label: 'Invoices' }),
  item('listView', 'customers', { label: 'Customers', owner: 'base', moduleKey: 'sales' }),
  item('automation', 'invoice-reminder', { label: 'Invoice reminder' }),
  item('page', 'sales', { label: 'Sales' }),
  item('page', 'home', { label: 'Home' }),
  item('page', 'draft-only', { publishedVersion: null, draftVersion: 1 }),
  item('page', 'never-saved', { publishedVersion: null, draftVersion: null }),
  item('report', 'ageing', { label: 'Ageing' }),
  item('receiptRule', 'donation-receipt', { label: 'Donation receipt' }),
  item('theme', 'organisation'),
  item('action', 'off', { disabled: true, publishedVersion: null }),
];

const BODIES = {
  'workflow:invoice-flow': { key: 'invoice-flow', recordType: 'invoice' },
  'listView:invoices': { key: 'invoices', recordType: 'invoice' },
  'listView:customers': { key: 'customers', recordType: 'customer' },
  'automation:invoice-reminder': {
    key: 'invoice-reminder',
    recordType: 'invoice',
    trigger: { event: 'statusChanged', workflow: 'invoice-flow' },
    actions: [{ type: 'notify', template: 'reminder', to: { creator: true } }, { type: 'createRecord', recordType: 'customer' }],
  },
  'page:sales': {
    key: 'sales',
    widgets: [
      { type: 'stat', label: 'Invoices', recordType: 'invoice', measure: 'count' },
      { type: 'chart', label: 'By customer', recordType: 'invoice', measure: 'count' },
      { type: 'list', label: 'Latest', listView: 'invoices', limit: 5 },
      { type: 'links', label: 'More', items: [{ label: 'Home', to: '/pages/home' }, { label: 'Elsewhere', to: '/records/invoice' }] },
    ],
  },
  'page:home': { key: 'home', widgets: [{ type: 'links', label: 'Go', items: [{ label: 'Sales', to: '/pages/sales?x=1' }] }] },
  'report:ageing': { key: 'ageing', datasets: [{ key: 'rows', source: 'query', recordType: 'invoice' }] },
  'receiptRule:donation-receipt': { key: 'donation-receipt', recordType: 'customer' },
};

const ROSTER = [
  { id: 'p1', name: 'Asha Rao', designation: 'Treasurer' },
  { id: 'p2', name: 'Vik Shah', designation: 'Chair' },
  { id: 'p3', name: 'Idle Person', designation: '' },
];
const SETS = { 'report:ageing': ['p1', 'p2'], 'receipt:donation-receipt': ['p1'], receipt: ['p2'], 'report:missing': ['p1'] };

const graph = (): FlowGraph => buildGraph(ITEMS, BODIES, ROSTER, SETS);
const edgeIds = (g: FlowGraph) => g.edges.map((e) => e.id).sort();

describe('the flow graph', () => {
  it('draws the definitions that exist, labelled, with their state, and the roster', () => {
    const g = graph();
    const ids = g.nodes.map((n) => n.id);
    expect(ids).toContain('recordType:invoice');
    expect(ids).not.toContain('page:never-saved');
    expect(ids).not.toContain('action:off');
    expect(ids).not.toContain('theme:organisation');
    expect(ids).toContain('signatory:p3');
    const by = (id: string) => g.nodes.find((n) => n.id === id)!;
    expect(by('workflow:invoice-flow')).toMatchObject({ label: 'Invoice flow', state: 'changed', editable: true });
    expect(by('page:draft-only')).toMatchObject({ label: 'draft-only', state: 'draft' });
    expect(by('recordType:invoice').state).toBe('published');
    expect(by('listView:customers').editable).toBe(false);
    expect(by('signatory:p1')).toMatchObject({ label: 'Asha Rao, Treasurer', state: 'roster' });
    expect(by('signatory:p3').label).toBe('Idle Person');
  });

  it('finds the links in the bodies', () => {
    expect(edgeIds(graph())).toEqual(
      [
        'workflow|recordType:invoice|workflow:invoice-flow',
        'automation|recordType:invoice|automation:invoice-reminder',
        'automationWorkflow|automation:invoice-reminder|workflow:invoice-flow',
        'automationCreates|automation:invoice-reminder|recordType:customer',
        'listView|recordType:invoice|listView:invoices',
        'listView|recordType:customer|listView:customers',
        'pageRecord|recordType:invoice|page:sales',
        'pageList|listView:invoices|page:sales',
        'pageLink|page:sales|page:home',
        'pageLink|page:home|page:sales',
        'reportData|recordType:invoice|report:ageing',
        'receiptRule|recordType:customer|receiptRule:donation-receipt',
        'signedBy|report:ageing|signatory:p1',
        'signedBy|report:ageing|signatory:p2',
        'signedBy|receiptRule:donation-receipt|signatory:p1',
      ].sort(),
    );
  });

  it('counts a repeated link once and ignores links to nothing', () => {
    const g = graph();
    expect(g.edges.filter((e) => e.type === 'pageRecord')).toHaveLength(1);
    expect(g.edges.some((e) => e.to.includes('/records') || e.from.includes('missing'))).toBe(false);
    const dangling = buildGraph([item('listView', 'a')], { 'listView:a': { key: 'a', recordType: 'gone' } });
    expect(dangling.edges).toEqual([]);
  });

  it('marks which links the map can change', () => {
    const g = graph();
    const writable = (id: string) => g.edges.find((e) => e.id === id)!.writable;
    expect(writable('listView|recordType:invoice|listView:invoices')).toBe(true);
    expect(writable('automation|recordType:invoice|automation:invoice-reminder')).toBe(true);
    expect(writable('automationWorkflow|automation:invoice-reminder|workflow:invoice-flow')).toBe(false);
    expect(writable('automationCreates|automation:invoice-reminder|recordType:customer')).toBe(false);
    expect(writable('listView|recordType:customer|listView:customers')).toBe(false);
    expect(writable('pageLink|page:sales|page:home')).toBe(false);
    expect(writable('reportData|recordType:invoice|report:ageing')).toBe(false);
    expect(writable('signedBy|report:ageing|signatory:p1')).toBe(true);
  });

  it('reads a page address as a page key', () => {
    expect(pageKeyOf('/pages/sales')).toBe('sales');
    expect(pageKeyOf('/pages/sales/?tab=1')).toBe('sales');
    expect(pageKeyOf('/pages/a%20b')).toBe('a b');
    expect(pageKeyOf('/')).toBe('home');
    expect(pageKeyOf('/records/invoice')).toBeNull();
    expect(pageKeyOf('https://example.org/pages/x')).toBeNull();
  });

  it('reads the address params', () => {
    expect(parseFocus('recordType:invoice')).toEqual({ kind: 'recordType', key: 'invoice' });
    expect(parseFocus('signatory:p1')).toEqual({ kind: 'signatory', key: 'p1' });
    expect(parseFocus('page:a:b')).toEqual({ kind: 'page', key: 'a:b' });
    expect(parseFocus('theme:x')).toBeNull();
    expect(parseFocus('recordType:')).toBeNull();
    expect(parseFocus(null)).toBeNull();
    expect([...parseKinds('page,bogus,workflow')]).toEqual(['page', 'workflow']);
    expect(parseKinds('bogus').has('recordType')).toBe(true);
    expect(parseKinds(null).size).toBe(9);
  });
});

describe('what the toolbar shows', () => {
  const kinds = (...k: FlowKind[]) => new Set<FlowKind>(k);

  it('limits nodes by kind', () => {
    const ids = visibleIds(graph(), { kinds: kinds('recordType', 'workflow'), orphansOnly: false });
    expect([...ids].sort()).toEqual(['recordType:customer', 'recordType:invoice', 'recordType:unused', 'workflow:invoice-flow']);
  });

  it('limits the map to a record type and what it reaches, following the arrows forward', () => {
    const all = new Set(graph().nodes.map((n) => n.kind));
    const ids = visibleIds(graph(), { kinds: all, orphansOnly: false, scope: 'recordType:invoice' });
    expect([...ids].sort()).toEqual(
      [
        'recordType:invoice',
        'workflow:invoice-flow',
        'listView:invoices',
        'automation:invoice-reminder',
        'recordType:customer',
        'page:sales',
        'page:home',
        'report:ageing',
        'signatory:p1',
        'signatory:p2',
      ].sort(),
    );
  });

  it('shows a record type an automation creates, but not the chain that record type has', () => {
    const reached = reachableIds(graph().edges, 'recordType:invoice');
    expect(reached.has('recordType:customer')).toBe(true);
    expect(reached.has('listView:customers')).toBe(false);
    expect(reached.has('receiptRule:donation-receipt')).toBe(false);
  });

  it('does not pull in what points back at the record type, or what a shared signatory signs', () => {
    const reached = reachableIds(graph().edges, 'listView:customers');
    expect([...reached].sort()).toEqual(['listView:customers']);
    const fromReport = reachableIds(graph().edges, 'report:ageing');
    expect(fromReport.has('recordType:invoice')).toBe(false);
    expect(fromReport.has('signatory:p2')).toBe(true);
    expect(reachableIds(graph().edges, 'recordType:customer').has('receiptRule:donation-receipt')).toBe(true);
    expect(reachableIds(graph().edges, 'recordType:customer').has('signatory:p1')).toBe(true);
    expect(reachableIds(graph().edges, 'recordType:customer').has('recordType:invoice')).toBe(false);
  });

  it('keeps the kind chips and "only unlinked" working inside the scope', () => {
    const ids = visibleIds(graph(), { kinds: kinds('recordType', 'page'), orphansOnly: false, scope: 'recordType:invoice' });
    expect([...ids].sort()).toEqual(['page:home', 'page:sales', 'recordType:customer', 'recordType:invoice']);
    const none = visibleIds(graph(), { kinds: new Set(graph().nodes.map((n) => n.kind)), orphansOnly: true, scope: 'recordType:invoice' });
    expect([...none]).toEqual([]);
  });

  it('shows only nodes with no links when asked', () => {
    const all = new Set(graph().nodes.map((n) => n.kind));
    const ids = visibleIds(graph(), { kinds: all, orphansOnly: true });
    expect([...ids].sort()).toEqual(['page:draft-only', 'recordType:unused', 'signatory:p3']);
  });

  it('finds nodes by label or key, and the neighbours of one', () => {
    const g = graph();
    expect(searchNodes(g.nodes, 'INVOICE').map((n) => n.id)).toEqual(['recordType:invoice', 'workflow:invoice-flow', 'listView:invoices', 'automation:invoice-reminder']);
    expect(searchNodes(g.nodes, '  ')).toEqual([]);
    expect([...neighbourIds(g.edges, 'workflow:invoice-flow')].sort()).toEqual(['automation:invoice-reminder', 'recordType:invoice', 'workflow:invoice-flow']);
  });
});

describe('making and removing links', () => {
  const g = graph();
  const node = (id: string) => g.nodes.find((n) => n.id === id)!;

  it('knows which kinds can be linked', () => {
    expect(linkType('recordType', 'listView')).toBe('listView');
    expect(linkType('recordType', 'page')).toBe('pageRecord');
    expect(linkType('listView', 'page')).toBe('pageList');
    expect(linkType('report', 'signatory')).toBe('signedBy');
    expect(linkType('page', 'page')).toBeNull();
    expect(linkType('workflow', 'recordType')).toBeNull();
    expect(linkType('recordType', 'automation')).toBe('automation');
    expect(linkType('automation', 'workflow')).toBeNull();
    expect(linkableKinds('recordType')).toEqual(['listView', 'workflow', 'action', 'receiptRule', 'automation', 'page']);
    expect(linkableKinds('report')).toEqual([]);
  });

  it('accepts a new compatible link and refuses the rest', () => {
    expect(checkLink(g, node('recordType:customer'), node('workflow:invoice-flow'))).toEqual({ type: 'workflow', replaces: 'recordType:invoice' });
    expect(checkLink(g, node('recordType:customer'), node('page:draft-only'))).toEqual({ type: 'pageRecord', replaces: null });
    expect(checkLink(g, node('recordType:invoice'), node('listView:invoices'))).toBeNull();
    expect(checkLink(g, node('recordType:invoice'), node('recordType:customer'))).toBeNull();
    expect(checkLink(g, node('recordType:invoice'), node('recordType:invoice'))).toBeNull();
    expect(checkLink(g, node('recordType:invoice'), node('listView:customers'))).toBeNull();
    expect(checkLink(g, node('listView:invoices'), node('page:draft-only'))).toEqual({ type: 'pageList', replaces: null });
  });

  it('adds a signatory to a document until it is full', () => {
    expect(checkLink(g, node('report:ageing'), node('signatory:p3'))).toEqual({ type: 'signedBy', replaces: null });
    expect(checkLink(g, node('report:ageing'), node('signatory:p1'))).toBeNull();
    const roster = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, name: id, designation: '' }));
    const full = buildGraph([item('report', 'r')], {}, roster, { 'report:r': ['a', 'b', 'c', 'd'] });
    const [report, last] = [full.nodes.find((n) => n.id === 'report:r')!, full.nodes.find((n) => n.id === 'signatory:e')!];
    expect(checkLink(full, report, last)).toBeNull();
    expect(signatoriesWith(['a', 'b', 'c', 'd'], 'e')).toEqual(['a', 'b', 'c', 'd']);
    expect(signatoriesWith(['a'], 'b')).toEqual(['a', 'b']);
    expect(signatoriesWithout(['a', 'b'], 'a')).toEqual(['b']);
    expect(signatoriesWithout(['a', 'b'], 'z')).toEqual(['a', 'b']);
  });

  it('sets and clears a record type without changing the original', () => {
    const body = { key: 'invoices', recordType: 'invoice', columns: ['a'] };
    expect(withLink('listView', body, { key: 'customer', label: 'Customer' })).toEqual({ key: 'invoices', recordType: 'customer', columns: ['a'] });
    expect(withoutLink('workflow', body, { key: 'invoice' })).toEqual({ key: 'invoices', recordType: '', columns: ['a'] });
    expect(withoutLink('workflow', body, { key: 'other' })).toEqual(body);
    expect(body.recordType).toBe('invoice');
  });

  it('adds and removes the page widgets that make a page link', () => {
    const page = { key: 'p', widgets: [{ type: 'groups' }] };
    const withRecord = withLink('pageRecord', page, { key: 'invoice', label: 'Invoice' });
    expect(withRecord['widgets']).toEqual([{ type: 'groups' }, { type: 'stat', label: 'Invoice', recordType: 'invoice', measure: 'count' }]);
    expect(withLink('pageRecord', withRecord, { key: 'invoice', label: 'Invoice' })).toEqual(withRecord);
    const withList = withLink('pageList', withRecord, { key: 'invoices', label: 'Invoices' });
    expect((withList['widgets'] as unknown[]).at(-1)).toEqual({ type: 'list', label: 'Invoices', listView: 'invoices', limit: 5 });
    expect(withoutLink('pageList', withList, { key: 'invoices' })['widgets']).toEqual(withRecord['widgets']);
    expect(withoutLink('pageRecord', withList, { key: 'invoice' })['widgets']).toEqual([{ type: 'groups' }, { type: 'list', label: 'Invoices', listView: 'invoices', limit: 5 }]);
    expect(page.widgets).toHaveLength(1);
  });
});

describe('the first layout', () => {
  it('gives each kind its own column, record types left, in a fixed order', () => {
    const g = graph();
    const at = autoLayout(g);
    const col = (id: string) => (at[id]!.x - 40) / COLUMN_W;
    expect(['recordType:invoice', 'recordType:customer', 'recordType:unused'].map(col)).toEqual([0, 0, 0]);
    const kinds = ['recordType', 'listView', 'automation', 'workflow', 'receiptRule', 'report', 'page', 'signatory'];
    const first = (k: string) => col(g.nodes.find((n) => n.kind === k)!.id);
    const order = kinds.map(first);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(new Set(order).size).toBe(kinds.length);
    expect(['page:sales', 'page:home'].map(col)).toEqual([first('page'), first('page')]);
    expect(lanes(g).map((l) => l.kind)).toEqual(['recordType', 'listView', 'automation', 'workflow', 'receiptRule', 'report', 'page', 'signatory']);
  });

  it('leaves no room for a kind that has no nodes', () => {
    const g = buildGraph([item('recordType', 'a'), item('page', 'p')], {});
    expect(lanes(g)).toEqual([
      { kind: 'recordType', x: 40 },
      { kind: 'page', x: 40 + COLUMN_W },
    ]);
  });

  it('is the same every time, and gives every node its own place', () => {
    const g = graph();
    const first = autoLayout(g);
    expect(autoLayout({ nodes: [...g.nodes].reverse(), edges: [...g.edges].reverse() })).toEqual(first);
    const places = Object.values(first).map((p) => `${p.x},${p.y}`);
    expect(new Set(places).size).toBe(g.nodes.length);
    expect(Object.keys(first).sort()).toEqual(g.nodes.map((n) => n.id).sort());
  });

  it('keeps nodes with no links below the linked ones in their column', () => {
    const at = autoLayout(graph());
    expect(at['recordType:unused']!.y).toBeGreaterThan(at['recordType:customer']!.y);
    expect(at['signatory:p3']!.y).toBeGreaterThan(at['signatory:p2']!.y);
  });

  it('ends when pages link in a circle', () => {
    const pages = ['a', 'b', 'c'].map((k) => item('page', k));
    const link = (to: string) => ({ widgets: [{ type: 'links', items: [{ to: `/pages/${to}` }] }] });
    const ring = buildGraph(pages, { 'page:a': link('b'), 'page:b': link('c'), 'page:c': link('a') });
    const at = autoLayout(ring);
    expect(Object.keys(at)).toHaveLength(3);
  });

  it('lays a saved position over the first layout, for nodes that are still there', () => {
    const g = graph();
    const placed = layoutWith(g, { 'page:sales': { x: 5, y: 6 }, 'gone:x': { x: 1, y: 1 }, 'page:home': { x: Number.NaN, y: 0 } });
    expect(placed['page:sales']).toEqual({ x: 5, y: 6 });
    expect(placed['gone:x']).toBeUndefined();
    expect(placed['page:home']).toEqual(autoLayout(g)['page:home']);
  });

  it('moves a new node off a card that already stands on its automatic place', () => {
    const g = graph();
    const auto = autoLayout(g);
    const placed = layoutWith(g, { 'page:sales': auto['page:home']! });
    expect(placed['page:home']).not.toEqual(placed['page:sales']);
    expect(placed['page:home']!.x).toBe(auto['page:home']!.x);
  });
});

describe('the remembered layout', () => {
  const memory = (): LayoutStore & { data: Map<string, string> } => {
    const data = new Map<string, string>();
    return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
  };

  it('is kept per organisation', () => {
    const store = memory();
    writeLayout(store, 'acme', { a: { x: 1, y: 2 } });
    expect(layoutKey('acme')).toBe('ngo.builder.flow.layout.acme');
    expect([...store.data.keys()]).toEqual(['ngo.builder.flow.layout.acme']);
    expect(readLayout(store, 'acme')).toEqual({ a: { x: 1, y: 2 } });
    expect(readLayout(store, 'other')).toEqual({});
    clearLayout(store, 'acme');
    expect(readLayout(store, 'acme')).toEqual({});
  });

  it('ignores what it cannot read, and a store that is missing or refuses', () => {
    const store = memory();
    store.setItem(layoutKey('t'), '{not json');
    expect(readLayout(store, 't')).toEqual({});
    store.setItem(layoutKey('t'), JSON.stringify({ ok: { x: 1, y: 2 }, bad: { x: 'a', y: 2 }, worse: 5 }));
    expect(readLayout(store, 't')).toEqual({ ok: { x: 1, y: 2 } });
    store.setItem(layoutKey('t'), '[1]');
    expect(readLayout(store, 't')).toEqual({});
    expect(readLayout(null, 't')).toEqual({});
    const refusing: LayoutStore = {
      getItem: () => {
        throw new Error('no');
      },
      setItem: () => {
        throw new Error('full');
      },
      removeItem: () => {
        throw new Error('no');
      },
    };
    expect(readLayout(refusing, 't')).toEqual({});
    expect(() => writeLayout(refusing, 't', {})).not.toThrow();
    expect(() => clearLayout(refusing, 't')).not.toThrow();
    expect(() => writeLayout(null, 't', {})).not.toThrow();
  });
});

describe('the canvas view', () => {
  it('zooms around a point so that point stays still, within limits', () => {
    const view = { x: 10, y: 20, k: 1 };
    const zoomed = zoomAt(view, 200, 100, 2);
    expect(zoomed.k).toBe(2);
    expect((200 - zoomed.x) / zoomed.k).toBeCloseTo((200 - view.x) / view.k);
    expect((100 - zoomed.y) / zoomed.k).toBeCloseTo((100 - view.y) / view.k);
    expect(zoomAt(view, 0, 0, 100).k).toBe(MAX_ZOOM);
    expect(zoomAt(view, 0, 0, 0.001).k).toBe(MIN_ZOOM);
  });

  it('fits the nodes into the canvas, centred', () => {
    const bounds = boundsOf({ a: { x: 0, y: 0 }, b: { x: 600, y: 300 } }, ['a', 'b'])!;
    expect(bounds).toEqual({ x1: 0, y1: 0, x2: 600 + NODE_W, y2: 300 + NODE_H });
    const view = fitView(bounds, 1000, 600);
    const width = (bounds.x2 - bounds.x1) * view.k;
    expect(view.x).toBeCloseTo((1000 - width) / 2);
    expect(view.k).toBeLessThanOrEqual(1.2);
    expect(width).toBeLessThanOrEqual(1000 - 80 + 0.001);
    expect(fitView(null, 1000, 600).k).toBe(1);
    expect(fitView(bounds, 0, 0).k).toBe(1);
    expect(boundsOf({}, ['x'])).toBeNull();
  });

  it('centres on a node', () => {
    const view = centreOn({ x: 0, y: 0, k: 2 }, { x: 100, y: 50 }, 800, 600);
    expect(view.x + (100 + NODE_W / 2) * 2).toBeCloseTo(400);
    expect(view.y + (50 + NODE_H / 2) * 2).toBeCloseTo(300);
  });

  it('draws a curve from a right port to a left port', () => {
    expect(curve({ x: 0, y: 0 }, { x: 200, y: 100 })).toBe('M0 0 C100 0,100 100,200 100');
    expect(curve({ x: 0, y: 0 }, { x: 10, y: 0 })).toBe('M0 0 C50 0,-40 0,10 0');
    expect(edgePath({ x: 0, y: 0 }, { x: 400, y: 0 })).toBe(`M${NODE_W} ${NODE_H / 2} C${NODE_W + 102} ${NODE_H / 2},${400 - 102} ${NODE_H / 2},400 ${NODE_H / 2}`);
  });
});

describe('loading the graph', () => {
  const detailFor = (kind: string, key: string) => {
    const body = BODIES[`${kind}:${key}` as keyof typeof BODIES];
    return Promise.resolve({ kind, key, published: body ? { version: 1, owner: 'tenant', baseVersion: null, body } : null, draft: null, history: [], shipped: null });
  };

  it('reads each definition once and the signatories', async () => {
    const calls: string[] = [];
    const builder = {
      catalogue: () => Promise.resolve(ITEMS),
      detail: (kind: string, key: string) => {
        calls.push(`${kind}:${key}`);
        return detailFor(kind, key);
      },
    };
    const org = { documentSignatories: () => Promise.resolve({ signatories: ROSTER, sets: SETS }) };
    const loaded = await loadGraph(builder as never, org, 2);
    expect(calls.sort()).toEqual(ITEMS.filter((i) => ['recordType', 'workflow', 'listView', 'automation', 'page', 'report', 'receiptRule'].includes(i.kind) && (i.publishedVersion || i.draftVersion)).map((i) => nodeId(i.kind, i.key)).sort());
    expect(edgeIds(loaded)).toEqual(edgeIds(graph()));
  });

  it('draws what it can when a definition or the signatories will not load', async () => {
    const builder = {
      catalogue: () => Promise.resolve(ITEMS),
      detail: (kind: string, key: string) => (key === 'invoices' ? Promise.reject(new Error('boom')) : detailFor(kind, key)),
    };
    const org = { documentSignatories: () => Promise.reject(new Error('forbidden')) };
    const loaded = await loadGraph(builder as never, org);
    expect(loaded.nodes.some((n) => n.id === 'listView:invoices')).toBe(true);
    expect(loaded.edges.some((e) => e.to === 'listView:invoices')).toBe(false);
    expect(loaded.nodes.some((n) => n.kind === 'signatory')).toBe(false);
    expect(loaded.edges.some((e) => e.type === 'workflow')).toBe(true);
    const noOrg = await loadGraph(builder as never, null);
    expect(noOrg.nodes.some((n) => n.kind === 'signatory')).toBe(false);
    expect((await loadGraph({ catalogue: () => Promise.resolve([]), detail: detailFor } as never, null)).nodes).toEqual([]);
  });
});
