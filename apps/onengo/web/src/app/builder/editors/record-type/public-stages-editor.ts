import { Component, computed, inject, signal } from '@angular/core';
import { addStage, moveStage, placeField, publicEntryField, publicStages, removeStage, renameStage, setStageWhen, stagesProblems } from '../../../core/builder/ops/record-type';
import { Btn } from '@onengo/web-kit';
import { TranslatePipe } from '../../../services/i18n';
import { RecordTypeStore } from './record-type-store';

/** The stages of a record type's public form: add, rename, order and remove stages, and put each public field on one. */
@Component({
  selector: 'app-public-stages-editor',
  imports: [Btn, TranslatePipe],
  template: `
    <h4 class="rt-heading">{{ 'ui.builder.recordType.stages' | t }}</h4>
    <p class="help">{{ 'ui.builder.recordType.stagesHint' | t }}</p>
    @for (stage of stages(); track stage.key; let i = $index; let first = $first; let last = $last) {
      <fieldset class="field">
        <legend>{{ 'ui.builder.recordType.stageN' | t: { n: i + 1 } }}</legend>
        <input [id]="'stage-label-' + stage.key" [value]="stage.label" [attr.aria-label]="'ui.builder.recordType.stageName' | t" (input)="rename(stage.key, text($event))" />
        <button type="button" appBtn [disabled]="first" [attr.aria-label]="'ui.builder.recordType.stageUp' | t" (click)="move(stage.key, -1)">↑</button>
        <button type="button" appBtn [disabled]="last" [attr.aria-label]="'ui.builder.recordType.stageDown' | t" (click)="move(stage.key, 1)">↓</button>
        <button type="button" appBtn (click)="remove(stage.key)">{{ 'ui.builder.recordType.stageRemove' | t }}</button>
        <input [id]="'stage-when-' + stage.key" class="rt-code" [value]="stage.visibleWhen ?? ''" [placeholder]="'ui.builder.recordType.stageWhen' | t" [attr.aria-label]="'ui.builder.recordType.stageWhen' | t" (change)="when(stage.key, text($event))" />
        @for (key of stage.fields; track key) {
          <label class="rt-switch">
            {{ labelOf(key) }}
            <select [attr.aria-label]="labelOf(key)" (change)="place(key, text($event))">
              <option value="">{{ 'ui.builder.recordType.notOnStage' | t }}</option>
              @for (s of stages(); track s.key) { <option [value]="s.key" [selected]="s.key === stage.key">{{ s.label }}</option> }
            </select>
          </label>
        }
      </fieldset>
    }
    @if (stages().length) {
      <fieldset class="field">
        <legend>{{ 'ui.builder.recordType.notOnStage' | t }}</legend>
        @for (f of pool(); track f.key) {
          <label class="rt-switch">
            {{ f.label || f.key }}
            <select [attr.aria-label]="f.label || f.key" (change)="place(f.key, text($event))">
              <option value="" selected>{{ 'ui.builder.recordType.notOnStage' | t }}</option>
              @for (s of stages(); track s.key) { <option [value]="s.key">{{ s.label }}</option> }
            </select>
          </label>
        }
      </fieldset>
    }
    @for (p of problems(); track p) {
      <div class="error" role="alert">{{ p }}</div>
    }
    <div class="field">
      <label for="stage-new">{{ 'ui.builder.recordType.stageAdd' | t }}</label>
      <input id="stage-new" [value]="draft()" (input)="draft.set(text($event))" (keydown.enter)="add()" />
      <button type="button" appBtn [disabled]="!draft().trim()" (click)="add()">{{ 'ui.builder.recordType.stageAdd' | t }}</button>
    </div>
    @if (blocked().length) {
      <p class="help">{{ 'ui.builder.recordType.cannotBePublic' | t }}: {{ blocked().join(', ') }}</p>
    }
  `,
})
export class PublicStagesEditor {
  private readonly store = inject(RecordTypeStore);
  readonly draft = signal('');
  readonly stages = computed(() => {
    const b = this.store.body();
    return b ? publicStages(b) : [];
  });
  /** Fields a visitor may fill in that are on no stage. */
  readonly pool = computed(() => {
    const placed = new Set(this.stages().flatMap((s) => s.fields));
    return (this.store.body()?.fields ?? []).filter((f) => publicEntryField(f) && !placed.has(f.key));
  });
  readonly blocked = computed(() => (this.store.body()?.fields ?? []).filter((f) => !publicEntryField(f)).map((f) => f.label || f.key));
  readonly problems = computed(() => {
    const b = this.store.body();
    return b ? stagesProblems(b) : [];
  });

  text(e: Event): string {
    return (e.target as HTMLInputElement).value;
  }

  labelOf(key: string): string {
    const f = this.store.body()?.fields.find((field) => field.key === key);
    return f?.label || key;
  }

  add(): void {
    const label = this.draft().trim();
    if (!label) return;
    this.store.edit((b) => addStage(b, label));
    this.draft.set('');
  }

  rename(key: string, label: string): void {
    this.store.edit((b) => renameStage(b, key, label));
  }

  remove(key: string): void {
    this.store.edit((b) => removeStage(b, key));
  }

  move(key: string, by: -1 | 1): void {
    this.store.edit((b) => moveStage(b, key, by));
  }

  place(field: string, stage: string): void {
    this.store.edit((b) => placeField(b, field, stage || null));
  }

  when(key: string, expression: string): void {
    this.store.edit((b) => setStageWhen(b, key, expression));
  }
}
