import { compileExpression } from '../../server';
import { issuesByField } from '../../fields/fields';
import { asSignature, fileIds, isSigned, isUploading, type SignatureValue, type UploadTarget } from '../../fields/files';
import { t } from '../../i18n/i18n';
import { fromLocationDraft, locationProblems, toLocationDraft, type LocationDraft } from '../../fields/location';
import type { FieldDef, FieldType, FileKind } from '../../models';

/** Whatever has fields to fill in: a record type, or a configured action's small form. */
export interface FieldSet {
  /** Set for record types; file uploads name it so the server applies the field's limits. */
  key?: string;
  fields: FieldDef[];
  /** Record types: fields a lookup's answer fills are shown, not typed. */
  lookups?: { connector: string; map: Record<string, string> }[];
}

export interface Viewer {
  id: string;
  roles: string[];
}

/**
 * A value as a form holds it: text, a flag, a list (multiple choice, file ids),
 * a location being typed, or a signature (saved, or drawn and not yet uploaded).
 */
export type FormValue = string | boolean | string[] | null | LocationDraft | SignatureValue;
export type FormValues = Record<string, FormValue>;

/** A form field, independent of how any screen draws it. */
export interface FieldModel {
  key: string;
  label: string;
  kind: FieldType;
  required: boolean;
  readOnly: boolean;
  /** Calculated or rolled up: the server keeps the value. */
  calculated: boolean;
  options: { value: string; label: string }[];
  help?: string;
  /** Grey example text shown while the field is empty. */
  placeholder?: string;
  min?: number;
  max?: number;
  maxLength?: number;
  /** The record type a reference field chooses from. */
  referenceType?: string;
  pattern?: string;
  patternMessage?: string;
  /** File fields. */
  multiple?: boolean;
  accept?: FileKind[];
  maxSizeMb?: number;
  /** File and signature fields: where uploads go. */
  upload?: UploadTarget;
  /** Location fields: false when coordinates may not be typed. */
  typedCoordinates?: false;
  /** Signature fields: the signer's name is asked for. */
  typedName?: true;
  /** Person fields that look people up by email: where Add a person opens, with the email and name filled in. */
  addPersonHref?: string;
  /** Choice fields whose options are looked up on the server: whether typing searches, and the record fields a change of reloads them. */
  dynamic?: { searchable: boolean; inputs: string[] };
  /** Dynamic options are being fetched. */
  loading?: boolean;
  /** Why the options could not be fetched. */
  optionsError?: string;
}

/** What a form holds of one dynamic field's options: being fetched, the list, or why there is none. */
export interface OptionState {
  loading: boolean;
  options: { value: string; label: string }[];
  error?: string;
}

/** The record fields whose change reloads a dynamic field's options: a connector's inputs, or the record fields a feed's filters read. */
export function lookupInputs(f: Pick<FieldDef, 'choicesLookup'>): string[] {
  const l = f.choicesLookup;
  if (!l) return [];
  return [...new Set(l.source === 'connector' ? l.inputs : Object.values(l.filters ?? {}))];
}

/**
 * Where Add a person opens for a person field that looks people up by an email
 * field, with that email and the record's name filled in. Nothing is created
 * until the person is added there.
 */
export function addPersonHref(f: Pick<FieldDef, 'type' | 'emailFrom'>, record: Record<string, unknown>): string | undefined {
  if (f.type !== 'person' || !f.emailFrom) return undefined;
  const text = (key: string) => {
    const v = record[key];
    return typeof v === 'string' ? v.trim() : '';
  };
  const query = new URLSearchParams({ add: '' });
  const email = text(f.emailFrom);
  const name = text('name');
  if (email) query.set('email', email);
  if (name) query.set('name', name);
  return `/admin/people?${query.toString()}`;
}

/** Calculated and rollup fields are kept by the server and never sent. */
export const isComputed = (f: Pick<FieldDef, 'calculated' | 'rollup'>) => !!f.calculated || !!f.rollup;

/** Evaluates a field condition with the same expression language the server uses. */
export function conditionHolds(source: string | undefined, record: Record<string, unknown>, status: string | null, viewer: Viewer): boolean {
  if (!source) return true;
  try {
    return compileExpression(source).test({ record, status, previous: {}, previousStatus: null, user: viewer });
  } catch {
    return true;
  }
}

/**
 * The keys a workflow step's form offers: the fields the step requires, then
 * the fields the state it moves to reveals and lets the person fill, so a
 * value that only belongs to the new state can be entered as the step runs.
 */
export function stepKeys(
  type: FieldSet,
  step: { to: string; requiredFields?: string[] },
  record: Record<string, unknown>,
  status: string | null,
  viewer: Viewer,
): string[] {
  const required = step.requiredFields ?? [];
  const revealed = type.fields.filter(
    (f) =>
      !required.includes(f.key) &&
      !isComputed(f) &&
      f.visibleWhen &&
      !conditionHolds(f.visibleWhen, record, status, viewer) &&
      conditionHolds(f.visibleWhen, record, step.to, viewer) &&
      conditionHolds(f.editableWhen, record, step.to, viewer),
  );
  return [...required, ...revealed.map((f) => f.key)];
}

export interface FieldOptions {
  /** Show calculated fields (read-only) as well. */
  calculated?: boolean;
  /** Nothing can be changed, e.g. the record is locked or the person may not edit. */
  readOnly?: boolean;
  /** The status the record is in before this save. A conditional requirement is asked only on the move that makes it hold. */
  from?: string | null;
  /** Fetched options of fields that look them up, by field key. A field with none yet shows only the value it holds. */
  dynamic?: Record<string, OptionState>;
}

/**
 * The fields of a form for the given keys. Fields whose visibleWhen is false
 * for the record are left out; fields whose editableWhen is false are
 * read-only. The server applies the same rules on save.
 */
export function fieldModels(
  type: FieldSet,
  keys: string[],
  record: Record<string, unknown>,
  status: string | null,
  viewer: Viewer,
  opts: FieldOptions = {},
): FieldModel[] {
  const out: FieldModel[] = [];
  const filledBy = new Map((type.lookups ?? []).flatMap((l) => Object.keys(l.map).map((field) => [field, l.connector] as const)));
  for (const key of keys) {
    const f = type.fields.find((x) => x.key === key);
    if (!f || (isComputed(f) && !opts.calculated) || !conditionHolds(f.visibleWhen, record, status, viewer)) continue;
    const connector = filledBy.get(f.key);
    const base = model(f, !!opts.readOnly || isComputed(f) || !!f.follow || connector !== undefined || !conditionHolds(f.editableWhen, record, status, viewer), type.key, offered(f, record, status, viewer, opts.dynamic?.[f.key]));
    const m0 = base.required || isComputed(f) || !requiredNow(f, record, status, opts.from ?? null, viewer) ? base : { ...base, required: true };
    const m = f.choicesLookup ? { ...m0, dynamic: { searchable: !!f.choicesLookup.searchable, inputs: lookupInputs(f) }, ...dynamicState(opts.dynamic?.[f.key]) } : m0;
    const href = m.readOnly ? undefined : addPersonHref(f, record);
    const shown = href ? { ...m, addPersonHref: href } : m;
    out.push(connector === undefined ? shown : { ...shown, help: [f.help, t('ui.records.lookupFilled', { connector })].filter(Boolean).join(' ') });
  }
  return out;
}

/**
 * Required on this move: the condition holds for the status being moved to but not for the status the record
 * is in, so a field that is required only once paid is asked on marking paid, and not when a paid record is edited.
 */
function requiredNow(f: FieldDef, record: Record<string, unknown>, status: string | null, from: string | null, viewer: Viewer): boolean {
  return !!f.requiredWhen && conditionHolds(f.requiredWhen, record, status, viewer) && !conditionHolds(f.requiredWhen, record, from, viewer);
}

function dynamicState(s: OptionState | undefined): Pick<FieldModel, 'loading' | 'optionsError'> {
  return { ...(s?.loading ? { loading: true } : {}), ...(s?.error && !s.loading ? { optionsError: s.error } : {}) };
}

/** The options a choice field offers for the record: those without a condition, or whose condition holds. The option the record holds stays, so it never shows blank. */
function offered(f: FieldDef, record: Record<string, unknown>, status: string | null, viewer: Viewer, state?: OptionState): { value: string; label: string }[] {
  const held = record[f.key];
  if (f.choicesLookup) {
    const fetched = state?.options ?? [];
    return typeof held === 'string' && held && !fetched.some((o) => o.value === held) ? [...fetched, { value: held, label: held }] : fetched;
  }
  return (f.choices ?? [])
    .filter((c) => !c.visibleWhen || c.value === held || conditionHolds(c.visibleWhen, record, status, viewer))
    .map(({ value, label }) => ({ value, label }));
}

function model(f: FieldDef, readOnly: boolean, typeKey?: string, options?: { value: string; label: string }[]): FieldModel {
  const computed = isComputed(f);
  return {
    key: f.key,
    label: f.label,
    kind: f.type,
    required: !!f.required && !computed,
    readOnly,
    calculated: computed,
    options: options ?? f.choices ?? [],
    help: f.help,
    ...(f.placeholder ? { placeholder: f.placeholder } : {}),
    min: f.min,
    max: f.max,
    maxLength: f.maxLength,
    referenceType: f.referenceType,
    ...(f.pattern ? { pattern: f.pattern, patternMessage: f.patternMessage } : {}),
    ...(f.type === 'file' ? { multiple: !!f.multiple, accept: f.accept, maxSizeMb: f.maxSizeMb } : {}),
    ...((f.type === 'file' || f.type === 'signature') && typeKey ? { upload: { type: typeKey, field: f.key } } : {}),
    ...(f.type === 'location' && f.typedCoordinates === false ? { typedCoordinates: false as const } : {}),
    ...(f.type === 'signature' && f.typedName ? { typedName: true as const } : {}),
  };
}

/** A stored person as `{ id, name }`, or the user id itself. */
export function personId(v: unknown): unknown {
  return v && typeof v === 'object' && 'id' in v && 'name' in v ? v.id : v;
}

/**
 * A stored value as a form holds it: booleans stay booleans, multiple choice
 * and files become lists, locations and signatures keep their shape, people
 * become their id, and everything else becomes text ('' when empty).
 */
export function toFormValue(f: FieldDef, v: unknown): FormValue {
  switch (f.type) {
    case 'boolean':
      return v === true;
    case 'person':
      v = personId(v);
      return v === undefined || v === null ? '' : String(v);
    case 'multiChoice':
    case 'file':
      return fileIds(v);
    case 'location':
      return toLocationDraft(v);
    case 'signature':
      return asSignature(v);
    default:
      return v === undefined || v === null ? '' : String(v);
  }
}

/** What a list, location or signature form value sends; undefined leaves the field out (a drawing not yet uploaded). */
function fromStructured(f: FieldDef, v: FormValue): unknown {
  if (f.type === 'multiChoice') return Array.isArray(v) && v.length ? v : null;
  if (f.type === 'file') {
    const ids = Array.isArray(v) ? v.filter((id) => !isUploading(id)) : [];
    return f.multiple ? (ids.length ? ids : null) : (ids[0] ?? null);
  }
  if (f.type === 'location') return v && typeof v === 'object' && !Array.isArray(v) ? fromLocationDraft({ lat: '', lng: '', accuracy: '', label: '', ...(v as Partial<LocationDraft>) }) : null;
  const s = asSignature(v);
  if (!s) return null;
  if (isSigned(s)) return { file: s.file, signedAt: s.signedAt, signedBy: s.signedBy };
  if (!s.file) return undefined;
  return s.signedBy?.trim() ? { file: s.file, signedBy: s.signedBy.trim() } : { file: s.file };
}

const STRUCTURED = new Set<FieldType>(['multiChoice', 'file', 'location', 'signature']);

export function toFormValues(type: FieldSet, data: Record<string, unknown>): FormValues {
  const out: FormValues = {};
  for (const f of type.fields) out[f.key] = toFormValue(f, data[f.key]);
  return out;
}

/** The values a new record's form starts with: empty, except boolean fields that start ticked or unticked. */
export function newRecordValues(type: FieldSet): FormValues {
  const start: Record<string, unknown> = {};
  for (const f of type.fields) if (f.type === 'boolean' && f.defaultValue !== undefined) start[f.key] = f.defaultValue;
  return toFormValues(type, start);
}

/** Turns form values into API data: blanks become null, numbers become numbers. */
export function fromFormValues(type: FieldSet, values: FormValues, keys?: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of type.fields) {
    if (isComputed(f) || f.follow || !(f.key in values) || (keys && !keys.includes(f.key))) continue;
    const v = values[f.key];
    if (STRUCTURED.has(f.type)) {
      const sent = fromStructured(f, v ?? null);
      if (sent !== undefined) out[f.key] = sent;
    } else if (f.type === 'boolean') out[f.key] = v === true;
    else if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) out[f.key] = null;
    else if ((f.type === 'number' || f.type === 'money') && typeof v === 'string') {
      const n = Number(v.trim());
      out[f.key] = Number.isFinite(n) ? n : v.trim();
    } else if (typeof v === 'string') out[f.key] = v.trim();
    else out[f.key] = v;
  }
  return out;
}

/** The record the values describe, with followed fields included (they are not sent, but suggestions may read them). */
function recordOf(type: FieldSet, values: FormValues): Record<string, unknown> {
  const out = fromFormValues(type, values);
  for (const f of type.fields) {
    const v = values[f.key];
    if (f.follow && typeof v === 'string' && v) out[f.key] = v;
  }
  return out;
}

/** A suggestion as text, the way the server writes it; blank when the expression gives nothing or cannot be read here. */
function suggestion(source: string, record: Record<string, unknown>, viewer: Viewer): string {
  try {
    const v = compileExpression(source).evaluate({ record, status: null, previous: {}, previousStatus: null, user: viewer });
    return v === null || v === undefined ? '' : String(v);
  } catch {
    return '';
  }
}

/**
 * The form values after a change, with each field that has a `defaultFrom` suggestion brought up to date the way the
 * server does it: when the fields it reads changed, and the field is blank or still holds the previous suggestion.
 * A value the person typed is kept.
 */
export function withDefaults(type: FieldSet, before: FormValues, after: FormValues, viewer: Viewer): FormValues {
  const targets = type.fields.filter((f) => f.defaultFrom);
  if (!targets.length) return after;
  const now = recordOf(type, after);
  const was = recordOf(type, before);
  const out: FormValues = { ...after };
  for (const f of targets) {
    const next = suggestion(f.defaultFrom!, now, viewer);
    const old = suggestion(f.defaultFrom!, was, viewer);
    if (next === old) continue;
    const current = out[f.key];
    const blank = current === undefined || current === null || (typeof current === 'string' && current.trim() === '');
    if (!blank && current !== old) continue;
    out[f.key] = next;
  }
  return out;
}

/** Only values that differ from the stored record. */
export function changedOnly(record: Record<string, unknown>, data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    const before = (typeof v === 'string' ? personId(record[k]) : record[k]) ?? null;
    if (JSON.stringify(before) !== JSON.stringify(v ?? null) && !(before === null && v === false)) out[k] = v;
  }
  return out;
}

function isEmpty(f: FieldModel, v: FormValue | undefined): boolean {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return true;
  if (Array.isArray(v)) return !v.length;
  if (f.kind === 'location' && typeof v === 'object') return !(v as LocationDraft).lat?.trim() || !(v as LocationDraft).lng?.trim();
  if (f.kind === 'signature') return !asSignature(v);
  return false;
}

/** Required fields that are empty. */
export function missingRequired(fields: FieldModel[], values: FormValues): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of fields) {
    if (!f.required || f.readOnly || f.kind === 'boolean') continue;
    if (isEmpty(f, values[f.key])) out[f.key] = t('ui.records.required', { field: f.label });
  }
  return out;
}

/** The same shapes the server accepts, loosely, so a valid value is never refused here; the server checks again on save. */
const EMAIL = /^[^\s@]+@[^\s@]+$/;
const PHONE = /^\+?[0-9 ()-]{6,20}$/;

function matches(pattern: string, value: string): boolean {
  try {
    return new RegExp(`^(?:${pattern})$`, 'u').test(value);
  } catch {
    return true;
  }
}

/**
 * Everything the form can tell before saving: required fields, format rules,
 * typed coordinates out of range, and files still uploading. The server checks
 * the same rules (and unique values) again on save.
 */
export function formProblems(fields: FieldModel[], values: FormValues): Record<string, string> {
  const out = missingRequired(fields, values);
  for (const f of fields) {
    if (f.readOnly || out[f.key]) continue;
    const v = values[f.key];
    if (f.kind === 'email' && typeof v === 'string' && v.trim() && !EMAIL.test(v.trim())) out[f.key] = t('ui.fields.emailInvalid');
    else if (f.kind === 'phone' && typeof v === 'string' && v.trim() && !PHONE.test(v.trim())) out[f.key] = t('ui.fields.phoneInvalid');
    else if (f.pattern && typeof v === 'string' && v.trim() && !matches(f.pattern, v.trim())) out[f.key] = f.patternMessage || t('ui.fields.patternMismatch');
    else if (f.kind === 'file' && Array.isArray(v) && v.some(isUploading)) out[f.key] = t('ui.fields.files.waitForUploads');
    else if (f.kind === 'location' && v && typeof v === 'object' && !Array.isArray(v)) {
      const p = locationProblems({ lat: '', lng: '', accuracy: '', label: '', ...(v as Partial<LocationDraft>) });
      if (p.lat || p.lng) out[f.key] = (p.lat ?? p.lng)!;
    }
  }
  return out;
}

const sentence = (m: string): string => {
  const s = m.charAt(0).toUpperCase() + m.slice(1);
  return /[.!?]$/.test(s) ? s : `${s}.`;
};

/**
 * A server issue as the message under its field. The server often sends a
 * fragment ("is required", "must be text"); this puts the field's name in
 * front so the message reads as a complete sentence on its own.
 */
export function friendlyIssue(label: string, message: string): string {
  const m = message.trim();
  if (!m || !label) return m;
  if (m.toLowerCase().includes(label.toLowerCase())) return sentence(m);
  if (/^required\.?$/i.test(m)) return t('ui.records.required', { field: label });
  if (/^(is|are|must|should|cannot|can't|needs?|has|have)\b/i.test(m)) return sentence(`${label} ${m}`);
  // A short bare remark such as "Too small" says nothing alone: "Amount: too small."
  if (!/[.!?]$/.test(m) && m.split(/\s+/).length <= 4) return `${label}: ${m.charAt(0).toLowerCase()}${m.slice(1)}.`;
  return sentence(m);
}

/** Server issues split into per-field messages and the rest; `labels` (field key to name) completes the field messages. */
export function splitIssues(
  message: string,
  issues: { path: string; message: string }[],
  labels?: Record<string, string>,
): { fields: Record<string, string>; general: string[] } {
  const fields = issuesByField(issues);
  if (labels) for (const key of Object.keys(fields)) if (labels[key]) fields[key] = friendlyIssue(labels[key]!, fields[key]!);
  const general = issues
    .filter((i) => !fields[i.path.replace(/^\//, '')] || i.path === '/')
    .map((i) => i.message)
    .filter((m) => m !== message);
  return { fields, general };
}
