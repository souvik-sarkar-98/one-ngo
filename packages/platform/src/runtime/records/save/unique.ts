import { validationFailed, type FieldIssue } from '@onengo/kernel/errors';
import type { Tx } from '../../../domain/ports/transaction.js';
import { isStoredEncrypted } from '../../definitions/field-permissions.js';
import type { FieldDef, RecordTypeDef } from '../../definitions/types.js';
import { matchesPattern } from '../../definitions/field-pattern.js';
import type { RecordQueries } from '../ports/record-query.js';
import type { RecordStore } from '../ports/record-store.js';
import { uniqueValueQuery } from '../query.js';
import { comparedForm, type SensitiveFields } from '../sensitive.js';
import type { SaveContext } from './context.js';
import { sameFieldValue } from './scope.js';

/** Where a unique value is looked up: keyed hashes in the record store, plain values through record queries. */
export interface UniqueLookup {
  store: RecordStore;
  queries: RecordQueries;
  sensitive: SensitiveFields;
}

export async function unique(tx: Tx, s: SaveContext): Promise<void> {
  const issues = await s.services.checkUniqueAndPatterns(tx, s.type, s.data, s.previous, s.current?.id ?? null);
  if (issues.length) throw validationFailed('Some fields are not valid.', issues);
}

/**
 * Unique values, format rules and money account choices, checked only when a
 * value changes so records saved before a rule was added stay editable.
 */
export async function uniqueAndPatternIssues(
  lookup: UniqueLookup,
  tx: Tx,
  type: RecordTypeDef,
  data: Record<string, unknown>,
  previous: Record<string, unknown> | null,
  recordId: string | null,
): Promise<FieldIssue[]> {
  const issues: FieldIssue[] = [];
  let accounts: Set<string> | undefined;
  for (const f of type.fields) {
    const v = data[f.key];
    if (!changed(f, data, previous)) continue;
    if (f.choicesFrom === 'moneyAccounts') {
      // The list of real accounts changes as accounts open and close, so the value is checked here, in the saving transaction.
      accounts ??= await lookup.store.moneyAccountCodes(tx);
      if (typeof v !== 'string' || !accounts.has(v)) issues.push({ path: `/${f.key}`, message: 'is not one of the organisation’s active money accounts' });
      continue;
    }
    if (f.pattern && typeof v === 'string' && !matchesPattern(f.pattern, v)) {
      issues.push({ path: `/${f.key}`, message: f.patternMessage ?? 'is not in the expected format' });
      continue;
    }
    if (!f.unique) continue;
    const dup = await uniqueHolder(lookup, tx, type, f, String(v), recordId);
    if (dup) issues.push(uniqueIssue(type, f));
  }
  return issues;
}

/**
 * The unique values the just-written record took that another record also
 * holds. Two saves of one value can both pass the check before either
 * writes, and no managed index is unique (one organisation's unique field
 * must not bind another's records), so each save checks again after its
 * write while holding a lock per value until it commits: whichever save
 * takes the lock second sees the first one's record.
 */
export async function heldUniqueIssues(
  lookup: UniqueLookup,
  tx: Tx,
  type: RecordTypeDef,
  data: Record<string, unknown>,
  previous: Record<string, unknown> | null,
  recordId: string,
): Promise<FieldIssue[]> {
  const fields = type.fields.filter((f) => f.unique && changed(f, data, previous));
  await lockUniqueValues(lookup, tx, type, fields, data);
  const issues: FieldIssue[] = [];
  for (const f of fields) {
    if (await uniqueHolder(lookup, tx, type, f, String(data[f.key]), recordId)) issues.push(uniqueIssue(type, f));
  }
  return issues;
}

const changed = (f: FieldDef, data: Record<string, unknown>, previous: Record<string, unknown> | null) => {
  const v = data[f.key];
  return !(v === undefined || v === null || v === '' || (previous && sameFieldValue(previous[f.key], v)));
};

const uniqueIssue = (type: RecordTypeDef, f: FieldDef): FieldIssue => ({ path: `/${f.key}`, message: `Another ${type.label.toLowerCase()} already has this ${f.label}.` });

/** Makes another save of any of these fields' values wait until this transaction ends. */
export async function lockUniqueValues(lookup: UniqueLookup, tx: Tx, type: RecordTypeDef, fields: FieldDef[], data: Record<string, unknown>): Promise<void> {
  if (!fields.length) return;
  await lookup.store.lockUniqueValues(tx, type.key, fields.map((f) => `${f.key}:${comparedForm(f, data[f.key])}`));
}

/**
 * The record of the type, other than `exceptId`, holding `value` in unique
 * field `f`, whoever can see it. Encrypted values are found by their keyed
 * hash; encrypted text fields also match values still stored in plain text,
 * from before the field was encrypted.
 */
export async function uniqueHolder(
  { store, queries, sensitive }: UniqueLookup,
  tx: Tx,
  type: RecordTypeDef,
  f: FieldDef,
  value: string,
  exceptId: string | null,
): Promise<string | undefined> {
  if (isStoredEncrypted(f)) {
    const [hit] = await store.idsByHash(tx, type.key, f.key, sensitive.lookups(type, f, value), exceptId, 1);
    if (hit || f.type === 'number') return hit;
  }
  const [dup] = await queries.ids(tx, uniqueValueQuery(type.key, f, value, exceptId));
  return dup;
}
