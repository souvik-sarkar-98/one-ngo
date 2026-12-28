/** One entry of a dropdown: what is stored and what people see. */
export interface ChoiceOption {
  value: string;
  label: string;
}

/** Most items a connector's answer or a feed may list before it is refused as absurd. */
export const MAX_ANSWER_ITEMS = 5000;
/** Most options returned to a form; with a search term and a searchable field the cap is lower. */
export const MAX_OPTIONS = 500;
export const MAX_SEARCH_OPTIONS = 50;

const scalarText = (v: unknown): string | undefined => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined);

/** The value at a dot-separated path of parsed JSON (own properties only), or undefined. */
export function pathValue(value: unknown, path: string): unknown {
  let node = value;
  for (const part of path.split('.')) {
    if (!node || typeof node !== 'object' || Array.isArray(node) || !Object.hasOwn(node, part)) return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return node;
}

/**
 * The `{value, label}` of each item of a list, read by dot paths. A missing or non-scalar value, an empty
 * value, a value longer than 200 characters or a duplicate value refuses the whole list.
 */
export function optionsOf(
  items: unknown,
  map: { value: string; label: string },
  read: (item: unknown, path: string) => unknown = pathValue,
): { options: ChoiceOption[] } | { error: string } {
  if (!Array.isArray(items)) return { error: 'the answer does not hold a list' };
  if (items.length > MAX_ANSWER_ITEMS) return { error: `the answer lists more than ${MAX_ANSWER_ITEMS} items` };
  const options: ChoiceOption[] = [];
  const seen = new Set<string>();
  for (const [i, item] of items.entries()) {
    const value = scalarText(read(item, map.value));
    const label = scalarText(read(item, map.label));
    if (value === undefined || value === '') return { error: `item ${i + 1} has no usable '${map.value}'` };
    if (label === undefined) return { error: `item ${i + 1} has no usable '${map.label}'` };
    if (value.length > 200) return { error: `item ${i + 1} has a value longer than 200 characters` };
    if (seen.has(value)) return { error: `the value '${value}' is listed twice` };
    seen.add(value);
    options.push({ value, label: label || value });
  }
  return { options };
}
