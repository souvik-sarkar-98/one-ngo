import { describe, expect, it } from 'vitest';
import type { PageDef } from '../../../../../../../apps/onengo/web/src/app/core/models';
import { narrowStatuses, planWidget } from '../../../../../../../apps/onengo/web/src/app/core/pages';
import { memoryGateway } from '../../../../../../../apps/onengo/web/src/app/core/testing/memory-gateway';
import {
  addLink,
  addViewFilter,
  addWidget,
  changeWidgetType,
  moveLink,
  moveWidget,
  newWidget,
  removeLink,
  removeViewFilter,
  removeWidget,
  setAudience,
  setGroupBy,
  setLink,
  setViewBound,
  setViewEquals,
  setWidget,
  setWidgetPermission,
  setWidgetView,
  toggleAudience,
  toggleViewStatus,
  toggleViewValue,
  widgetRows,
  widgetSummary,
  type WidgetNames,
} from '../../../../../../../apps/onengo/web/src/app/core/builder/ops/page';

const page = (): PageDef => ({
  key: 'home',
  label: 'Home',
  widgets: [
    { type: 'stat', label: 'Raised', recordType: 'donation', measure: 'sum', field: 'amount', view: { chip: 'paid' } },
    { type: 'links', label: 'Quick links', items: [{ label: 'Donors', to: '/records/donor' }] },
    { type: 'groups' },
  ],
});

const names: WidgetNames = {
  recordType: (k) => ({ donation: 'Donation' })[k],
  field: (_, k) => ({ amount: 'Amount', method: 'Method' })[k],
  listView: (k) => ({ donations: 'Donations' })[k],
  chip: (_, c) => ({ paid: 'Paid', outstanding: 'Outstanding' })[c],
};

describe('page widget operations', () => {
  it('set and clear the metric group of a number or balance, and keep it from a number to a balance', () => {
    const grouped = setWidget(page(), 0, { group: 'Org metrics' });
    expect(grouped.widgets[0]).toMatchObject({ type: 'stat', group: 'Org metrics' });
    expect(changeWidgetType(grouped, 0, 'balance').widgets[0]).toMatchObject({ type: 'balance', group: 'Org metrics' });
    expect(setWidget(grouped, 0, { group: undefined }).widgets[0]).not.toHaveProperty('group');
    expect(changeWidgetType(grouped, 0, 'chart').widgets[0]).not.toHaveProperty('group');
  });

  it('adds widgets the page rules accept as they are', () => {
    for (const type of ['stat', 'chart', 'list', 'links', 'wizards'] as const) {
      const w = newWidget(type) as { label: string };
      expect(w.label.length, type).toBeGreaterThan(0);
    }
    expect(newWidget('links')).toMatchObject({ items: [{ to: '/' }] });
    expect(newWidget('wizards')).toMatchObject({ type: 'wizards', items: [{ to: '/' }] });
    // Links and task cards are the same list of links, so changing one into the other keeps the links.
    expect(changeWidgetType(page(), 1, 'wizards').widgets[1]).toEqual({ type: 'wizards', label: 'Quick links', items: [{ label: 'Donors', to: '/records/donor' }] });
    const p = addWidget(page(), 'chart');
    expect(p.widgets).toHaveLength(4);
    expect(p.widgets[3]).toMatchObject({ type: 'chart', measure: 'count', chart: 'bar', groupBy: { period: 'month', dateField: 'createdAt' } });
    expect(page().widgets).toHaveLength(3);
  });

  it('removes and reorders widgets', () => {
    expect(removeWidget(page(), 1).widgets.map((w) => w.type)).toEqual(['stat', 'groups']);
    expect(moveWidget(page(), 2, 0).widgets.map((w) => w.type)).toEqual(['groups', 'stat', 'links']);
    expect(moveWidget(page(), 0, 9).widgets.map((w) => w.type)).toEqual(['stat', 'links', 'groups']);
  });

  it('drops the published place of a widget when editing', () => {
    const p = { ...page(), widgets: page().widgets.map((w, index) => ({ ...w, index })) };
    expect(setWidget(p, 0, { label: 'Raised this month' }).widgets.every((w) => w.index === undefined)).toBe(true);
  });

  it('changes settings, dropping empty ones and the field when counting', () => {
    expect(setWidget(page(), 0, { measure: 'count' }).widgets[0]).toEqual({ type: 'stat', label: 'Raised', recordType: 'donation', measure: 'count', view: { chip: 'paid' } });
    expect(setWidget(page(), 0, { field: '' }).widgets[0]).not.toHaveProperty('field');
    expect(setWidgetView(page(), 0, { chip: undefined }).widgets[0]).not.toHaveProperty('view');
    expect(setWidgetView(page(), 0, { owner: 'me' }).widgets[0]).toMatchObject({ view: { chip: 'paid', owner: 'me' } });
    const chart = addWidget(page(), 'chart');
    expect(setGroupBy(chart, 3, { field: 'method' }).widgets[3]).toMatchObject({ groupBy: { field: 'method' } });
  });

  it('limits a widget by statuses and by field values, not only by chip', () => {
    const view = (p: PageDef) => (p.widgets[0] as { view?: object }).view;
    const status = toggleViewStatus(toggleViewStatus(page(), 0, 'paid', true), 0, 'pending', true);
    expect(view(status)).toEqual({ chip: 'paid', statusIn: ['paid', 'pending'] });
    expect(view(toggleViewStatus(status, 0, 'paid', false))).toEqual({ chip: 'paid', statusIn: ['pending'] });
    expect(view(toggleViewStatus(toggleViewStatus(page(), 0, 'paid', true), 0, 'paid', false))).toEqual({ chip: 'paid' });

    // A condition stays in the widget before a value is chosen, and is not added twice.
    const added = addViewFilter(page(), 0, 'method');
    expect(view(added)).toEqual({ chip: 'paid', filters: { method: {} } });
    expect(addViewFilter(added, 0, 'method')).toBe(added);
    // Ticked choices: one is an exact value, several are a list, none clears it.
    const one = toggleViewValue(added, 0, 'method', 'upi', true);
    expect(view(one)).toMatchObject({ filters: { method: { eq: 'upi' } } });
    const two = toggleViewValue(one, 0, 'method', 'cash', true);
    expect(view(two)).toMatchObject({ filters: { method: { in: ['upi', 'cash'] } } });
    expect(view(toggleViewValue(two, 0, 'method', 'upi', false))).toMatchObject({ filters: { method: { eq: 'cash' } } });
    expect(view(setViewEquals(two, 0, 'method', 'card'))).toMatchObject({ filters: { method: { eq: 'card' } } });
    expect(view(setViewEquals(two, 0, 'method', ''))).toMatchObject({ filters: { method: {} } });
    // Bounds of a range, and removing the last condition takes the filters out.
    const range = setViewBound(setViewBound(page(), 0, 'amount', 'from', 100), 0, 'amount', 'to', 500);
    expect(view(range)).toMatchObject({ filters: { amount: { from: 100, to: 500 } } });
    expect(view(setViewBound(range, 0, 'amount', 'from', null))).toMatchObject({ filters: { amount: { to: 500 } } });
    expect(view(removeViewFilter(range, 0, 'amount'))).toEqual({ chip: 'paid' });
    expect(removeViewFilter(range, 0, 'missing')).toBe(range);
  });

  it('applies statuses and field values to what a widget counts', async () => {
    const defs = await memoryGateway().auth.definitions();
    const request = (view: object) => {
      const planned = planWidget(defs, 'home', { type: 'stat', label: 'x', recordType: 'donation', measure: 'count', view } as never, 0);
      if (!planned || planned.kind !== 'stat') throw new Error('expected a stat widget');
      return planned.request;
    };
    expect(request({ statusIn: ['paid'] })).toMatchObject({ statusIn: ['paid'] });
    expect(request({ filters: { method: { eq: 'upi' } } })).toMatchObject({ filters: { method: { eq: 'upi' } } });
    // A condition with no value yet does not change the count.
    expect(request({ filters: { method: {} } })).not.toHaveProperty('filters');
    expect(narrowStatuses(['paid', 'pending'], ['pending', 'cancelled'])).toEqual(['pending']);
    expect(narrowStatuses(undefined, ['paid'])).toEqual(['paid']);
    expect(narrowStatuses(['paid'], undefined)).toEqual(['paid']);
    expect(narrowStatuses(['paid'], ['cancelled'])).toEqual([]);
  });

  it('changes a widget type keeping what still applies', () => {
    const p = setWidgetPermission(page(), 0, 'finance:dashboard');
    const chart = changeWidgetType(p, 0, 'chart').widgets[0]!;
    expect(chart).toMatchObject({ type: 'chart', label: 'Raised', recordType: 'donation', measure: 'sum', field: 'amount', view: { chip: 'paid' }, permission: 'finance:dashboard', chart: 'bar' });
    const list = changeWidgetType(p, 0, 'list').widgets[0]!;
    expect(list).toEqual({ type: 'list', label: 'Raised', listView: '', limit: 5, permission: 'finance:dashboard' });
    expect(changeWidgetType(p, 0, 'groups').widgets[0]).toEqual({ type: 'groups', permission: 'finance:dashboard' });
    expect(changeWidgetType(page(), 2, 'stat').widgets[2]).toMatchObject({ type: 'stat', label: 'Number' });
  });

  it('sets and clears a permission per widget and per link', () => {
    expect(setWidgetPermission(page(), 2, ' record:donation:read ').widgets[2]).toEqual({ type: 'groups', permission: 'record:donation:read' });
    expect(setWidgetPermission(setWidgetPermission(page(), 2, 'x'), 2, '').widgets[2]).toEqual({ type: 'groups' });
    const withPerm = setLink(page(), 1, 0, { permission: 'record:donor:read' });
    expect(withPerm.widgets[1]).toMatchObject({ items: [{ label: 'Donors', to: '/records/donor', permission: 'record:donor:read' }] });
    expect(setLink(withPerm, 1, 0, { permission: ' ' }).widgets[1]).toMatchObject({ items: [{ label: 'Donors', to: '/records/donor' }] });
    expect((setLink(withPerm, 1, 0, { permission: '' }).widgets[1] as { items: object[] }).items[0]).not.toHaveProperty('permission');
  });

  it('adds, removes and moves links, keeping at least one', () => {
    const two = addLink(page(), 1);
    expect((two.widgets[1] as { items: { to: string }[] }).items.map((i) => i.to)).toEqual(['/records/donor', '/']);
    expect((moveLink(two, 1, 1, 0).widgets[1] as { items: { to: string }[] }).items.map((i) => i.to)).toEqual(['/', '/records/donor']);
    expect((removeLink(two, 1, 0).widgets[1] as { items: { to: string }[] }).items.map((i) => i.to)).toEqual(['/']);
    expect((removeLink(page(), 1, 0).widgets[1] as { items: unknown[] }).items).toHaveLength(1);
  });

  it('sets the audience, empty meaning everyone', () => {
    expect(setAudience(page(), ['finance', 'finance', 'admin']).audience).toEqual(['finance', 'admin']);
    expect(setAudience({ ...page(), audience: ['x'] }, [])).not.toHaveProperty('audience');
    expect(toggleAudience(toggleAudience(page(), 'finance', true), 'viewer', true).audience).toEqual(['finance', 'viewer']);
    expect(toggleAudience({ ...page(), audience: ['finance'] }, 'finance', false)).not.toHaveProperty('audience');
  });

  it('describes each widget for the table', () => {
    expect(widgetSummary(page().widgets[0]!, names)).toBe('Total of Amount · Donation · chip Paid');
    expect(widgetSummary(page().widgets[1]!, names)).toBe('1 link');
    expect(widgetSummary({ type: 'chart', label: 'By month', recordType: 'donation', measure: 'count', groupBy: { period: 'month', dateField: 'paidOn' }, chart: 'line' }, names)).toBe(
      'Count · Donation · by Month · Line chart',
    );
    expect(widgetSummary({ type: 'list', label: 'Waiting', listView: 'donations', limit: 2, view: { owner: 'me' } }, names)).toBe('Donations · 2 rows · My own records');
    const rows = widgetRows(setWidgetPermission(page(), 2, 'record:donation:read'), names);
    expect(rows.map((r) => [r.id, r.title, r.badge?.label])).toEqual([
      ['0', 'Raised', 'Number'],
      ['1', 'Quick links', 'Links'],
      ['2', 'Record groups', 'Record groups'],
    ]);
    expect(rows[2]!.cells.find((c) => c.key === 'permission')!.value).toBe('record:donation:read');
  });

  it('a new widget previews from sample data once its record type is chosen', async () => {
    const mg = memoryGateway();
    const defs = await mg.auth.definitions();
    const p = setWidget(addWidget({ ...page(), widgets: [] }, 'stat'), 0, { recordType: 'donation' });
    const planned = planWidget(defs, p.key, p.widgets[0]!, 0);
    expect(planned).toMatchObject({ kind: 'stat', recordType: 'donation', request: { measure: 'count' } });
    if (!planned || planned.kind !== 'stat') throw new Error('expected a stat widget');
    expect(planned.request.widget).toBeUndefined();
    const result = await mg.pages.aggregate('donation', planned.request);
    expect('value' in result && result.value).toBeGreaterThan(0);
    expect(planWidget(defs, p.key, newWidget('stat'), 0)).toBeNull();
  });
});
