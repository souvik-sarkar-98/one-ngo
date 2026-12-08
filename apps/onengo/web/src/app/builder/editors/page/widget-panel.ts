import { Component, computed, inject, input, signal } from '@angular/core';
import { ICON_NAMES, iconLabel } from '@onengo/platform/icons';
import * as ops from '../../../core/builder/ops/page';
import { WIDGET_TYPES, widgetTypeName, type GroupBy, type WidgetType } from '../../../core/builder/ops/page';
import type { FieldDef, FieldType, PageWidget } from '../../../core/models';
import { TranslatePipe } from '../../../services/i18n';
import { PermissionField } from '../../../ui/permission-field';
import { PageEditorStore } from './page-store';
import { Btn, Icon } from '@onengo/web-kit';

const SUMMABLE: FieldType[] = ['number', 'money'];
const MONEY: FieldType[] = ['money'];
const GROUPABLE: FieldType[] = ['choice', 'boolean', 'reference'];
const DATES: FieldType[] = ['date'];
const PERIODS = ['day', 'week', 'month', 'financialYear'] as const;

/** The settings of the selected widget: its kind, label, what it shows, and who sees it. */
@Component({
  selector: 'app-page-widget-panel',
  imports: [Btn, Icon, TranslatePipe, PermissionField],
  styleUrls: ['./page.css'],
  styles: `
    .pg-icon { position: relative; }
    .pg-icon__label { display: block; margin-bottom: 5px; font-size: 0.8rem; font-weight: 600; }
    .pg-icon__btn {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      min-height: var(--field-height, 40px);
      padding: 0 12px;
      border: 1px solid var(--line, #d8dee6);
      border-radius: 10px;
      background: var(--card);
      color: var(--fg);
      font: inherit;
      cursor: pointer;
    }
    .pg-icon__mark { display: inline-flex; color: var(--brand); }
    .pg-icon__panel {
      position: absolute;
      z-index: 6;
      top: calc(100% + 4px);
      left: 0;
      right: 0;
      padding: 8px;
      border: 1px solid var(--line, #d8dee6);
      border-radius: 12px;
      background: var(--card);
      box-shadow: var(--card-shadow, 0 8px 24px rgba(15, 23, 42, 0.12));
    }
    .pg-icon__search { width: 100%; margin-bottom: 6px; }
    .pg-icon__list { list-style: none; margin: 0; padding: 0; max-height: 240px; overflow: auto; }
    .pg-icon__option {
      display: flex;
      align-items: center;
      gap: 8px;
      width: 100%;
      padding: 8px 10px;
      border: 0;
      border-radius: 8px;
      background: transparent;
      color: var(--fg);
      font: inherit;
      text-align: left;
      cursor: pointer;
    }
    .pg-icon__option:hover,
    .pg-icon__option[aria-selected='true'] { background: color-mix(in srgb, var(--brand) 12%, var(--card)); }
  `,
  template: `
    @let w = widget();
    @let i = index();
    <div class="pg-panel">
      <div class="field">
        <label for="pg-type">{{ 'ui.builder.schema.prop.type' | t }}</label>
        <select id="pg-type" (change)="store.changeType(i, $any(val($event)))">
          <option value="" disabled [selected]="!w.type">{{ 'ui.placeholder.selectType' | t }}</option>
          @for (type of types; track type) { <option [value]="type" [selected]="type === w.type">{{ typeName(type) }}</option> }
        </select>
      </div>
      @if (w.type !== 'groups') {
        <div class="field">
          <label for="pg-label">{{ 'ui.builder.label' | t }}</label>
          <input [placeholder]="'ui.placeholder.enterLabel' | t" id="pg-label" maxlength="60" [value]="w.label" (input)="store.set(i, { label: val($event) || w.label })" />
        </div>
      }

      @if (w.type === 'stat' || w.type === 'balance') {
        <div class="field">
          <label for="pg-group">{{ 'ui.builder.page.group' | t }}</label>
          <input [placeholder]="'ui.placeholder.enterLabel' | t" id="pg-group" maxlength="60" [value]="w.group ?? ''" (change)="store.set(i, { group: val($event).trim() || undefined })" />
          <span class="help">{{ 'ui.builder.page.groupHint' | t }}</span>
        </div>
      }

      @if (w.type === 'stat' || w.type === 'chart') {
        <div class="field">
          <label for="pg-rt">{{ 'ui.builder.schema.prop.recordType' | t }}</label>
          <select id="pg-rt" (change)="store.set(i, { recordType: val($event), field: undefined, view: undefined })">
            <option value="" [selected]="!w.recordType">{{ 'ui.builder.page.choose' | t }}</option>
            @for (rt of recordTypes(); track rt.key) { <option [value]="rt.key" [selected]="rt.key === w.recordType">{{ rt.label }}</option> }
          </select>
        </div>
        <div class="field">
          <label for="pg-measure">{{ 'ui.builder.schema.prop.measure' | t }}</label>
          <select id="pg-measure" (change)="store.set(i, { measure: val($event) })">
            <option value="" disabled [selected]="!w.measure">{{ 'ui.placeholder.selectMeasure' | t }}</option>
            <option value="count" [selected]="w.measure === 'count'">{{ 'ui.builder.schema.enum.count' | t }}</option>
            <option value="sum" [selected]="w.measure === 'sum'">{{ 'ui.builder.schema.enum.sum' | t }}</option>
          </select>
        </div>
        @if (w.measure === 'sum') {
          <div class="field">
            <label for="pg-field">{{ 'ui.builder.schema.prop.field' | t }}</label>
            <select id="pg-field" (change)="store.set(i, { field: val($event) })">
              <option value="" [selected]="!w.field">{{ 'ui.builder.page.choose' | t }}</option>
              @for (f of store.fields(w.recordType, summable); track f.key) { <option [value]="f.key" [selected]="f.key === w.field">{{ f.label }}</option> }
            </select>
            <span class="help">{{ 'ui.builder.page.sumHint' | t }}</span>
          </div>
        }
        @if (w.type === 'stat') {
          <div class="field pg-icon">
            <span class="pg-icon__label">{{ 'ui.builder.page.icon' | t }}</span>
            <button
              type="button"
              class="pg-icon__btn"
              [attr.aria-expanded]="iconOpen()"
              [attr.aria-label]="('ui.builder.page.icon' | t) + ': ' + (w.icon ? iconText(w.icon) : ('ui.builder.page.iconAuto' | t))"
              (click)="toggleIcons()">
              <span class="pg-icon__mark" aria-hidden="true"><app-icon [name]="w.icon || autoIcon()" /></span>
              <span>{{ w.icon ? iconText(w.icon) : ('ui.builder.page.iconAuto' | t) }}</span>
            </button>
            @if (iconOpen()) {
              <div class="pg-icon__panel" (keydown.escape)="iconOpen.set(false)">
                <input
                  type="search"
                  class="pg-icon__search"
                  [value]="iconQuery()"
                  [attr.aria-label]="'ui.builder.page.iconSearch' | t"
                  [placeholder]="'ui.builder.page.iconSearch' | t"
                  (input)="iconQuery.set(val($event))" />
                <ul class="pg-icon__list" role="listbox" [attr.aria-label]="'ui.builder.page.icon' | t">
                  <li role="presentation">
                    <button type="button" class="pg-icon__option" role="option" [attr.aria-selected]="!w.icon" (click)="chooseIcon(undefined)">
                      <span class="pg-icon__mark" aria-hidden="true"><app-icon [name]="autoIcon()" /></span>
                      <span>{{ 'ui.builder.page.iconAuto' | t }}</span>
                    </button>
                  </li>
                  @for (name of visibleIcons(); track name) {
                    <li role="presentation">
                      <button type="button" class="pg-icon__option" role="option" [attr.aria-selected]="w.icon === name" (click)="chooseIcon(name)">
                        <span class="pg-icon__mark" aria-hidden="true"><app-icon [name]="name" /></span>
                        <span>{{ iconText(name) }}</span>
                      </button>
                    </li>
                  }
                </ul>
              </div>
            }
            <span class="help">{{ 'ui.builder.page.iconHint' | t }}</span>
          </div>
        }
        @if (w.type === 'chart') {
          <div class="field">
            <label for="pg-by">{{ 'ui.builder.schema.prop.groupBy' | t }}</label>
            <select id="pg-by" (change)="groupBy(val($event))">
              <option value="" disabled [selected]="!period() && !byField()">{{ 'ui.placeholder.selectGrouping' | t }}</option>
              @for (p of periods; track p) { <option [value]="p" [selected]="period() === p">{{ 'ui.builder.schema.enum.' + p | t }}</option> }
              @for (f of store.fields(w.recordType, groupable); track f.key) { <option [value]="'field:' + f.key" [selected]="byField() === f.key">{{ f.label }}</option> }
            </select>
          </div>
          @if (period()) {
            <div class="field">
              <label for="pg-date">{{ 'ui.builder.schema.prop.dateField' | t }}</label>
              <select id="pg-date" (change)="store.setGroupBy(i, { period: period()!, dateField: val($event) })">
                <option value="" disabled [selected]="!dateField()">{{ 'ui.placeholder.selectDateField' | t }}</option>
                <option value="createdAt" [selected]="dateField() === 'createdAt'">{{ 'ui.builder.page.createdAt' | t }}</option>
                @for (f of store.fields(w.recordType, dates); track f.key) { <option [value]="f.key" [selected]="f.key === dateField()">{{ f.label }}</option> }
              </select>
            </div>
          }
          <div class="field">
            <label for="pg-chart">{{ 'ui.builder.schema.prop.chart' | t }}</label>
            <select id="pg-chart" (change)="store.set(i, { chart: val($event) })">
              <option value="" disabled [selected]="!w.chart">{{ 'ui.placeholder.selectChartType' | t }}</option>
              <option value="bar" [selected]="w.chart === 'bar'">{{ 'ui.builder.schema.enum.bar' | t }}</option>
              <option value="line" [selected]="w.chart === 'line'">{{ 'ui.builder.schema.enum.line' | t }}</option>
            </select>
          </div>
        }
      }

      @if (w.type === 'list') {
        <div class="field">
          <label for="pg-lv">{{ 'ui.builder.schema.prop.listView' | t }}</label>
          <select id="pg-lv" (change)="store.set(i, { listView: val($event), view: undefined })">
            <option value="" [selected]="!w.listView">{{ 'ui.builder.page.choose' | t }}</option>
            @for (lv of store.listViews(); track lv.key) { <option [value]="lv.key" [selected]="lv.key === w.listView">{{ lv.label }}</option> }
          </select>
        </div>
        <div class="field">
          <label for="pg-limit">{{ 'ui.builder.schema.prop.limit' | t }}</label>
          <input [placeholder]="'ui.placeholder.enterLimit' | t" id="pg-limit" type="number" min="1" max="20" [value]="w.limit" (change)="limit(val($event))" />
        </div>
      }

      @if (w.type === 'stat' || w.type === 'chart' || w.type === 'list') {
        @let view = viewOf();
        <div class="field">
          <label for="pg-chip">{{ 'ui.builder.schema.prop.chip' | t }}</label>
          <select id="pg-chip" (change)="store.setView(i, { chip: val($event) || undefined })">
            <option value="" [selected]="!view.chip">{{ 'ui.common.any' | t }}</option>
            @for (c of chips(); track c.id) { <option [value]="c.id" [selected]="c.id === view.chip">{{ c.label }}</option> }
          </select>
        </div>
        <label class="pg-check"><input type="checkbox" [checked]="view.owner === 'me'" (change)="store.setView(i, { owner: chk($event) ? 'me' : undefined })" /> {{ 'ui.builder.schema.enum.me' | t }}</label>
        @if (statuses().length) {
          <fieldset class="pg-checks">
            <legend>{{ 'ui.builder.schema.prop.statusIn' | t }}</legend>
            @for (s of statuses(); track s.key) {
              <label class="pg-check"><input type="checkbox" [checked]="!!view.statusIn?.includes(s.key)" (change)="store.filter(i, ops.toggleViewStatus, s.key, chk($event))" /> {{ s.label }}</label>
            }
          </fieldset>
        }
        @if (fields().length) {
          <fieldset class="pg-conditions">
            <legend>{{ 'ui.builder.listView.recordsWhere' | t }}</legend>
            @for (entry of conditions(); track entry.field) {
              <div class="pg-condition">
                <div class="pg-condition__head">
                  <span>{{ entry.def.label || entry.def.key }}</span>
                  <button appBtn size="sm" type="button" (click)="store.filter(i, ops.removeViewFilter, entry.field)">{{ 'ui.common.remove' | t }}</button>
                </div>
                @switch (ops.conditionKind(entry.def)) {
                  @case ('choice') {
                    <div class="pg-checks">
                      @for (o of entry.def.choices ?? []; track o.value) {
                        <label class="pg-check"><input type="checkbox" [checked]="ops.chipValues(entry.filter).includes(o.value)" (change)="store.filter(i, ops.toggleViewValue, entry.field, o.value, chk($event))" /> {{ o.label }}</label>
                      }
                    </div>
                  }
                  @case ('boolean') {
                    <select [attr.aria-label]="entry.def.label" (change)="flag(entry.field, val($event))">
                      <option value="" [selected]="entry.filter.eq === undefined">{{ 'ui.common.any' | t }}</option>
                      <option value="true" [selected]="entry.filter.eq === true">{{ 'ui.common.yes' | t }}</option>
                      <option value="false" [selected]="entry.filter.eq === false">{{ 'ui.common.no' | t }}</option>
                    </select>
                  }
                  @case ('range') {
                    <div class="pg-condition__range">
                      <label>{{ 'ui.builder.listView.from' | t }}
                        <input [placeholder]="'ui.placeholder.enterFrom' | t" [type]="entry.def.type === 'date' ? 'date' : 'number'" [value]="entry.filter.from ?? ''" (change)="bound(entry.def, 'from', val($event))" />
                      </label>
                      <label>{{ 'ui.builder.listView.upTo' | t }}
                        <input [placeholder]="'ui.placeholder.enterTo' | t" [type]="entry.def.type === 'date' ? 'date' : 'number'" [value]="entry.filter.to ?? ''" (change)="bound(entry.def, 'to', val($event))" />
                      </label>
                    </div>
                  }
                  @default {
                    @if (entry.def.type === 'person') {
                      <label class="pg-check">
                        <input type="checkbox" [checked]="entry.filter.eq === 'me'" (change)="store.filter(i, ops.setViewEquals, entry.field, chk($event) ? 'me' : null)" />
                        {{ 'ui.builder.listView.signedIn' | t }}
                      </label>
                    }
                    @if (entry.def.type !== 'person' || entry.filter.eq !== 'me') {
                      <input [placeholder]="'ui.placeholder.enterValue' | t" [attr.aria-label]="entry.def.label" [value]="entry.filter.eq ?? ''" (change)="store.filter(i, ops.setViewEquals, entry.field, val($event))" />
                    }
                  }
                }
              </div>
            }
            @if (unusedFields().length) {
              <div class="field">
                <label for="pg-add-filter">{{ 'ui.builder.listView.addCondition' | t }}</label>
                <select id="pg-add-filter" (change)="addFilter($event)">
                  <option value="" disabled selected>{{ 'ui.placeholder.selectField' | t }}</option>
                  @for (f of unusedFields(); track f.key) { <option [value]="f.key">{{ f.label || f.key }}</option> }
                </select>
              </div>
            }
            <span class="help">{{ 'ui.builder.page.filtersHint' | t }}</span>
          </fieldset>
        }
        @if (keptFilters()) { <span class="help">{{ 'ui.builder.page.keepsFilters' | t: { count: keptFilters() } }}</span> }
      }

      @if (w.type === 'links' || w.type === 'wizards') {
        <fieldset class="pg-links">
          <legend>{{ 'ui.builder.schema.prop.items' | t }}</legend>
          @for (link of w.items; track $index; let n = $index) {
            <div class="pg-link">
              <div class="field">
                <label [for]="'pg-link-label-' + n">{{ 'ui.builder.page.linkText' | t }}</label>
                <input [placeholder]="'ui.placeholder.enterLinkText' | t" [id]="'pg-link-label-' + n" [value]="link.label" (input)="store.setLink(i, n, { label: val($event) || link.label })" />
              </div>
              <div class="field">
                <label [for]="'pg-link-to-' + n">{{ 'ui.builder.page.linkTo' | t }}</label>
                <input [placeholder]="'ui.placeholder.enterPageOrAddress' | t" [id]="'pg-link-to-' + n" [value]="link.to" (change)="to(n, val($event))" />
              </div>
              <app-permission-field
                [label]="'ui.builder.page.linkPermission' | t"
                [value]="link.permission ?? ''"
                [source]="store.permissionSource"
                (valueChange)="store.setLink(i, n, { permission: $event })" />
              <div class="pg-link__tools">
                <button appBtn size="sm" type="button" [disabled]="n === 0" (click)="store.moveLink(i, n, n - 1)">{{ 'ui.pins.moveUp' | t }}</button>
                <button appBtn size="sm" type="button" [disabled]="w.items.length < 2" (click)="store.removeLink(i, n)">{{ 'ui.common.remove' | t }}</button>
              </div>
            </div>
          }
          <button appBtn size="sm" type="button" (click)="store.addLink(i)">{{ 'ui.builder.page.addLink' | t }}</button>
          <span class="help">{{ 'ui.builder.page.linkHint' | t }}</span>
        </fieldset>
      }

      <app-permission-field
        [label]="'ui.builder.page.widgetPermission' | t"
        [hint]="'ui.builder.page.widgetPermissionHint' | t"
        [value]="w.permission ?? ''"
        [source]="store.permissionSource"
        (valueChange)="store.setPermission(i, $event)" />
    </div>
  `,
})
export class PageWidgetPanel {
  readonly store = inject(PageEditorStore);
  readonly widget = input.required<PageWidget>();
  readonly index = input.required<number>();

  readonly types = WIDGET_TYPES;
  readonly periods = PERIODS;
  readonly summable = SUMMABLE;
  readonly groupable = GROUPABLE;
  readonly dates = DATES;
  readonly recordTypes = this.store.recordTypes;

  private readonly groupByOf = computed<GroupBy | null>(() => {
    const w = this.widget();
    return w.type === 'chart' ? w.groupBy : null;
  });
  readonly period = computed(() => {
    const g = this.groupByOf();
    return g && 'period' in g ? g.period : null;
  });
  readonly dateField = computed(() => {
    const g = this.groupByOf();
    return g && 'dateField' in g ? g.dateField : '';
  });
  readonly byField = computed(() => {
    const g = this.groupByOf();
    return g && 'field' in g ? g.field : null;
  });
  readonly viewOf = computed(() => {
    const w = this.widget();
    return ('view' in w && w.view) || {};
  });
  readonly ops = ops;

  /** The icon picker on a number: open, and what its search has typed. */
  readonly iconOpen = signal(false);
  readonly iconQuery = signal('');
  readonly visibleIcons = computed(() => {
    const query = this.iconQuery().trim().toLowerCase();
    if (!query) return ICON_NAMES;
    return ICON_NAMES.filter((name) => name.includes(query) || iconLabel(name).toLowerCase().includes(query));
  });
  /** The icon a number takes when none is chosen: the wallet for a money total, else the records mark. */
  readonly autoIcon = computed(() => {
    const w = this.widget();
    if (w.type !== 'stat' || w.measure !== 'sum' || !w.field) return 'records';
    return this.store.fields(w.recordType, MONEY).some((f) => f.key === w.field) ? 'wallet' : 'records';
  });

  /** Statuses and fields of the record type the widget counts or lists. */
  readonly statuses = computed(() => {
    const w = this.widget();
    return w.type === 'list' ? this.store.listStatuses(w.listView) : w.type === 'stat' || w.type === 'chart' ? this.store.statuses(w.recordType) : [];
  });
  readonly fields = computed<FieldDef[]>(() => {
    const w = this.widget();
    return w.type === 'list' ? this.store.listFilterFields(w.listView) : w.type === 'stat' || w.type === 'chart' ? this.store.filterFields(w.recordType) : [];
  });
  /** The conditions already set, on fields the panel can edit. */
  readonly conditions = computed(() => {
    const filters = this.viewOf().filters ?? {};
    return this.fields().filter((f) => Object.hasOwn(filters, f.key)).map((def) => ({ field: def.key, def, filter: filters[def.key]! }));
  });
  readonly unusedFields = computed(() => {
    const used = new Set(Object.keys(this.viewOf().filters ?? {}));
    return this.fields().filter((f) => !used.has(f.key));
  });
  /** Conditions the panel cannot show (an unknown field, or one that is not filterable here); they stay as they are. */
  readonly keptFilters = computed(() => {
    const editable = new Set(this.fields().map((f) => f.key));
    return Object.keys(this.viewOf().filters ?? {}).filter((k) => !editable.has(k)).length;
  });
  readonly chips = computed(() => {
    const w = this.widget();
    return w.type === 'list' ? this.store.listChips(w.listView) : w.type === 'stat' || w.type === 'chart' ? this.store.chips(w.recordType) : [];
  });

  addFilter(event: Event): void {
    const el = event.target as HTMLSelectElement;
    const field = el.value;
    el.value = '';
    if (field) this.store.filter(this.index(), ops.addViewFilter, field);
  }

  flag(field: string, value: string): void {
    this.store.filter(this.index(), ops.setViewEquals, field, value === 'true' ? true : value === 'false' ? false : null);
  }

  bound(field: FieldDef, side: 'from' | 'to', raw: string): void {
    if (raw === '') return void this.store.filter(this.index(), ops.setViewBound, field.key, side, null);
    const value = field.type === 'date' ? raw : Number(raw);
    if (typeof value === 'number' && !Number.isFinite(value)) return;
    this.store.filter(this.index(), ops.setViewBound, field.key, side, value);
  }

  typeName(type: WidgetType): string {
    return widgetTypeName(type);
  }

  iconText(name: string): string {
    return iconLabel(name);
  }

  toggleIcons(): void {
    this.iconQuery.set('');
    this.iconOpen.update((open) => !open);
  }

  /** Picks an icon for the number, or undefined to go back to the automatic one. */
  chooseIcon(name: string | undefined): void {
    this.store.set(this.index(), { icon: name });
    this.iconOpen.set(false);
  }

  groupBy(value: string): void {
    const i = this.index();
    if (value.startsWith('field:')) this.store.setGroupBy(i, { field: value.slice(6) });
    else this.store.setGroupBy(i, { period: value as (typeof PERIODS)[number], dateField: this.dateField() || 'createdAt' });
  }

  limit(value: string): void {
    const n = Math.round(Number(value));
    if (n >= 1 && n <= 20) this.store.set(this.index(), { limit: n });
  }

  /** Only addresses inside the app are kept; anything else stays as it was. */
  to(item: number, value: string): void {
    const v = value.trim();
    if (/^\/(?!\/)\S*$/.test(v)) this.store.setLink(this.index(), item, { to: v });
  }

  val(e: Event): string {
    return (e.target as HTMLInputElement).value;
  }

  chk(e: Event): boolean {
    return (e.target as HTMLInputElement).checked;
  }
}
