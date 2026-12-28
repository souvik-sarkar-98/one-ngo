import { NgTemplateOutlet } from '@angular/common';
import { Component, ElementRef, Injector, TemplateRef, afterNextRender, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { Btn } from '@onengo/web-kit';
import { t } from '../core/i18n/i18n';
import type { FormValues } from '../core/records/record/forms';
import { TranslatePipe } from '../services/i18n';
import { CfForm } from '../ui/cf-form';
import { publicControls, type PublicField } from './public-fields';
import { PUBLIC_STAGE_STYLES } from './public-look';
import { fieldsOfStage, stageForErrors, stageProblems, visibleStages, type PublicStage } from './public-stages';

const FIRST_FIELD = 'input:not([disabled]):not([readonly]):not([type="hidden"]), textarea:not([disabled]), [role="combobox"]:not([aria-disabled="true"])';

/**
 * A public form drawn one stage at a time: heading, step count, progress, Back and Next, and Submit or Save on the last stage.
 * Next checks only the stage in view. The host owns the values; a catalogue reference is drawn by the host through `reference`.
 */
@Component({
  selector: 'app-public-steps',
  imports: [Btn, CfForm, NgTemplateOutlet, TranslatePipe],
  styles: PUBLIC_STAGE_STYLES,
  template: `
    @if (stage(); as current) {
      <div class="pst">
        <div class="pst__head">
          <h2 class="pst__title">{{ current.label }}</h2>
          <span class="pst__count">{{ 'ui.records.stepProgress' | t: { step: position() + 1, count: stages().length } }}</span>
        </div>
        <div class="pst__track" role="progressbar" aria-valuemin="1" [attr.aria-valuemax]="stages().length" [attr.aria-valuenow]="position() + 1" [attr.aria-label]="current.label">
          <span class="pst__bar" [style.width.%]="((position() + 1) / stages().length) * 100"></span>
        </div>
        @for (field of references(); track field.key) {
          <ng-container [ngTemplateOutlet]="reference()" [ngTemplateOutletContext]="{ $implicit: field }" />
        }
        <cf-form [fields]="controls()" [values]="values()" [errors]="shown()" [idPrefix]="'pub-' + current.key" (valuesChange)="change($event)" />
        <div class="pst__actions">
          @if (position() > 0) {
            <button appBtn type="button" [disabled]="busy()" (click)="back()">{{ 'ui.common.back' | t }}</button>
          } @else if (mode() === 'edit') {
            <button appBtn type="button" [disabled]="busy()" (click)="cancelled.emit()">{{ 'ui.common.cancel' | t }}</button>
          }
          <button appBtn="primary" type="button" [disabled]="busy()" (click)="next()">
            {{ (last() ? (mode() === 'edit' ? 'ui.public.save' : 'ui.public.submit') : 'ui.common.next') | t }}
          </button>
        </div>
        <p class="pst__live" role="status" aria-live="polite">{{ announced() }}</p>
      </div>
    }
  `,
})
export class PublicSteps {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  readonly steps = input.required<PublicStage[]>();
  readonly fields = input.required<PublicField[]>();
  readonly values = input.required<FormValues>();
  readonly errors = input<Record<string, string>>({});
  readonly mode = input<'create' | 'edit'>('create');
  readonly busy = input(false);
  /** Draws a catalogue reference field, which the form cannot. */
  readonly reference = input<TemplateRef<{ $implicit: PublicField }> | null>(null);
  readonly valuesChange = output<FormValues>();
  readonly submitted = output<void>();
  readonly cancelled = output<void>();

  private readonly at = signal(0);
  private readonly local = signal<Record<string, string>>({});
  readonly announced = signal('');

  readonly stages = computed(() => visibleStages(this.steps(), this.values()));
  readonly position = computed(() => Math.min(this.at(), Math.max(0, this.stages().length - 1)));
  readonly stage = computed(() => this.stages()[this.position()] ?? null);
  readonly last = computed(() => this.position() >= this.stages().length - 1);
  readonly shown = computed(() => ({ ...this.errors(), ...this.local() }));
  private readonly listed = computed(() => (this.stage() ? fieldsOfStage(this.stage()!, this.fields()) : []));
  readonly references = computed(() => (this.reference() ? this.listed().filter((f) => f.referenceType) : []));
  readonly controls = computed(() => publicControls(this.listed()));

  constructor() {
    effect(() => {
      const index = stageForErrors(this.stages(), this.errors());
      if (index >= 0) untracked(() => this.go(index));
    });
  }

  change(values: FormValues): void {
    const before = this.values();
    this.local.update((problems) => Object.fromEntries(Object.entries(problems).filter(([key]) => JSON.stringify(values[key] ?? null) === JSON.stringify(before[key] ?? null))));
    this.valuesChange.emit(values);
  }

  back(): void {
    this.go(this.position() - 1);
  }

  next(): void {
    const current = this.stage();
    if (!current) return;
    const problems = stageProblems(current, this.fields(), this.values());
    this.local.set(problems);
    if (Object.keys(problems).length) {
      this.focus();
      return;
    }
    if (this.last()) this.submitted.emit();
    else this.go(this.position() + 1);
  }

  private go(index: number): void {
    const to = Math.max(0, Math.min(index, this.stages().length - 1));
    if (to === this.position()) return;
    this.at.set(to);
    this.announced.set(`${t('ui.records.stepProgress', { step: to + 1, count: this.stages().length })}: ${this.stages()[to]?.label ?? ''}`);
    this.focus();
  }

  private focus(): void {
    afterNextRender(() => this.host.nativeElement.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus() ?? this.host.nativeElement.querySelector<HTMLElement>(FIRST_FIELD)?.focus(), { injector: this.injector });
  }
}
