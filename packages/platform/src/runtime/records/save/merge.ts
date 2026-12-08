import { normaliseData } from '../validator.js';
import type { Tx } from '../../../domain/ports/transaction.js';
import type { SaveContext } from './context.js';

/**
 * The stored data with the patch laid over it. A value stored under a field the
 * record type no longer has (the type was changed after the record was saved) is
 * left out, so it does not make every later save fail as "not a field of this
 * record". The patch itself is checked against the type before this stage runs.
 */
export async function merge(_tx: Tx, s: SaveContext): Promise<void> {
  const known = new Set(s.type.fields.map((f) => f.key));
  const kept = Object.fromEntries(Object.entries(s.previous ?? {}).filter(([k]) => known.has(k)));
  s.data = normaliseData({ ...kept, ...s.patch });
}
