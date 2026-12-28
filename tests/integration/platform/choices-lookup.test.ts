import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildServer } from '@onengo/server/http/server.js';
import type { ConnectorRequest, ConnectorResponse } from '../../../packages/platform/src/infrastructure/connectors/http.js';
import type { Actor } from '../../../packages/platform/src/infrastructure/postgres/db.js';
import { transactions } from '../../../packages/platform/src/infrastructure/postgres/tx.js';
import type { DataFeedDef, DefinitionKind } from '../../../packages/platform/src/runtime/definitions/types.js';
import { admin, createWorld, expectCode, type TestWorld } from '../../support/platform/helpers.js';

/** A choice field whose options come from an HTTP lookup connector or a data feed. */

/** Every outbound request, and the answer to give: by default a list of cities for the region in the URL. */
const calls: ConnectorRequest[] = [];
let respond: (req: ConnectorRequest) => ConnectorResponse | Error = () => ({ status: 200, body: '[]' });
const fakeHttp = async (req: ConnectorRequest): Promise<ConnectorResponse> => {
  calls.push(req);
  const next = respond(req);
  if (next instanceof Error) throw next;
  return next;
};
const json = (body: unknown, status = 200): ConnectorResponse => ({ status, body: JSON.stringify(body) });
const citiesOf = (req: ConnectorRequest) => {
  const region = new URL(req.url).searchParams.get('region');
  return region === 'north' ? [{ code: 'DEL', name: 'Delhi' }, { code: 'CHD', name: 'Chandigarh' }] : [{ code: 'PNQ', name: 'Pune' }, { code: 'BOM', name: 'Mumbai' }];
};
const hitsOf = (path: string) => calls.filter((c) => c.url.includes(path)).length;

let w: TestWorld;
let app: ReturnType<typeof buildServer>;
const creator: Actor = { id: 'creator-1', roles: ['creator'], permissions: ['record:trip:create', 'record:trip:read'] };
const viewer: Actor = { id: 'viewer-1', roles: ['viewer'], permissions: ['record:trip:read'] };

const publish = async (kind: DefinitionKind, body: Record<string, unknown>) => {
  await w.platform.definitions.saveDraft(w.as(w.ngoA), kind, body as never);
  await w.platform.definitions.publish(w.as(w.ngoA), kind, String(body.key));
};

const lookupConnector = (path: string, extra: Record<string, unknown> = {}) => ({
  kind: 'http',
  config: { mode: 'lookup', method: 'GET', url: `https://lookup.test/${path}?region={{record.region}}`, inputs: ['region'], ...extra },
  enabled: true,
});

const gifts: DataFeedDef = {
  key: 'gifts',
  label: 'Gifts',
  source: 'records',
  recordType: 'donation',
  fields: ['donorName', 'amount'],
  statusIn: ['raised'],
  search: ['donorName'],
  allowFilters: ['donorName'],
};
const colours = {
  key: 'colours',
  label: 'Colours',
  source: 'json',
  json: [
    { id: 'r1', name: 'Crimson', family: 'red' },
    { id: 'r2', name: 'Scarlet', family: 'red' },
    { id: 'b1', name: 'Navy', family: 'blue' },
  ],
  search: ['name'],
  allowFilters: ['family'],
};

const trip = {
  key: 'trip',
  label: 'Trip',
  numbering: { sequence: 'trip', format: 'T/{seq:3}', reset: 'never' },
  titleField: 'title',
  fields: [
    { key: 'title', label: 'Title', type: 'text', required: true },
    { key: 'region', label: 'Region', type: 'text' },
    { key: 'family', label: 'Family', type: 'text' },
    { key: 'donor', label: 'Donor', type: 'text' },
    { key: 'city', label: 'City', type: 'choice', choicesLookup: { source: 'connector', connector: 'cities', inputs: ['region'], value: 'code', label: 'name' } },
    { key: 'cityFresh', label: 'City (no cache)', type: 'choice', choicesLookup: { source: 'connector', connector: 'cities', inputs: ['region'], value: 'code', label: 'name', cacheSeconds: 0 } },
    { key: 'cityFound', label: 'City (searchable)', type: 'choice', choicesLookup: { source: 'connector', connector: 'cities', inputs: ['region'], value: 'code', label: 'name', searchable: true } },
    { key: 'town', label: 'Town', type: 'choice', choicesLookup: { source: 'connector', connector: 'towns', inputs: ['region'], itemsPath: 'data.items', value: 'id', label: 'title' } },
    { key: 'person', label: 'Person', type: 'choice', choicesLookup: { source: 'dataFeed', feed: 'gifts', value: 'donorName', label: 'donorName' } },
    { key: 'someone', label: 'Someone', type: 'choice', choicesLookup: { source: 'dataFeed', feed: 'gifts', filters: { donorName: 'donor' }, value: 'donorName', label: 'donorName' } },
    { key: 'colour', label: 'Colour', type: 'choice', choicesLookup: { source: 'dataFeed', feed: 'colours', filters: { family: 'family' }, value: 'id', label: 'name' } },
    { key: 'secretCity', label: 'Secret city', type: 'choice', readPermission: 'trip:secret', choicesLookup: { source: 'connector', connector: 'cities', inputs: ['region'], value: 'code', label: 'name' } },
    { key: 'kind', label: 'Kind', type: 'choice', choices: [{ value: 'air', label: 'Air' }, { value: 'rail', label: 'Rail' }] },
    { key: 'account', label: 'Paid from', type: 'choice', choicesFrom: 'moneyAccounts' },
  ],
};

beforeAll(async () => {
  w = await createWorld({ autoRunJobs: false, connectorHttp: fakeHttp });
  app = buildServer(w.platform, { devAuth: true, rateLimits: { api: 1000 } });
  const ctx = w.as(w.ngoA);
  await w.platform.connectors.save(ctx, 'cities', lookupConnector('cities') as never);
  await w.platform.connectors.save(ctx, 'towns', lookupConnector('towns') as never);
  await w.platform.connectors.save(ctx, 'webhook-only', { kind: 'webhook', config: { url: 'https://hooks.test/x' } } as never);
  await w.platform.connectors.save(ctx, 'mapped', { ...lookupConnector('mapped', { responseMap: { bank: 'BANK' } }) } as never);
  await publish('dataFeed', gifts as never);
  await publish('dataFeed', colours);
  await publish('recordType', trip);
  const asha = w.as(w.ngoA, admin);
  await w.platform.records.create(asha, 'donation', { donorName: 'Asha', amount: 200 });
  await w.platform.records.create(asha, 'donation', { donorName: 'Ravi', amount: 50 });
  await w.platform.moneyAccounts.open(asha, { key: 'project', name: 'Project bank', kind: 'bank' });
});
afterAll(async () => {
  await app.close();
  await w.close();
});
beforeEach(() => {
  calls.length = 0;
  respond = (req) => (req.url.includes('/towns') ? json({ data: { items: [{ id: 't1', title: 'Town One' }] } }) : json(citiesOf(req)));
});

const fieldOptions = (actor: Actor, body: Record<string, unknown>, type = 'trip') =>
  app.inject({
    method: 'POST',
    url: `/api/records/${type}/field-options`,
    headers: { 'x-dev-tenant': w.ngoA, 'x-dev-actor': JSON.stringify(actor), 'content-type': 'application/json' },
    payload: body,
  });
const optionsFor = async (field: string, record: Record<string, unknown>, q?: string, actor: Actor = creator) => {
  const res = await fieldOptions(actor, { field, record, ...(q ? { q } : {}) });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as { options: { value: string; label: string }[]; unavailable?: string };
};
const create = (data: Record<string, unknown>) => w.platform.records.create(w.as(w.ngoA, creator), 'trip', { title: 'T', ...data });

describe('publishing a choice field with a lookup', () => {
  const typeWith = (field: Record<string, unknown>, extra: Record<string, unknown>[] = []) => ({
    ...trip,
    key: 'probe',
    numbering: { sequence: 'probe', format: 'P/{seq:3}', reset: 'never' },
    fields: [
      { key: 'title', label: 'Title', type: 'text', required: true },
      { key: 'region', label: 'Region', type: 'text' },
      ...extra,
      { key: 'pick', label: 'Pick', type: 'choice', ...field },
    ],
  });
  const connector = (extra: Record<string, unknown> = {}) => ({ source: 'connector', connector: 'cities', inputs: ['region'], value: 'code', label: 'name', ...extra });
  const messages = async (body: Record<string, unknown>) => {
    const err = (await expectCode(publish('recordType', body), 'definition_invalid')) as Error & { issues?: { message: string }[] };
    return (err.issues ?? []).map((i) => i.message).join(' | ');
  };

  it('accepts a lookup connector and a published feed', async () => {
    await publish('recordType', typeWith({ choicesLookup: connector() }));
    await publish('recordType', typeWith({ choicesLookup: { source: 'dataFeed', feed: 'colours', filters: { family: 'region' }, value: 'id', label: 'name' } }));
  });

  it('refuses a connector that is not a lookup, or does not exist', async () => {
    await expectCode(publish('recordType', typeWith({ choicesLookup: connector({ connector: 'webhook-only' }) })), 'definition_invalid');
    await expectCode(publish('recordType', typeWith({ choicesLookup: connector({ connector: 'ghost' }) })), 'definition_invalid');
  });

  it('refuses a feed that is not published, or a filter the feed does not allow', async () => {
    expect(await messages(typeWith({ choicesLookup: { source: 'dataFeed', feed: 'ghost', value: 'id', label: 'name' } }))).toMatch(/not published/);
    expect(await messages(typeWith({ choicesLookup: { source: 'dataFeed', feed: 'colours', filters: { name: 'region' }, value: 'id', label: 'name' } }))).toMatch(/does not allow filtering/);
  });

  it('refuses an input or filter that is not a field, or that is the field itself', async () => {
    expect(await messages(typeWith({ choicesLookup: connector({ inputs: ['nowhere'] }) }))).toMatch(/unknown field 'nowhere'/);
    expect(await messages(typeWith({ choicesLookup: connector({ inputs: ['pick'] }) }))).toMatch(/own options/);
    expect(await messages(typeWith({ choicesLookup: { source: 'dataFeed', feed: 'colours', filters: { family: 'nowhere' }, value: 'id', label: 'name' } }))).toMatch(/unknown field 'nowhere'/);
  });

  it('refuses a mix of sources, or a lookup on a field that is not a choice', async () => {
    await expectCode(publish('recordType', typeWith({ choicesLookup: connector(), choices: [{ value: 'a', label: 'A' }] })), 'definition_invalid');
    await expectCode(publish('recordType', typeWith({ choicesLookup: connector(), choicesFrom: 'moneyAccounts' })), 'definition_invalid');
    await expectCode(publish('recordType', typeWith({ type: 'text', choicesLookup: connector() })), 'definition_invalid');
    await expectCode(publish('recordType', typeWith({ choicesLookup: { source: 'elsewhere', value: 'a', label: 'b' } })), 'definition_invalid');
  });

  it('refuses a public form that offers such a field, or a field that decides its options', async () => {
    const open = (fields: string[]) => ({ ...typeWith({ choicesLookup: connector() }), public: { create: true, fields } });
    await expectCode(publish('recordType', open(['title', 'pick'])), 'definition_invalid');
    await expectCode(publish('recordType', open(['title', 'region'])), 'definition_invalid');
    await publish('recordType', open(['title']));
  });
});

describe('options from a lookup connector', () => {
  it('reads a list answer, using the field value and label paths', async () => {
    expect(await optionsFor('city', { region: 'south' })).toEqual({
      options: [{ value: 'PNQ', label: 'Pune' }, { value: 'BOM', label: 'Mumbai' }],
    });
    expect(calls.at(-1)).toMatchObject({ method: 'GET', url: 'https://lookup.test/cities?region=south' });
  });

  it('reads the list from itemsPath', async () => {
    expect(await optionsFor('town', { region: 'south' })).toEqual({ options: [{ value: 't1', label: 'Town One' }] });
  });

  it('answers 200 with no options and the reason when the answer is malformed, or the call fails', async () => {
    respond = () => json({ not: 'a list' });
    expect((await optionsFor('city', { region: 'malformed' })).unavailable).toBeTruthy();
    respond = () => json([{ code: 'A', name: 'A' }, { code: 'A', name: 'again' }]);
    expect(await optionsFor('city', { region: 'dupes' })).toMatchObject({ options: [], unavailable: expect.any(String) });
    respond = () => json({ error: 'down' }, 503);
    expect(await optionsFor('city', { region: 'down' })).toMatchObject({ options: [], unavailable: expect.any(String) });
    respond = () => new Error('connection reset');
    expect(await optionsFor('city', { region: 'reset' })).toMatchObject({ options: [], unavailable: expect.any(String) });
  });

  it('gives no options, and makes no call, while an input is still empty', async () => {
    expect(await optionsFor('city', {})).toEqual({ options: [] });
    expect(await optionsFor('city', { region: '' })).toEqual({ options: [] });
    expect(calls).toHaveLength(0);
  });

  it('gives different options for different inputs', async () => {
    const north = await optionsFor('city', { region: 'north' });
    const south = await optionsFor('city', { region: 'south' });
    expect(north.options.map((o) => o.value)).toEqual(['DEL', 'CHD']);
    expect(south.options.map((o) => o.value)).toEqual(['PNQ', 'BOM']);
  });

  it('narrows a searchable field by label, and ignores q on one that is not searchable', async () => {
    expect((await optionsFor('cityFound', { region: 'south' }, 'mum')).options).toEqual([{ value: 'BOM', label: 'Mumbai' }]);
    expect((await optionsFor('city', { region: 'south' }, 'mum')).options).toHaveLength(2);
  });

  it('shows at most 500 options, and 50 for a search', async () => {
    respond = () => json(Array.from({ length: 700 }, (_, i) => ({ code: `C${i}`, name: `City ${i}` })));
    expect((await optionsFor('city', { region: 'huge' })).options).toHaveLength(500);
    expect((await optionsFor('cityFound', { region: 'huge' }, 'city')).options).toHaveLength(50);
  });
});

describe('the server cache', () => {
  it('keeps the answer for the same inputs, so the second call does not reach the connector', async () => {
    await optionsFor('city', { region: 'cached' });
    await optionsFor('city', { region: 'cached' });
    await optionsFor('city', { region: 'cached' }, 'x');
    expect(hitsOf('region=cached')).toBe(1);
    await optionsFor('city', { region: 'cached-2' });
    expect(hitsOf('region=cached-2')).toBe(1);
  });

  it('calls every time when cacheSeconds is 0', async () => {
    await optionsFor('cityFresh', { region: 'fresh' });
    await optionsFor('cityFresh', { region: 'fresh' });
    expect(hitsOf('region=fresh')).toBe(2);
  });

  it('does not keep a failure', async () => {
    respond = () => json({}, 500);
    expect((await optionsFor('city', { region: 'flaky' })).unavailable).toBeTruthy();
    respond = (req) => json(citiesOf(req));
    expect((await optionsFor('city', { region: 'flaky' })).options).toHaveLength(2);
    expect(hitsOf('region=flaky')).toBe(2);
  });

  it('is kept apart per field', async () => {
    await optionsFor('city', { region: 'apart' });
    await optionsFor('secretCity', { region: 'apart' }, undefined, admin);
    expect(hitsOf('region=apart')).toBe(2);
  });
});

describe('options from a data feed', () => {
  it('lists the items of a records feed', async () => {
    const got = await optionsFor('person', {});
    expect(got.options.map((o) => o.value).sort()).toEqual(['Asha', 'Ravi']);
  });

  it('filters a records feed by a record field', async () => {
    expect((await optionsFor('someone', { donor: 'Ravi' })).options).toEqual([{ value: 'Ravi', label: 'Ravi' }]);
    expect(await optionsFor('someone', { donor: 'Nobody' })).toEqual({ options: [] });
    expect(await optionsFor('someone', {})).toEqual({ options: [] });
  });

  it('lists the items of a json feed, filtered by a record field', async () => {
    expect((await optionsFor('colour', { family: 'red' })).options).toEqual([{ value: 'r1', label: 'Crimson' }, { value: 'r2', label: 'Scarlet' }]);
    expect((await optionsFor('colour', { family: 'blue' })).options).toEqual([{ value: 'b1', label: 'Navy' }]);
  });
});

describe('the endpoint', () => {
  it('needs permission to create or update the type', async () => {
    expect((await fieldOptions(viewer, { field: 'city', record: { region: 'south' } })).statusCode).toBe(403);
    const updater: Actor = { id: 'upd', roles: ['u'], permissions: ['record:trip:update'] };
    expect((await fieldOptions(updater, { field: 'city', record: { region: 'south' } })).statusCode).toBe(200);
  });

  it('needs permission to read the field', async () => {
    expect((await fieldOptions(creator, { field: 'secretCity', record: { region: 'south' } })).statusCode).toBe(403);
    expect((await fieldOptions(admin, { field: 'secretCity', record: { region: 'south' } })).statusCode).toBe(200);
  });

  it('answers 404 for a field with no lookup or no such field, and 4xx for a bad body or type', async () => {
    expect((await fieldOptions(creator, { field: 'kind', record: {} })).statusCode).toBe(404);
    expect((await fieldOptions(creator, { field: 'account', record: {} })).statusCode).toBe(404);
    expect((await fieldOptions(creator, { field: 'nothing', record: {} })).statusCode).toBe(404);
    expect((await fieldOptions(creator, { record: {} })).statusCode).toBe(400);
    expect((await fieldOptions(admin, { field: 'city', record: {} }, 'ghost')).statusCode).toBeGreaterThanOrEqual(400);
  });

  it('is not open to another organisation', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/records/trip/field-options',
      headers: { 'x-dev-tenant': w.ngoB, 'x-dev-actor': JSON.stringify(admin), 'content-type': 'application/json' },
      payload: { field: 'city', record: { region: 'south' } },
    });
    expect(res.statusCode).toBe(404);
  });

  it('adds the stored values of a record the caller names', async () => {
    const saved = (await w.platform.records.create(w.as(w.ngoA, admin), 'trip', { title: 'Stored', region: 'north' })).record;
    const res = await fieldOptions(admin, { field: 'city', record: {}, recordId: saved.id });
    expect(res.json().options.map((o: { value: string }) => o.value)).toEqual(['DEL', 'CHD']);
  });
});

describe('saving a record', () => {
  it('accepts an offered value, and leaves the field optional', async () => {
    expect((await create({ region: 'south', city: 'BOM' })).record.data).toMatchObject({ city: 'BOM' });
    expect((await create({ region: 'south' })).record.data).not.toHaveProperty('city');
  });

  it('refuses a value that is not offered for the inputs given', async () => {
    const err = await expectCode(create({ region: 'north', city: 'BOM' }), 'validation_failed');
    expect(JSON.stringify((err as { issues?: unknown }).issues)).toMatch(/not one of the offered options/);
    await expectCode(create({ region: 'south', city: 'NOWHERE' }), 'validation_failed');
    await expectCode(create({ city: 'BOM' }), 'validation_failed');
  });

  it('checks a feed-backed value against the feed', async () => {
    expect((await create({ person: 'Asha' })).record.data).toMatchObject({ person: 'Asha' });
    await expectCode(create({ person: 'Gone' }), 'validation_failed');
    expect((await create({ family: 'red', colour: 'r2' })).record.data).toMatchObject({ colour: 'r2' });
    await expectCode(create({ family: 'red', colour: 'b1' }), 'validation_failed');
  });

  it('checks the options live, not from the cache', async () => {
    await optionsFor('city', { region: 'live' });
    respond = () => json([{ code: 'NEW', name: 'New' }]);
    expect((await create({ region: 'live', city: 'NEW' })).record.data).toMatchObject({ city: 'NEW' });
    respond = () => json([]);
    await expectCode(create({ region: 'live', city: 'NEW' }), 'validation_failed');
  });

  it('checks a change on an update, and not a value that is unchanged', async () => {
    const { record } = await create({ region: 'south', city: 'BOM' });
    const before = calls.length;
    const renamed = await w.platform.records.update(w.as(w.ngoA, admin), record.id, { data: { title: 'Renamed' }, expectedVersion: record.version });
    expect(renamed.record.data).toMatchObject({ title: 'Renamed', city: 'BOM' });
    const same = await w.platform.records.update(w.as(w.ngoA, admin), record.id, { data: { city: 'BOM' }, expectedVersion: renamed.record.version });
    expect(calls.length).toBe(before);
    await expectCode(w.platform.records.update(w.as(w.ngoA, admin), record.id, { data: { city: 'NOWHERE' }, expectedVersion: same.record.version }), 'validation_failed');
    const moved = await w.platform.records.update(w.as(w.ngoA, admin), record.id, { data: { city: 'PNQ' }, expectedVersion: same.record.version });
    expect(moved.record.data).toMatchObject({ city: 'PNQ' });
  });

  it('refuses a changed value when the options cannot be loaded, but saves an unchanged one on an existing record', async () => {
    const { record } = await create({ region: 'south', city: 'BOM' });
    respond = () => json({}, 503);
    const err = await expectCode(w.platform.records.update(w.as(w.ngoA, admin), record.id, { data: { city: 'PNQ' }, expectedVersion: record.version }), 'validation_failed');
    expect(JSON.stringify((err as { issues?: unknown }).issues)).toMatch(/could not be loaded/);
    await expectCode(create({ region: 'south', city: 'BOM' }), 'validation_failed');
    const edited = await w.platform.records.update(w.as(w.ngoA, admin), record.id, { data: { title: 'During outage' }, expectedVersion: record.version });
    expect(edited.record.data).toMatchObject({ title: 'During outage', city: 'BOM' });
    respond = () => new Error('connection reset');
    await expectCode(create({ region: 'south', city: 'BOM' }), 'validation_failed');
  });

  it('refuses a change to such a field in a save that joins another transaction', async () => {
    const joined = w.platform.records.within(transactions(w.platform.db), await w.platform.definitions.pinned(w.ngoA));
    const ctx = w.as(w.ngoA, admin);
    await expectCode(joined.create(ctx, 'trip', { title: 'J', region: 'south', city: 'BOM' }), 'validation_failed');
    expect((await joined.create(ctx, 'trip', { title: 'J' })).record.data).toMatchObject({ title: 'J' });
  });
});

describe('fields with their own lists', () => {
  it('still check static choices and money accounts', async () => {
    const ctx = w.as(w.ngoA, admin);
    expect((await w.platform.records.create(ctx, 'trip', { title: 'S', kind: 'rail', account: 'BANK_PROJECT' })).record.data).toMatchObject({ kind: 'rail', account: 'BANK_PROJECT' });
    await expectCode(w.platform.records.create(ctx, 'trip', { title: 'S', kind: 'boat' }), 'validation_failed');
    await expectCode(w.platform.records.create(ctx, 'trip', { title: 'S', account: 'NOWHERE' }), 'validation_failed');
    expect(calls).toHaveLength(0);
  });
});
