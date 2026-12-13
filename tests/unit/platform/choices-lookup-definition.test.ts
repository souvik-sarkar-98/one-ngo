import { describe, expect, it } from 'vitest';
import { SCHEMA_DIR } from '../../../packages/platform/src/platform.js';
import { checkCrossReferences, type DefinitionLookup } from '../../../packages/platform/src/runtime/definitions/cross-refs.js';
import { SchemaRegistry } from '../../../packages/platform/src/runtime/definitions/schema-registry.js';
import { findUsages, type AnyDefinition } from '../../../packages/platform/src/runtime/definitions/usages.js';
import { optionsOf } from '../../../packages/platform/src/application/shared/choice-options.js';
import { ChoiceOptionsService } from '../../../packages/platform/src/application/records/choice-options-service.js';
import { fieldSchema } from '../../../packages/platform/src/runtime/records/validator.js';
import type { FieldDef, RecordTypeDef } from '../../../packages/platform/src/runtime/definitions/types.js';

const schemas = new SchemaRegistry(SCHEMA_DIR);

const connectorLookup = { source: 'connector', connector: 'cities', inputs: ['state'], itemsPath: 'data.items', value: 'id', label: 'name' };
const feedLookup = { source: 'dataFeed', feed: 'branches', filters: { region: 'state' }, value: 'code', label: 'name' };

const typeWith = (city: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  key: 'visit',
  label: 'Visit',
  fields: [
    { key: 'state', label: 'State', type: 'text' },
    { key: 'city', label: 'City', type: 'choice', ...city },
  ],
  ...extra,
});

const connectors = new Map([
  ['cities', { type: 'http', mode: 'lookup' }],
  ['sender', { type: 'http', mode: 'send' }],
  ['hook', { type: 'webhook' }],
]);
const feeds: Record<string, unknown> = {
  branches: { key: 'branches', label: 'Branches', source: 'records', allowFilters: ['region'] },
  open: { key: 'open', label: 'Open', source: 'content', entries: [{ key: 'a', label: 'A', text: 'x' }] },
};

function lookup(): DefinitionLookup {
  return {
    recordType: () => undefined,
    template: () => undefined,
    definition: (kind: string, key: string) => (kind === 'dataFeed' ? feeds[key] : undefined),
    all: () => [],
    workflowFor: () => undefined,
    workflowsFor: () => [],
    accountCodes: null,
    receiptSeries: null,
    roles: null,
    connectors,
    namedRecipients: null,
    rolePermissions: null,
  } as unknown as DefinitionLookup;
}

const refs = (body: unknown) => checkCrossReferences('recordType', body as RecordTypeDef, lookup()).map((i) => `${i.path} ${i.message}`);
const schemaIssues = (body: unknown) => schemas.validate('recordType', body);

describe('choicesLookup: schema', () => {
  it('accepts both sources, with the common options', () => {
    expect(schemaIssues(typeWith({ choicesLookup: connectorLookup }))).toEqual([]);
    expect(schemaIssues(typeWith({ choicesLookup: { ...connectorLookup, searchable: true, cacheSeconds: 0 } }))).toEqual([]);
    expect(schemaIssues(typeWith({ choicesLookup: feedLookup }))).toEqual([]);
    expect(schemaIssues(typeWith({ choicesLookup: { ...feedLookup, searchable: false, cacheSeconds: 604800 } }))).toEqual([]);
    expect(schemaIssues(typeWith({ choicesLookup: { source: 'dataFeed', feed: 'open', value: 'key', label: 'label' } }))).toEqual([]);
  });

  it('refuses a mix of sources, a missing value or label, an unknown source and stray keys', () => {
    expect(schemaIssues(typeWith({ choicesLookup: { ...connectorLookup, feed: 'branches' } })).length).toBeGreaterThan(0);
    expect(schemaIssues(typeWith({ choicesLookup: { ...feedLookup, connector: 'cities' } })).length).toBeGreaterThan(0);
    expect(schemaIssues(typeWith({ choicesLookup: { source: 'connector', connector: 'cities', inputs: [], label: 'name' } })).length).toBeGreaterThan(0);
    expect(schemaIssues(typeWith({ choicesLookup: { source: 'dataFeed', feed: 'branches', value: 'code' } })).length).toBeGreaterThan(0);
    expect(schemaIssues(typeWith({ choicesLookup: { ...feedLookup, source: 'sql' } })).length).toBeGreaterThan(0);
    expect(schemaIssues(typeWith({ choicesLookup: { ...connectorLookup, sort: 'name' } })).length).toBeGreaterThan(0);
    expect(schemaIssues(typeWith({ choicesLookup: { source: 'connector', inputs: [], value: 'a', label: 'b' } })).length).toBeGreaterThan(0);
  });

  it('bounds the cache time to a week', () => {
    expect(schemaIssues(typeWith({ choicesLookup: { ...feedLookup, cacheSeconds: 604801 } })).length).toBeGreaterThan(0);
    expect(schemaIssues(typeWith({ choicesLookup: { ...feedLookup, cacheSeconds: -1 } })).length).toBeGreaterThan(0);
    expect(schemaIssues(typeWith({ choicesLookup: { ...feedLookup, cacheSeconds: 1.5 } })).length).toBeGreaterThan(0);
  });

  it('keeps choicesFrom as it was', () => {
    expect(schemaIssues(typeWith({ choicesFrom: 'moneyAccounts' }))).toEqual([]);
    expect(schemaIssues(typeWith({ choicesFrom: 'upiAccounts' })).length).toBeGreaterThan(0);
  });
});

describe('choicesLookup: publish checks', () => {
  it('accepts a lookup connector and a feed that allows the filter', () => {
    expect(refs(typeWith({ choicesLookup: connectorLookup }))).toEqual([]);
    expect(refs(typeWith({ choicesLookup: feedLookup }))).toEqual([]);
  });

  it('refuses a connector that is not an http lookup, or does not exist', () => {
    expect(refs(typeWith({ choicesLookup: { ...connectorLookup, connector: 'sender' } })).join('\n')).toMatch(/choicesLookup\/connector .*send mode/);
    expect(refs(typeWith({ choicesLookup: { ...connectorLookup, connector: 'hook' } })).join('\n')).toMatch(/choicesLookup\/connector/);
    expect(refs(typeWith({ choicesLookup: { ...connectorLookup, connector: 'nope' } })).join('\n')).toMatch(/does not exist/);
  });

  it('refuses a missing feed and a filter the feed does not allow', () => {
    expect(refs(typeWith({ choicesLookup: { ...feedLookup, feed: 'nope' } })).join('\n')).toMatch(/choicesLookup\/feed .*not published/);
    expect(refs(typeWith({ choicesLookup: { ...feedLookup, filters: { country: 'state' } } })).join('\n')).toMatch(/filters\/country .*does not allow/);
  });

  it('refuses unknown or own input fields', () => {
    expect(refs(typeWith({ choicesLookup: { ...connectorLookup, inputs: ['ghost'] } })).join('\n')).toMatch(/inputs\/0 unknown field 'ghost'/);
    expect(refs(typeWith({ choicesLookup: { ...connectorLookup, inputs: ['city'] } })).join('\n')).toMatch(/inputs\/0 a field cannot decide its own options/);
    expect(refs(typeWith({ choicesLookup: { ...feedLookup, filters: { region: 'ghost' } } })).join('\n')).toMatch(/filters\/region unknown field 'ghost'/);
    expect(refs(typeWith({ choicesLookup: { ...feedLookup, filters: { region: 'city' } } })).join('\n')).toMatch(/own options/);
  });

  it('is only for choice fields and excludes choices and choicesFrom', () => {
    const notChoice = { ...typeWith({ choicesLookup: connectorLookup }), fields: [{ key: 'state', label: 'S', type: 'text' }, { key: 'city', label: 'C', type: 'text', choicesLookup: connectorLookup }] };
    expect(refs(notChoice).join('\n')).toMatch(/only choice fields/);
    expect(refs(typeWith({ choicesLookup: connectorLookup, choices: [{ value: 'a', label: 'A' }] })).join('\n')).toMatch(/no list of its own/);
    expect(refs(typeWith({ choicesLookup: connectorLookup, choicesFrom: 'moneyAccounts' })).join('\n')).toMatch(/not both/);
  });

  it('still needs a source for a choice field, and leaves static choices alone', () => {
    expect(refs(typeWith({})).join('\n')).toMatch(/at least one choice/);
    expect(refs(typeWith({ choices: [{ value: 'a', label: 'A' }] }))).toEqual([]);
    expect(refs(typeWith({ choicesFrom: 'moneyAccounts' }))).toEqual([]);
  });

  it('is not available on a public form, nor are the fields that decide its options', () => {
    const pub = (fields: string[]) => typeWith({ choicesLookup: connectorLookup }, { public: { create: true, fields } });
    expect(refs(pub(['city'])).join('\n')).toMatch(/options from a lookup/);
    expect(refs(pub(['state'])).join('\n')).toMatch(/decides the options of another field/);
  });
});

describe('choicesLookup: usages', () => {
  const type = { kind: 'recordType', key: 'visit', body: typeWith({ choicesLookup: feedLookup }) } as unknown as AnyDefinition;
  const feed = { kind: 'dataFeed', key: 'branches', body: feeds.branches } as unknown as AnyDefinition;

  it('counts a data feed used by a field as used, and the field its filter reads', () => {
    expect(findUsages([type, feed], { kind: 'dataFeed', key: 'branches' }).map((u) => `${u.key}${u.path}`)).toEqual(['visit/fields/1/choicesLookup']);
    expect(findUsages([type, feed], { kind: 'dataFeed', key: 'other' })).toEqual([]);
    expect(findUsages([type], { kind: 'recordType', key: 'visit', field: 'state' }).map((u) => u.path)).toEqual(['/fields/1/choicesLookup']);
  });
});

describe('choicesLookup: reading options and checking values', () => {
  it('reads value and label by dot path as text, and refuses duplicates, holes and absurd answers', () => {
    expect(optionsOf([{ id: 1, n: { t: 'One' } }, { id: 'b', n: { t: 'Two' } }], { value: 'id', label: 'n.t' })).toEqual({
      options: [{ value: '1', label: 'One' }, { value: 'b', label: 'Two' }],
    });
    expect(optionsOf([{ id: 'a', n: 'A' }, { id: 'a', n: 'B' }], { value: 'id', label: 'n' })).toEqual({ error: "the value 'a' is listed twice" });
    expect(optionsOf([{ n: 'A' }], { value: 'id', label: 'n' })).toMatchObject({ error: expect.stringContaining("'id'") });
    expect(optionsOf([{ id: { x: 1 }, n: 'A' }], { value: 'id', label: 'n' })).toMatchObject({ error: expect.stringContaining("'id'") });
    expect(optionsOf({ id: 'a' }, { value: 'id', label: 'n' })).toMatchObject({ error: expect.any(String) });
    expect(optionsOf(Array.from({ length: 5001 }, (_, i) => ({ id: String(i), n: 'x' })), { value: 'id', label: 'n' })).toMatchObject({ error: expect.stringContaining('5000') });
  });

  const field = (cl: Record<string, unknown>) => ({ key: 'city', label: 'City', type: 'choice', choicesLookup: cl }) as unknown as FieldDef;
  const type = { key: 'visit', label: 'Visit', fields: [] } as unknown as RecordTypeDef;

  it('stores any text up to 200 characters, with no list of values', () => {
    expect(fieldSchema(field(connectorLookup))).toEqual({ type: 'string', maxLength: 200 });
    expect(fieldSchema({ key: 'c', label: 'C', type: 'choice', choices: [{ value: 'a', label: 'A' }] })).toEqual({ type: 'string', enum: ['a'] });
    expect(fieldSchema({ key: 'c', label: 'C', type: 'choice', choicesFrom: 'moneyAccounts' })).toEqual({ type: 'string', maxLength: 100 });
  });

  it('caches per inputs for the field time, never caches live or failed calls, and searches the whole list', async () => {
    let calls = 0;
    let now = 1_000;
    let fail = false;
    const service = new ChoiceOptionsService(
      {
        lookupItems: async (_t, _k, binding) => {
          calls++;
          if (fail) return { issues: [{ path: '/connector', message: 'down' }] };
          const state = (binding.record as { state: string }).state;
          return { options: [{ value: `${state}-1`, label: `${state} Alpha` }, { value: `${state}-2`, label: `${state} Beta` }] };
        },
      },
      () => now,
    );
    const f = field({ ...connectorLookup, searchable: true, cacheSeconds: 60 });
    await service.resolve('t', type, f, { state: 'MH' });
    await service.resolve('t', type, f, { state: 'MH' });
    expect(calls).toBe(1);
    expect(await service.resolve('t', type, f, { state: 'GJ' })).toMatchObject({ options: [{ value: 'GJ-1' }, { value: 'GJ-2' }] });
    expect(calls).toBe(2);
    expect(await service.resolve('t', type, f, { state: 'MH' }, { q: 'BET' })).toEqual({ options: [{ value: 'MH-2', label: 'MH Beta' }] });
    expect(calls).toBe(2);
    await service.resolve('t', type, f, { state: 'MH' }, { live: true });
    expect(calls).toBe(3);
    now += 61_000;
    await service.resolve('t', type, f, { state: 'MH' });
    expect(calls).toBe(4);
    fail = true;
    expect(await service.resolve('t', type, f, { state: 'KA' })).toEqual({ unavailable: 'down' });
    fail = false;
    await service.resolve('t', type, f, { state: 'KA' });
    expect(calls).toBe(6);
    // No inputs yet: no options, and no call.
    expect(await service.resolve('t', type, f, {})).toEqual({ options: [] });
    expect(calls).toBe(6);
  });

  it('does not cache when cacheSeconds is 0, and ignores q when the field is not searchable', async () => {
    let calls = 0;
    const service = new ChoiceOptionsService({
      lookupItems: async () => {
        calls++;
        return { options: [{ value: 'a', label: 'Apple' }, { value: 'b', label: 'Berry' }] };
      },
    });
    const f = field({ ...connectorLookup, cacheSeconds: 0 });
    await service.resolve('t', type, f, { state: 'x' });
    await service.resolve('t', type, f, { state: 'x' }, { q: 'ber' });
    expect(calls).toBe(2);
    expect(await service.resolve('t', type, f, { state: 'x' }, { q: 'ber' })).toMatchObject({ options: [{ value: 'a' }, { value: 'b' }] });
  });
});
