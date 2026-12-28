import type { FieldDef, RecordTypeDef } from '../../definitions/types.js';

/** Labels a locked-field reason can name: workflow states, and the record type a reference points at. */
export interface LockLabels {
  workflows: readonly { body: { states: readonly { key: string; label: string }[] } }[];
  typeOf(key: string): { label: string } | undefined;
}

/** Where a copied or followed field takes its value, and whether that value stays in step with the source. */
interface Source {
  /** The record it comes from, in lower case ("member", "donor"). */
  name: string;
  /** True when the value is kept equal to the source; false when it is copied once. */
  kept: boolean;
  /** True when the value is copied from a chosen record; false when the field follows another field. */
  copied: boolean;
}

const NOT_VALUE = /^record\.([A-Za-z0-9_]+)\s*!=\s*(['"])([^'"]*)\2$/;
const STATUS_IS = /^status\s*==\s*(['"])([^'"]*)\1$/;

/**
 * Why a field whose editableWhen is false cannot be changed, in one clause that starts with a
 * lowercase letter and does not end with a full stop. The caller puts it after "cannot be changed now:".
 */
export function whyNotEditable(field: FieldDef, type: RecordTypeDef, stored: Record<string, unknown>, labels: LockLabels): string {
  const expr = (field.editableWhen ?? '').trim();
  const source = sourceOf(field, type, labels.typeOf);
  if (expr === 'false') return source ? sourceClause(source) : 'it cannot be edited';

  const notValue = NOT_VALUE.exec(expr);
  if (notValue) {
    const key = notValue[1]!;
    const value = notValue[3]!;
    const named = choiceName(type, key, value);
    if (source && String(stored[key] ?? '') === value) return `this ${type.label.toLowerCase()} is ${article(named)} ${named}, so ${sourceClause(source)}`;
    return `it can only be changed while ${fieldLabel(type, key)} is not ${named}`;
  }

  const statusIs = STATUS_IS.exec(expr);
  if (statusIs) return `it can only be changed while the status is ${statusName(labels, statusIs[2]!)}`;

  const empty = /^isEmpty\(\s*record\.([A-Za-z0-9_]+)\s*\)$/.exec(expr);
  if (empty) return empty[1] === field.key ? 'it can only be set while it is empty' : `it can only be changed while ${fieldLabel(type, empty[1]!)} is empty`;

  const blank = /^record\.([A-Za-z0-9_]+)\s*==\s*null$/.exec(expr);
  if (blank) return blank[1] === field.key ? 'it can only be set while it is empty' : `it can only be changed while ${fieldLabel(type, blank[1]!)} is empty`;

  const notTrue = /^record\.([A-Za-z0-9_]+)\s*!=\s*true$/.exec(expr);
  if (notTrue) return `it cannot be changed while ${fieldLabel(type, notTrue[1]!)} is set`;

  const onlyUser = /^record\.([A-Za-z0-9_]+)\s*==\s*user\.id$/.exec(expr);
  if (onlyUser) return `only the person named in ${fieldLabel(type, onlyUser[1]!)} can change it`;

  return source ? sourceClause(source) : 'the record is not in a state where it can be changed';
}

function sourceOf(field: FieldDef, type: RecordTypeDef, typeOf: LockLabels['typeOf']): Source | null {
  if (field.copyFrom) {
    const ref = type.fields.find((f) => f.key === field.copyFrom!.reference);
    const label = ref?.referenceType ? typeOf(ref.referenceType)?.label : undefined;
    return { name: (label ?? ref?.label ?? field.copyFrom.reference).toLowerCase(), kept: !!field.copyFrom.autoSync, copied: true };
  }
  if (field.follow) {
    const via = type.fields.find((f) => f.key === field.follow!.via);
    const label = via?.type === 'person' ? 'person' : via?.referenceType ? typeOf(via.referenceType)?.label : undefined;
    return { name: (label ?? via?.label ?? field.follow.via).toLowerCase(), kept: true, copied: false };
  }
  return null;
}

function sourceClause(source: Source): string {
  if (source.copied && source.kept) return `it is kept in step with the ${source.name}. Change it on the ${source.name}`;
  if (source.copied) return `it is filled from the ${source.name} and cannot be typed here`;
  return `it is kept equal to the ${source.name} and cannot be typed here`;
}

function fieldLabel(type: RecordTypeDef, key: string): string {
  return type.fields.find((f) => f.key === key)?.label ?? key;
}

function choiceName(type: RecordTypeDef, key: string, value: string): string {
  return type.fields.find((f) => f.key === key)?.choices?.find((c) => c.value === value)?.label ?? value;
}

function statusName(labels: LockLabels, key: string): string {
  for (const w of labels.workflows) {
    const state = w.body.states.find((s) => s.key === key);
    if (state) return state.label;
  }
  return key.charAt(0).toUpperCase() + key.slice(1);
}

function article(word: string): string {
  return /^[aeiou]/i.test(word) ? 'an' : 'a';
}
