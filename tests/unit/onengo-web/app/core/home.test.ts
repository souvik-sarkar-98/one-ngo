import { describe, expect, it } from 'vitest';
import type { GroupCard } from '../../../../../apps/onengo/web/src/app/core/groups';
import { filterGroups, filterTasks, homeActions, isMoney, metricSections, numberIcon, taskAreas, taskCards } from '../../../../../apps/onengo/web/src/app/core/home';
import { formatMoney, t } from '../../../../../apps/onengo/web/src/app/core/i18n/i18n';
import { formatWholeMoney, planWidget, type PlannedWidget } from '../../../../../apps/onengo/web/src/app/core/pages';

const widgets: PlannedWidget[] = [
  { id: 'w0', kind: 'groups' },
  { id: 'w1', kind: 'wizards', label: 'Fundraising', items: [{ label: 'Record a donation', to: '/records/donation?create=new' }] },
  { id: 'w3', kind: 'links', label: 'Quick links', items: [{ label: 'Donors in Pune', to: '/records/donor?city=pune' }] },
  {
    id: 'w2',
    kind: 'wizards',
    label: 'Spending',
    items: [
      { label: 'Claim an expense', to: '/records/expenseClaim?create=new' },
      { label: 'Add an earning', to: '/records/earning?create=new' },
    ],
  },
];

const groups: GroupCard[] = [
  { key: 'fund', label: 'Fundraising', items: [{ label: 'Donors', to: '/records/donor' }, { label: 'Donations', to: '/records/donation' }] },
  { key: 'spend', label: 'Spending', items: [{ label: 'Expense claims', to: '/records/expenseClaim' }] },
];

describe('Home tasks', () => {
  it('are the links of the task-card widgets, under the widget label; plain links widgets stay links', () => {
    const cards = taskCards(widgets);
    expect(cards.map((c) => `${c.area}:${c.label}`)).toEqual(['Fundraising:Record a donation', 'Spending:Claim an expense', 'Spending:Add an earning']);
    expect(taskAreas(cards)).toEqual(['Fundraising', 'Spending']);
    expect(taskCards([{ id: 'g', kind: 'groups' }])).toEqual([]);
  });

  it('narrow by area and by search together, ignoring case', () => {
    const cards = taskCards(widgets);
    expect(filterTasks(cards, null, '')).toHaveLength(3);
    expect(filterTasks(cards, 'Spending', '')).toHaveLength(2);
    expect(filterTasks(cards, null, 'DONATION').map((c) => c.label)).toEqual(['Record a donation']);
    expect(filterTasks(cards, 'Spending', 'donation')).toEqual([]);
    expect(filterTasks(cards, null, 'spending')).toHaveLength(2);
  });
});

describe('task-card widgets in a page plan', () => {
  it('keep in-app links only and are left out when none remain', () => {
    const w = { type: 'wizards' as const, label: 'Spending', items: [{ label: 'Claim', to: '/records/expenseClaim?create=new' }, { label: 'Away', to: 'https://example.org' }] };
    expect(planWidget(null, 'fundraising', w, 2)).toEqual({ id: 'w2', kind: 'wizards', label: 'Spending', items: [{ label: 'Claim', to: '/records/expenseClaim?create=new' }] });
    expect(planWidget(null, 'fundraising', { ...w, items: [w.items[1]!] }, 0)).toBeNull();
  });
});

describe('Home metric groups', () => {
  const n = (label: string, group?: string) => ({ label, group });

  it('put the numbers of one group together under its heading, where the first of them is', () => {
    const items = [n('A'), n('B', 'Org metrics'), n('C'), n('D', 'Org metrics'), n('E')];
    expect(metricSections(items)).toEqual([
      { heading: '', items: [n('A')] },
      { heading: 'Org metrics', items: [n('B', 'Org metrics'), n('D', 'Org metrics')] },
      { heading: '', items: [n('C'), n('E')] },
    ]);
  });

  it('keep numbers with no group as one run in page order, without a heading', () => {
    expect(metricSections([n('A'), n('B')])).toEqual([{ heading: '', items: [n('A'), n('B')] }]);
    expect(metricSections([])).toEqual([]);
  });

  it('keep two groups apart', () => {
    expect(metricSections([n('A', 'X'), n('B', 'Y'), n('C', 'X')])).toEqual([
      { heading: 'X', items: [n('A', 'X'), n('C', 'X')] },
      { heading: 'Y', items: [n('B', 'Y')] },
    ]);
  });

  it('reach the plan of a balance, with its group when it has one', () => {
    expect(planWidget(null, 'home', { type: 'balance', label: 'Available balance', group: 'Org metrics' }, 0)).toEqual({ id: 'w0', kind: 'balance', label: 'Available balance', group: 'Org metrics' });
    expect(planWidget(null, 'home', { type: 'balance', label: 'Available balance' }, 1)).toEqual({ id: 'w1', kind: 'balance', label: 'Available balance' });
  });
});

describe('Home numbers', () => {
  type Stat = Extract<PlannedWidget, { kind: 'stat' }>;
  const count = { id: 'c', kind: 'stat', label: 'Donations', recordType: 'donation', money: false } as unknown as Stat;
  const total = { id: 'm', kind: 'stat', label: 'Pending', recordType: 'donation', money: true } as unknown as Stat;
  const balance: PlannedWidget = { id: 'b', kind: 'balance', label: 'Available balance' };

  it('are money for the balance and money totals, and counts otherwise', () => {
    expect([isMoney(balance), isMoney(total), isMoney(count)]).toEqual([true, true, false]);
  });

  it('get the wallet for money, the records mark for counts and the pending clock for approvals', () => {
    expect(numberIcon(balance)).toBe('wallet');
    expect(numberIcon(total)).toBe('wallet');
    expect(numberIcon(count)).toBe('records');
    expect(numberIcon({ id: 'a', kind: 'approvals', label: 'Waiting approvals' })).toBe('pending');
  });

  it('take the icon chosen for a number over the automatic one, and fall back to it when none is chosen', () => {
    expect(numberIcon({ ...count, icon: 'volunteer_activism' })).toBe('volunteer_activism');
    expect(numberIcon({ ...total, icon: 'savings' })).toBe('savings');
    expect(numberIcon(count)).toBe('records');
  });

  it('drop the paise of whole rupees and keep them when there are some', () => {
    expect(formatWholeMoney(54037)).toBe(formatMoney(54037).slice(0, -3));
    expect(formatWholeMoney(342.5)).toBe(formatMoney(342.5));
  });
});

const actionsCard = (over: Partial<Parameters<typeof homeActions>[0]> = {}) =>
  homeActions({
    isHome: true,
    hasApprovals: true,
    waiting: 0,
    unread: 0,
    approvalsLabel: t('ui.home.approvalsWaiting'),
    notificationsLabel: t('ui.home.unreadNotifications'),
    count: (n) => String(n),
    link: '/inbox',
    ...over,
  });

describe('Home actions card', () => {
  it('stays visible with the empty-state message when nothing is waiting', () => {
    const empty = actionsCard();
    expect(empty.visible).toBe(true);
    expect(empty.items).toEqual([]);
    expect(empty.emptyTitle).toBe('No actions right now');
    expect(empty.emptyText).toBe("You're all caught up");
  });

  it('stays on Home even when that page has no approvals widget', () => {
    const empty = actionsCard({ hasApprovals: false });
    expect(empty.visible).toBe(true);
    expect(empty.items).toEqual([]);
    expect(empty.emptyTitle).toBe(t('ui.home.noActions'));
    expect(empty.emptyText).toBe(t('ui.home.caughtUp'));
  });

  it('lists what is waiting, and stays off a page that is not Home and has no approvals', () => {
    expect(actionsCard({ waiting: 2, unread: 5 }).items).toEqual([
      { id: 'approvals', icon: 'pending', label: 'Approvals waiting for you', count: '2', to: '/inbox?tab=approvals' },
      { id: 'notifications', icon: 'bell', label: 'Unread notifications', count: '5', to: '/inbox?tab=notifications' },
    ]);
    expect(actionsCard({ isHome: false, hasApprovals: false }).visible).toBe(false);
    expect(actionsCard({ isHome: false, waiting: 0, unread: 0 }).visible).toBe(true);
  });
});

describe('Home record groups under a search', () => {
  it('stay whole without a search', () => {
    expect(filterGroups(groups, '  ')).toEqual(groups);
  });

  it('keep only matching records, or every record of a group whose name matches', () => {
    expect(filterGroups(groups, 'donat')).toEqual([{ ...groups[0]!, items: [groups[0]!.items[1]!] }]);
    expect(filterGroups(groups, 'spend')).toEqual([groups[1]]);
    expect(filterGroups(groups, 'nothing')).toEqual([]);
  });
});
