import type { FieldDef, RecordTypeDef } from '../../definitions/types.js';

/** One entry of a dynamic dropdown: what is stored and what people see. */
export interface ChoiceOptionItem {
  value: string;
  label: string;
}

/** The options of a field, or why they could not be loaded. */
export type ChoiceOptionsResult = { options: ChoiceOptionItem[] } | { unavailable: string };

/**
 * Where a choice field with `choicesLookup` gets its options: an http lookup connector or a data feed,
 * called with no transaction open. `live` skips the server's cache (a save checks against the source itself)
 * and returns every option, uncapped; otherwise the list is capped, and `q` narrows a searchable field by label.
 */
export interface ChoiceOptions {
  resolve(
    tenantId: string,
    type: RecordTypeDef,
    field: FieldDef,
    record: Record<string, unknown>,
    opts?: { q?: string; live?: boolean },
  ): Promise<ChoiceOptionsResult>;
}
