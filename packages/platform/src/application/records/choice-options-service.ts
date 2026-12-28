import { PlatformError } from '@onengo/kernel/errors';
import type { ConnectorCalls } from '../connectors/connector-service.js';
import type { DataFeedService } from '../actions/data-feed.js';
import { MAX_OPTIONS, MAX_SEARCH_OPTIONS, type ChoiceOption } from '../shared/choice-options.js';
import type { ChoiceOptions, ChoiceOptionsResult } from '../../runtime/records/ports/choice-options.js';
import type { FieldDef, RecordTypeDef } from '../../runtime/definitions/types.js';

/** The longest a server keeps an answer when the field does not say. */
export const DEFAULT_CACHE_SECONDS = 86_400;
const MAX_CACHED = 2000;

const blank = (v: unknown) => v === undefined || v === null || v === '' || (typeof v === 'object' && !Array.isArray(v));
const asText = (v: unknown) => (Array.isArray(v) ? v.join(',') : String(v));

interface Cached {
  until: number;
  options: ChoiceOption[];
}

/**
 * Resolves the options of a `choicesLookup` field from a lookup connector or a data feed. The whole list is
 * kept per (organisation, type, field, source, inputs) for the field's `cacheSeconds`; searching and capping
 * happen on that list. A live call (a save) never reads or writes the cache, and failures are never cached.
 */
export class ChoiceOptionsService implements ChoiceOptions {
  private readonly cache = new Map<string, Cached>();
  private feeds: Pick<DataFeedService, 'options'> | undefined;

  constructor(
    private readonly connectors: Pick<ConnectorCalls, 'lookupItems'>,
    private readonly now: () => number = Date.now,
  ) {}

  /** The data feeds come later in composition than the records that use this; bound once they exist. */
  bindFeeds(feeds: Pick<DataFeedService, 'options'>): void {
    this.feeds = feeds;
  }

  async resolve(
    tenantId: string,
    type: RecordTypeDef,
    field: FieldDef,
    record: Record<string, unknown>,
    opts: { q?: string; live?: boolean } = {},
  ): Promise<ChoiceOptionsResult> {
    const lookup = field.choicesLookup;
    if (!lookup) return { unavailable: `'${field.key}' does not take its options from a lookup.` };
    // Options that depend on a field nobody has filled in yet are none, rather than a call with a hole in it.
    const wanted = lookup.source === 'connector' ? lookup.inputs : Object.values(lookup.filters ?? {});
    const missing = wanted.some((k) => blank(record[k]));
    if (missing) return { options: [] };

    const key = JSON.stringify([
      tenantId,
      type.key,
      field.key,
      lookup,
      wanted.map((k) => [k, asText(record[k])]),
    ]);
    const seconds = lookup.cacheSeconds ?? DEFAULT_CACHE_SECONDS;
    const hit = !opts.live && seconds > 0 ? this.cache.get(key) : undefined;
    let all: ChoiceOption[];
    if (hit && hit.until > this.now()) {
      all = hit.options;
    } else {
      const fetched = await this.fetch(tenantId, field, record);
      if ('unavailable' in fetched) return fetched;
      all = fetched.options;
      if (!opts.live && seconds > 0) this.remember(key, all, seconds);
    }
    if (opts.live) return { options: all };
    const q = lookup.searchable ? opts.q?.trim().toLowerCase() : undefined;
    const found = q ? all.filter((o) => o.label.toLowerCase().includes(q)) : all;
    return { options: found.slice(0, q ? MAX_SEARCH_OPTIONS : MAX_OPTIONS) };
  }

  private async fetch(tenantId: string, field: FieldDef, record: Record<string, unknown>): Promise<ChoiceOptionsResult> {
    const lookup = field.choicesLookup!;
    if (lookup.source === 'connector') {
      const sent = Object.fromEntries(lookup.inputs.map((k) => [k, record[k]]));
      const result = await this.connectors.lookupItems(tenantId, lookup.connector, { record: sent }, { itemsPath: lookup.itemsPath, value: lookup.value, label: lookup.label });
      return 'issues' in result ? { unavailable: result.issues.map((i) => i.message).join('; ') || 'The lookup failed.' } : result;
    }
    if (!this.feeds) return { unavailable: 'Data feeds are not available.' };
    const filters = Object.fromEntries(Object.entries(lookup.filters ?? {}).map(([feedField, recordField]) => [feedField, asText(record[recordField])]));
    try {
      return { options: await this.feeds.options(tenantId, lookup.feed, filters, { value: lookup.value, label: lookup.label }) };
    } catch (e) {
      if (!(e instanceof PlatformError)) throw e;
      const detail = e.issues.map((i) => i.message).join('; ');
      return { unavailable: e.code === 'not_found' ? `The data feed '${lookup.feed}' is not published.` : detail ? `${e.message} ${detail}` : e.message };
    }
  }

  private remember(key: string, options: ChoiceOption[], seconds: number): void {
    const t = this.now();
    if (this.cache.size >= MAX_CACHED) {
      for (const [k, v] of this.cache) if (v.until <= t) this.cache.delete(k);
      while (this.cache.size >= MAX_CACHED) this.cache.delete(this.cache.keys().next().value as string);
    }
    this.cache.delete(key);
    this.cache.set(key, { until: t + seconds * 1000, options });
  }
}
