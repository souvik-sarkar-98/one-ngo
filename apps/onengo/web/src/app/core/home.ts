import type { GroupCard } from './groups';
import type { PlannedWidget } from './pages';

/** One task on Home: a link to a form or screen, under the area (the heading of its links widget) it belongs to. */
export interface TaskCard {
  label: string;
  to: string;
  area: string;
}

const norm = (s: string) => s.trim().toLocaleLowerCase();
const has = (text: string | undefined, q: string) => !!text && text.toLocaleLowerCase().includes(q);

/** The tasks of a page: every link of its task-card (wizards) widgets, the widget's label being the area. */
export function taskCards(widgets: readonly PlannedWidget[]): TaskCard[] {
  return widgets.flatMap((w) => (w.kind === 'wizards' ? w.items.map((i) => ({ label: i.label, to: i.to, area: w.label })) : []));
}

/** The areas of the tasks, in the order the page lists them. */
export function taskAreas(cards: readonly TaskCard[]): string[] {
  return [...new Set(cards.map((c) => c.area))];
}

/** The tasks in the chosen area (all when none) whose name or area contains the search. */
export function filterTasks(cards: readonly TaskCard[], area: string | null, query: string): TaskCard[] {
  const q = norm(query);
  return cards.filter((c) => (area === null || c.area === area) && (!q || has(c.label, q) || has(c.area, q)));
}

/** Whether a Home number is money: the balance, or a total of a money field. */
export function isMoney(w: PlannedWidget): boolean {
  return w.kind === 'balance' || (w.kind === 'stat' && w.money);
}

/** The icon of a Home number: the one chosen for the tile, else the wallet for money, the records mark for counts, the pending clock for approvals. */
export function numberIcon(w: PlannedWidget): string {
  if (w.kind === 'approvals') return 'pending';
  if (w.kind === 'stat' && w.icon) return w.icon;
  return isMoney(w) ? 'wallet' : 'records';
}

/** A run of Home numbers: a metric group under its heading, or (heading '') the numbers with no group. */
export interface MetricSection<T> {
  heading: string;
  items: T[];
}

/**
 * The Home numbers in sections. Numbers with the same group are put together under its heading, where the first of
 * them sits; numbers with no group stay in page order, in runs between the groups.
 */
export function metricSections<T extends { group?: string }>(items: readonly T[]): MetricSection<T>[] {
  const sections: MetricSection<T>[] = [];
  for (const item of items) {
    const heading = item.group ?? '';
    const existing = heading ? sections.find((s) => s.heading === heading) : sections.at(-1);
    if (existing && (heading || existing.heading === '')) existing.items.push(item);
    else sections.push({ heading, items: [item] });
  }
  return sections;
}

/** The record groups left after a search: a group whose name matches keeps all its records, else only the records that match. */
export function filterGroups(groups: readonly GroupCard[], query: string): GroupCard[] {
  const q = norm(query);
  if (!q) return [...groups];
  return groups.flatMap((g) => {
    const items = has(g.label, q) ? g.items : g.items.filter((i) => has(i.label, q));
    return items.length ? [{ ...g, items }] : [];
  });
}
