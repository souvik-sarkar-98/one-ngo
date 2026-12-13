import { compileExpression } from '../core/server';
import { formProblems, type FieldModel, type FormValues } from '../core/records/record/forms';
import type { FieldType } from '../core/models';
import type { PublicField } from './public-fields';

/** One stage of a public form, as the public API sends it. */
export interface PublicStage {
  key: string;
  label: string;
  fields: string[];
  visibleWhen?: string;
}

function holds(source: string | undefined, values: FormValues): boolean {
  if (!source) return true;
  try {
    return compileExpression(source).test({ record: values, status: null, previous: {}, previousStatus: null, user: { id: 'public', roles: [] } });
  } catch {
    return true;
  }
}

/** The stages to go through for what has been filled in so far; a stage whose `visibleWhen` is false is left out. */
export function visibleStages(steps: readonly PublicStage[], values: FormValues): PublicStage[] {
  return steps.filter((s) => holds(s.visibleWhen, values));
}

/** What is wrong with the fields of one stage: required fields left empty and values in the wrong shape. Keyed by field. */
export function stageProblems(stage: PublicStage, fields: readonly PublicField[], values: FormValues): Record<string, string> {
  const models = stage.fields.flatMap((key) => {
    const f = fields.find((field) => field.key === key);
    if (!f) return [];
    const model: FieldModel = { key: f.key, label: f.label, kind: f.type as FieldType, required: f.required, readOnly: false, calculated: false, options: [] };
    return [model];
  });
  return formProblems(models, values);
}

/** The index in `stages` of the first stage holding a field with a message, or -1. */
export function stageForErrors(stages: readonly PublicStage[], errors: Record<string, string>): number {
  return stages.findIndex((s) => s.fields.some((key) => errors[key]));
}

/** The stage's fields in the order it lists them. */
export function fieldsOfStage(stage: PublicStage, fields: readonly PublicField[]): PublicField[] {
  return stage.fields.flatMap((key) => fields.filter((f) => f.key === key));
}
