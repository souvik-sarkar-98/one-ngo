import { validationFailed, type FieldIssue } from '@onengo/kernel/errors';
import type { Tx } from '../../../domain/ports/transaction.js';
import type { SaveContext } from './context.js';
import { evalTest, sameFieldValue, scope } from './scope.js';

/**
 * A choice that is offered only while its `visibleWhen` holds cannot be held otherwise, judged against the
 * prepared data (so a value copied from another record counts). It is refused when the choice itself changed,
 * or when the record changed so that the choice it held stops being offered. A record that already held a choice
 * that was not offered stays editable.
 */
export async function choices(_tx: Tx, s: SaveContext): Promise<void> {
  const issues: FieldIssue[] = [];
  let judged: Record<string, unknown> | undefined;
  let before: Record<string, unknown> | undefined;
  for (const f of s.type.fields) {
    if (f.type !== 'choice' || s.hidden.has(f.key) || !f.choices?.some((c) => c.visibleWhen)) continue;
    const value = s.data[f.key];
    if (typeof value !== 'string') continue;
    const choice = f.choices.find((c) => c.value === value);
    if (!choice?.visibleWhen) continue;
    const where = `choice ${value} of field ${f.key}`;
    judged ??= scope(s.ctx, s.data, s.status, s.previous, s.previousStatus, s.move);
    if (evalTest(choice.visibleWhen, judged, where)) continue;
    before ??= scope(s.ctx, s.previous ?? {}, s.previousStatus, null);
    const changed = !sameFieldValue(s.previous?.[f.key], value);
    if (changed || evalTest(choice.visibleWhen, before, where)) issues.push({ path: `/${f.key}`, message: `cannot be ${choice.label} for this record` });
  }
  if (issues.length) throw validationFailed('Some fields are not valid.', issues);
}
