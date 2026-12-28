import { Component, DestroyRef, computed, effect, inject, signal, untracked } from '@angular/core';
import { t } from '../core/i18n/i18n';
import type { FormLayout, RuntimeAction } from '../core/models';
import { actionNeedsPanel, footerGroups, panelActions, showsConfirmation } from '../core/records/record/actions';
import type { FieldModel, FormValues } from '../core/records/record/forms';
import { approvalSummary, detailSections, editSummary, recordTitle, stepSummary, workflowLines } from '../core/records/record/present';
import { relatedSectionId, type RelatedCreate } from '../core/records/record/related';
import { canShare } from '../core/records/sharing/sharing';
import { TranslatePipe } from '../services/i18n';
import { Session } from '../services/session';
import { CfForm } from '../ui/cf-form';
import { cfField, type CfFieldDef } from '../ui/cf-types';
import { dialogCloseLabel } from '../ui/dialog';
import { ListCreateSheet, ListCreateStepperSheet, MobileFormSheet } from '../ui/form-panel';
import { ListDetailSheet } from '../ui/panel';
import { RowMenu } from '../ui/row-menu';
import { ListStore } from './list-store';
import { RecordStore } from './record-store';
import { RecordShare } from './share-panel';
import { Btn, ConfirmDialog } from '@onengo/web-kit';

/**
 * The record panel on ui/panel, one column on every size: a bottom sheet on
 * phones, centred up to 720px otherwise. Its mode comes from the address:
 * view (one status line per workflow, pending approval, sections; footer with
 * the steps grouped by workflow, the configured actions, then Edit), edit, a
 * workflow step, a configured action (its form and confirmation), or create.
 */
@Component({
  selector: 'app-record-panel',
  imports: [Btn, ConfirmDialog, ListDetailSheet, ListCreateSheet, ListCreateStepperSheet, MobileFormSheet, CfForm, RowMenu, RecordShare, TranslatePipe],
  styleUrl: '../ui/styles/na-list-dashboard.css',
  styles: `
    .record-panel__workflows {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .record-panel__workflow {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 0.75rem;
      font-weight: 600;
      color: var(--secondary-700);
    }
    .record-panel__badge {
      flex-shrink: 0;
      font-size: 0.58rem;
      font-weight: 700;
      letter-spacing: 0.02em;
      text-transform: uppercase;
      border-radius: 999px;
      padding: 4px 8px;
      line-height: 1;
      background: var(--surface-sunk);
      color: #475569;
    }
    .record-panel__badge[data-tone='success'] {
      background: var(--badge-ok-bg);
      color: var(--ok);
    }
    .record-panel__badge[data-tone='warning'] {
      background: var(--badge-warn-bg);
      color: var(--warn);
    }
    .record-panel__badge[data-tone='primary'] {
      background: var(--primary-100);
      color: var(--primary-700);
    }
    .record-panel__group-label {
      font-size: 0.62rem;
      font-weight: 700;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      color: var(--secondary-500);
    }
    .record-panel__summary {
      margin-bottom: 12px;
      border: 1px solid rgba(148, 163, 184, 0.18);
      border-radius: 12px;
      background: var(--notice-warn-bg);
    }
    .record-panel__summary-row {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
      gap: 8px;
      padding: 8px 12px;
      font-size: 0.72rem;
    }
    .record-panel__summary-row:not(:last-child) {
      border-bottom: 1px solid rgba(148, 163, 184, 0.12);
    }
    .record-panel__summary-label {
      font-weight: 600;
      color: var(--secondary-700);
    }
    .record-panel__approval {
      display: flex;
      flex-direction: column;
      gap: 10px;
      margin: 12px 0 0;
      font-size: 0.78rem;
      line-height: 1.4;
      color: var(--secondary-800);
    }
    .record-panel__confirm {
      margin: 0 0 12px;
      font-size: 0.85rem;
      line-height: 1.5;
      color: var(--secondary-900);
    }
  `,
  template: `
    @if (store.spec(); as spec) {
      @let state = store.state()!;
      @let r = rec.snapshot();
      @if (r) {
        <app-list-detail-sheet
          [open]="!!r.record && !state.create && !step() && !action() && !sharing() && !editStepping()"
          [mode]="state.panel.kind === 'edit' && actions()?.edit ? 'edit' : 'view'"
          [title]="r.record ? recordTitle(spec, r.record) : ('ui.common.details' | t)"
          [sections]="sections()"
          [loading]="r.loading"
          [saving]="r.busy"
          [primaryActionLabel]="actions()?.edit ? ('ui.common.edit' | t) : undefined"
          [hasFooterActions]="!!groups().length || !!configured().length || !!creates().length"
          [editSummary]="r.record ? editSummary(spec, r.record) : []"
          [editFields]="formFields()"
          [editColumns]="layout().columns"
          [editFullWidth]="layout().fullWidth"
          [editValues]="r.values"
          [editErrors]="r.errors"
          [editError]="r.error"
          [editProblems]="r.general"
          [notice]="notice()"
          [viewError]="state.panel.kind === 'view' && r.record ? r.error : ''"
          (closed)="store.intents.close()"
          (primaryAction)="store.intents.setPanel({ kind: 'edit' })"
          (editCancel)="store.intents.setPanel({ kind: 'view' })"
          (editSave)="rec.session.save(models())"
          (editValuesChange)="setValues($event)"
          (itemSelect)="selectItem($event)">
          @if (recordMenu().length && state.panel.kind === 'view') {
            <app-row-menu detailHeaderActions [actions]="recordMenu()" (choose)="chooseMenu($event)" />
          }
          @if (lines().length) {
            <div detailHero class="record-panel__workflows" role="list" [attr.aria-label]="'ui.records.workflows' | t">
              @for (l of lines(); track l.workflow) {
                <div class="record-panel__workflow" role="listitem">
                  <span>{{ l.name }}</span>
                  <span class="record-panel__badge" [attr.data-tone]="l.tone">{{ l.state }}</span>
                </div>
              }
            </div>
          }
          @if (publicLink(); as path) {
            <div detailViewExtras>
              <article class="list-detail-sections__item">
                <div>{{ 'ui.public.link' | t }}</div>
                <a [href]="path">{{ path }}</a>
                @if (canRevokePublicLink()) {
                  <div class="app-btn-group">
                    <button appBtn type="button" [disabled]="r.busy" (click)="revokePublicLink()">{{ 'ui.public.revoke' | t }}</button>
                  </div>
                }
              </article>
            </div>
          }
          @if (r.pending; as p) {
            <div detailViewExtras>
              <article class="record-panel__approval" role="status">
                <div>{{ approvalSummary(spec, p) }}</div>
                @if (p.canDecide) {
                  <div class="app-btn-group">
                    <button appBtn="primary" type="button" [disabled]="r.busy" (click)="rec.session.decide('approve')">{{ 'ui.common.approve' | t }}</button>
                    <button appBtn type="button" [disabled]="r.busy" (click)="rec.session.decide('reject')">{{ 'ui.common.reject' | t }}</button>
                  </div>
                }
              </article>
            </div>
          }
          @if (groups().length || configured().length || creates().length) {
            <div detailFooterActions class="list-dashboard__detail-footer-actions">
              @for (c of creates(); track c.id) {
                <button appBtn="primary" type="button" [disabled]="r.busy" (click)="createRelated(c)">{{ c.label }}</button>
              }
              @for (g of groups(); track g.workflow) {
                @if (g.label) {
                  <div class="record-panel__group-label">{{ g.label }}</div>
                }
                @for (s of g.steps; track s.key) {
                  <button
                    type="button"
                    [appBtn]="s.primary ? 'primary' : ''"
                    [disabled]="!!r.pending || r.busy"
                    [attr.title]="s.approval ? ('ui.records.stepNeedsApproval' | t) : null"
                    (click)="store.intents.setPanel({ kind: 'step', step: s.key })">
                    {{ s.label }}
                  </button>
                }
              }
              @for (a of configured(); track a.key) {
                <button [appBtn]="a.primary ? 'primary' : ''" type="button" [disabled]="r.busy" (click)="start(a)">
                  {{ a.label }}
                </button>
              }
            </div>
          }
        </app-list-detail-sheet>

        @if (sharing()) {
          <app-record-share />
        }

        @if (deleting()) {
          <app-confirm-dialog
            [title]="'ui.records.deleteTitle' | t: { name: r.record ? recordTitle(spec, r.record) : '' }"
            [text]="'ui.records.deleteNote' | t"
            [confirmLabel]="(deleteBusy() ? 'ui.common.submitting' : 'ui.records.delete') | t"
            [cancelLabel]="'ui.common.cancel' | t"
            [busy]="deleteBusy()"
            [error]="deleteError()"
            (confirm)="confirmDelete()"
            (cancel)="cancelDelete()" />
        }

        @if (step(); as s) {
          <app-list-create-sheet
            [open]="true"
            [title]="s.label"
            [saveLabel]="s.label"
            [saving]="r.busy"
            [fields]="formFields()"
            [values]="r.values"
            [errors]="r.errors"
            [error]="r.error"
            [problems]="r.general"
            idPrefix="list-action-form"
            (valuesChange)="setValues($event)"
            (dismissed)="store.intents.setPanel({ kind: 'view' })"
            (saved)="rec.session.step(s, models())">
            @if (r.record) {
              <div listCreatePrefix class="record-panel__summary">
                @if (s.approval) {
                  <p class="record-panel__confirm" data-testid="step-approval-hint">{{ 'ui.records.stepNeedsApproval' | t }}</p>
                }
                @for (row of stepSummary(spec, r.record, s.key); track row.label) {
                  <div class="record-panel__summary-row">
                    <span class="record-panel__summary-label">{{ row.label }}</span>
                    <span>{{ row.value }}</span>
                  </div>
                }
              </div>
            }
          </app-list-create-sheet>
        }

        @if (action(); as a) {
          @let confirm = showsConfirmation(a, r.confirming);
          <app-mobile-form-sheet [open]="true" [title]="a.label" [error]="r.error" [problems]="r.general" [saving]="r.busy" [showDefaultFooter]="false" (dismissed)="store.intents.setPanel({ kind: 'view' })">
            @if (confirm) {
              <p class="record-panel__confirm">{{ a.confirm }}</p>
            } @else {
              @if (r.record) {
                <div class="record-panel__summary">
                  @for (row of editSummary(spec, r.record); track row.label) {
                    <div class="record-panel__summary-row">
                      <span class="record-panel__summary-label">{{ row.label }}</span>
                      <span>{{ row.value }}</span>
                    </div>
                  }
                </div>
              }
              <cf-form [fields]="formFields()" [values]="r.values" [errors]="r.errors" idPrefix="record-action-form" [columns]="layout().columns" [fullWidth]="layout().fullWidth" (valuesChange)="setValues($event)"></cf-form>
            }
            <button appBtn sheetFooterActions type="button" [disabled]="r.busy" (click)="cancelAction(a)">
              {{ r.confirming && a.form?.fields?.length ? ('ui.common.back' | t) : dialogCloseLabel(a.label, ('ui.common.cancel' | t)) }}
            </button>
            <button appBtn="primary" sheetFooterActions type="button" [disabled]="r.busy" (click)="rec.session.act(a, models())">
              {{ r.busy ? ('ui.common.submitting' | t) : a.label }}
            </button>
          </app-mobile-form-sheet>
        }

        @if (editStepping()) {
          <app-list-create-stepper-sheet
            [open]="true"
            [title]="r.record ? recordTitle(spec, r.record) : ('ui.common.edit' | t)"
            [saving]="r.busy"
            [completeLabel]="'ui.common.save' | t"
            [stepLabel]="spec.editSteps[r.editStep]!.label"
            [stepIndex]="editStepPosition()"
            [stepCount]="shownEditSteps().length"
            [columns]="layout().columns"
            [fullWidth]="layout().fullWidth"
            [fields]="formFields()"
            [values]="r.values"
            [errors]="r.errors"
            [error]="r.error"
            [problems]="r.general"
            (valuesChange)="setValues($event)"
            (dismissed)="store.intents.setPanel({ kind: 'view' })"
            (back)="editBack()"
            (next)="editNext()">
          </app-list-create-stepper-sheet>
        }

        @if (state.create) {
          @if (spec.createSteps.length) {
            <app-list-create-stepper-sheet
              [open]="true"
              [title]="'ui.records.createTitle' | t: { type: spec.type.label.toLocaleLowerCase() }"
              [saving]="r.busy"
              [stepLabel]="spec.createSteps[state.createStep]!.label"
              [stepIndex]="shownStepPosition()"
              [columns]="layout().columns"
              [fullWidth]="layout().fullWidth"
              [stepCount]="shownSteps().length"
              [fields]="formFields()"
              [values]="r.values"
              [errors]="r.errors"
              [error]="r.error"
              [problems]="r.general"
              (valuesChange)="setValues($event)"
              (dismissed)="store.intents.closeCreate()"
              (back)="createBack()"
              (next)="createNext()">
            </app-list-create-stepper-sheet>
          } @else {
            <app-list-create-sheet
              [open]="true"
              [title]="'ui.records.createTitle' | t: { type: spec.type.label.toLocaleLowerCase() }"
              [saving]="r.busy"
              [fields]="formFields()"
              [values]="r.values"
              [errors]="r.errors"
              [error]="r.error"
              [problems]="r.general"
              [columns]="layout().columns"
              [fullWidth]="layout().fullWidth"
              (valuesChange)="setValues($event)"
              (dismissed)="store.intents.closeCreate()"
              (saved)="createNext()">
            </app-list-create-sheet>
          }
        }
      }
    }
  `,
})
export class RecordPanel {
  readonly store = inject(ListStore);
  readonly rec = inject(RecordStore);
  readonly publicLink = signal<string | null>(null);
  /** Revoking changes the record's link, so it needs the same permission as editing the record. */
  readonly canRevokePublicLink = computed(() => !!this.store.spec()?.type.canUpdate);
  readonly recordTitle = recordTitle;
  readonly editSummary = editSummary;
  readonly approvalSummary = approvalSummary;
  readonly stepSummary = stepSummary;
  readonly showsConfirmation = showsConfirmation;
  readonly dialogCloseLabel = dialogCloseLabel;

  private readonly chip = computed(() => this.store.state()?.chip);
  readonly actions = computed(() => (this.rec.snapshot() ? this.rec.session.actions(this.chip()) : null));
  private readonly recordActions = computed(() => (this.rec.snapshot() ? this.rec.session.recordActions(this.chip()) : null));
  readonly groups = computed(() => {
    const a = this.recordActions();
    return a ? footerGroups(this.store.spec()!, a) : [];
  });
  readonly configured = computed(() => {
    const a = this.recordActions();
    return a ? panelActions(a) : [];
  });
  readonly step = computed(() => (this.rec.snapshot() ? this.rec.session.currentStep(this.chip()) : null));
  readonly action = computed(() => (this.rec.snapshot() ? this.rec.session.currentAction(this.chip()) : null));
  readonly lines = computed(() => {
    const r = this.rec.snapshot()?.record;
    return r ? workflowLines(this.store.spec()!, r) : [];
  });
  readonly sections = computed(() => {
    const r = this.rec.snapshot();
    return r?.record ? [...detailSections(this.store.spec()!, r.record, r.receipts, this.store.viewer()), ...this.rec.session.relatedSections()] : [];
  });
  readonly creates = computed(() => (this.rec.snapshot()?.record ? this.rec.session.relatedCreates() : []));
  /** The panel's ⋮: record-level options that are not steps or actions; in this release, Share. */
  readonly recordMenu = computed(() => [
    ...(canShare(this.store.spec()!, this.rec.snapshot()?.record) ? [{ id: 'share', label: t('ui.share.action') }] : []),
    ...(this.canDelete() && this.rec.snapshot()?.record ? [{ id: 'delete', label: t('ui.records.delete') }] : []),
  ]);
  readonly sharing = computed(() => this.store.state()?.panel.kind === 'share' && this.recordMenu().some((a) => a.id === 'share'));
  /** Deleting is an administrator's act (dmin:records); the record goes to the recycle bin and can be restored. */
  private readonly session = inject(Session);
  readonly canDelete = computed(() => !!this.session.me()?.capabilities.recordBin);
  readonly deleting = signal(false);
  readonly deleteBusy = signal(false);
  readonly deleteError = signal('');
  /** The fields of whichever form is open: edit, the running step or action, or the create step. */
  readonly models = computed<FieldModel[]>(() => (this.rec.snapshot() ? this.rec.session.fields() : []));
  /** The wide-screen layout of whichever form is open; phones draw one column regardless. */
  readonly layout = computed<FormLayout>(() => (this.rec.snapshot() ? this.rec.session.formLayout() : { columns: 1, fullWidth: [] }));
  /** The create steps still to go through, as indexes into the list view's steps; a step with a false `visibleWhen` is left out. */
  readonly shownSteps = computed(() => (this.rec.snapshot() ? this.rec.session.shownCreateSteps() : []));
  /** Where the open create step sits among the shown ones, from 0. */
  readonly shownStepPosition = computed(() => Math.max(0, this.shownSteps().indexOf(this.store.state()?.createStep ?? 0)));
  /** The edit form is open on a list view that gives it steps. */
  readonly editStepping = computed(() => this.store.state()?.panel.kind === 'edit' && !!this.actions()?.edit && !!this.store.spec()?.editSteps.length && !!this.rec.snapshot()?.record);
  readonly shownEditSteps = computed(() => (this.rec.snapshot() ? this.rec.session.shownEditSteps() : []));
  readonly editStepPosition = computed(() => Math.max(0, this.shownEditSteps().indexOf(this.rec.snapshot()?.editStep ?? 0)));
  readonly formFields = computed(() =>
    this.models().map((m): CfFieldDef => {
      const p = this.rec.session.picker(m);
      const session = this.rec.session;
      const base = m.dynamic && !m.dynamic.searchable ? { ...cfField(m), ...(m.optionsError ? { retry: () => session.retryOptions(m.key) } : {}) } : cfField(m);
      return p ? { ...base, picker: { ...p, choose: (o) => void session.choose(m.key, o), clear: () => void session.choose(m.key, null) } } : base;
    }),
  );

  /** What just happened to the open record ("Your changes have been saved."), shown in its sheet for a few seconds. */
  readonly notice = signal('');
  private noticeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    inject(DestroyRef).onDestroy(() => clearTimeout(this.noticeTimer));
    const saidMessage = computed(() => this.rec.snapshot()?.message ?? '');
    effect(() => {
      const message = saidMessage();
      untracked(() => {
        clearTimeout(this.noticeTimer);
        this.notice.set(message);
        if (message) this.noticeTimer = setTimeout(() => this.notice.set(''), 5000);
      });
    });
    // The snapshot is replaced on every keystroke in a form, so depend on the id and type through computeds;
    // those only notify when the value changes, which keeps the link from being re-fetched while editing.
    const openId = computed(() => this.rec.snapshot()?.record?.id);
    const openType = computed(() => this.store.spec()?.type.key);
    effect(() => {
      const id = openId();
      const type = openType();
      untracked(() => void this.loadPublicLink(type, id));
    });
    effect(() => {
      const done = this.rec.completed();
      if (!done) return;
      untracked(() => {
        if (done.created) {
          this.store.intents.closeCreate();
          void this.store.intents.controller.reload();
        } else if (done.open) void this.store.follow(done.open);
        else if (this.store.state()?.panel.kind !== 'view') this.store.intents.setPanel({ kind: 'view' });
      });
    });
  }

  /** The panel's ⋮: Share opens the share panel, Delete asks first. */
  chooseMenu(id: string): void {
    if (id === 'delete') {
      this.deleteError.set('');
      this.deleting.set(true);
    } else this.store.intents.setPanel({ kind: 'share' });
  }

  cancelDelete(): void {
    this.deleting.set(false);
  }

  /** Moves the open record to the recycle bin at the version being shown, then closes the panel and refreshes the list. */
  async confirmDelete(): Promise<void> {
    const record = this.rec.snapshot()?.record;
    if (!record) return;
    this.deleteBusy.set(true);
    this.deleteError.set('');
    try {
      await this.rec.delete(record);
      this.deleting.set(false);
      this.store.intents.close();
      await this.store.intents.controller.reload();
    } catch (e) {
      this.deleteError.set((e instanceof Error && e.message) || t('ui.common.somethingWentWrong'));
    } finally {
      this.deleteBusy.set(false);
    }
  }

  async revokePublicLink(): Promise<void> {
    const id = this.rec.snapshot()?.record?.id;
    const type = this.store.spec()?.type.key;
    if (!id || !type) return;
    await this.rec.revokePublicLink(type, id);
    this.publicLink.set(null);
  }

  private async loadPublicLink(type: string | undefined, id: string | undefined): Promise<void> {
    if (!type || !id) {
      this.publicLink.set(null);
      return;
    }
    try {
      const path = await this.rec.publicLink(type, id);
      if (this.rec.snapshot()?.record?.id === id) this.publicLink.set(path);
    } catch {
      if (this.rec.snapshot()?.record?.id === id) this.publicLink.set(null);
    }
  }

  setValues(values: FormValues): void {
    this.rec.session.setValues(values);
  }

  /** A footer action: actions with a form or a confirmation open in the panel, the others run at once. */
  start(action: RuntimeAction): void {
    if (actionNeedsPanel(action)) this.store.intents.setPanel({ kind: 'action', action: action.key });
    else void this.rec.session.act(action, []);
  }

  cancelAction(action: RuntimeAction): void {
    if (this.rec.snapshot()?.confirming && action.form?.fields.length) this.rec.session.backToForm();
    else this.store.intents.setPanel({ kind: 'view' });
  }

  selectItem(e: { section: string; item: string }): void {
    if (e.section === 'receipts') return this.store.printReceipt(e.item);
    const related = this.rec.snapshot()?.related.find((s) => relatedSectionId(s) === e.section);
    if (related) this.store.openList(related.recordType, { id: e.item });
  }

  createRelated(c: RelatedCreate): void {
    this.store.openList(c.recordType, { create: 'new', ...c.presets });
  }

  createBack(): void {
    const s = this.store.state()!;
    const before = this.shownSteps().filter((i) => i < s.createStep).at(-1);
    if (before === undefined) this.store.intents.closeCreate();
    else this.store.intents.setCreateStep(before);
  }

  editBack(): void {
    const at = this.rec.snapshot()?.editStep ?? 0;
    const before = this.shownEditSteps().filter((i) => i < at).at(-1);
    if (before === undefined) this.store.intents.setPanel({ kind: 'view' });
    else this.rec.session.goEditStep(before);
  }

  editNext(): void {
    const at = this.rec.snapshot()?.editStep ?? 0;
    const after = this.shownEditSteps().find((i) => i > at);
    if (after === undefined) void this.rec.session.saveEditSteps();
    else if (this.rec.session.check(this.models())) this.rec.session.goEditStep(after);
  }

  createNext(): void {
    const spec = this.store.spec()!;
    const s = this.store.state()!;
    const after = this.shownSteps().find((i) => i > s.createStep);
    if (spec.createSteps.length && after !== undefined) {
      if (this.rec.session.check(this.models())) this.store.intents.setCreateStep(after);
    } else void this.rec.session.create(this.models());
  }
}
