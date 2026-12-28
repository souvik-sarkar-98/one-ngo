import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FieldOptionsAnswer, RuntimeRecordType } from '../../../../../../../apps/onengo/web/src/app/core/models';
import { fieldModels, lookupInputs, type FieldSet } from '../../../../../../../apps/onengo/web/src/app/core/records/record/forms';
import { OPTIONS_DEBOUNCE_MS, RecordSession } from '../../../../../../../apps/onengo/web/src/app/core/records/record/record-session';
import { resolveListSpec } from '../../../../../../../apps/onengo/web/src/app/core/records/spec';
import { donationType, donationsView, donationWorkflow, fakeGateway, paramsOf, record } from '../../../../../../../apps/onengo/web/src/app/core/records/gateway/testing';
import { parseListUrl } from '../../../../../../../apps/onengo/web/src/app/core/records/list/url';

const viewer = { id: 'u1', roles: [] };

const set = (extra: object = {}) =>
  ({
    key: 'ticket',
    fields: [
      { key: 'country', label: 'Country', type: 'text' },
      { key: 'city', label: 'City', type: 'choice', choicesLookup: { source: 'connector', connector: 'geo', inputs: ['country'], value: 'id', label: 'name', ...extra } },
    ],
  }) as unknown as FieldSet;

describe('fieldModels with dynamic options', () => {
  it('offers the fetched options and marks the field dynamic with the inputs that reload it', () => {
    const [m] = fieldModels(set(), ['city'], {}, null, viewer, { dynamic: { city: { loading: false, options: [{ value: 'pune', label: 'Pune' }] } } });
    expect(m).toMatchObject({ key: 'city', options: [{ value: 'pune', label: 'Pune' }], dynamic: { searchable: false, inputs: ['country'] } });
    expect(m?.loading).toBeUndefined();
    expect(m?.optionsError).toBeUndefined();
  });

  it('keeps the value the record holds when the fetched list does not offer it', () => {
    const [m] = fieldModels(set(), ['city'], { city: 'old' }, null, viewer, { dynamic: { city: { loading: false, options: [{ value: 'pune', label: 'Pune' }] } } });
    expect(m?.options).toEqual([{ value: 'pune', label: 'Pune' }, { value: 'old', label: 'old' }]);
  });

  it('shows only the held value before anything is fetched, and reports loading and errors', () => {
    expect(fieldModels(set(), ['city'], {}, null, viewer)[0]?.options).toEqual([]);
    expect(fieldModels(set(), ['city'], { city: 'old' }, null, viewer)[0]?.options).toEqual([{ value: 'old', label: 'old' }]);
    expect(fieldModels(set(), ['city'], {}, null, viewer, { dynamic: { city: { loading: true, options: [] } } })[0]).toMatchObject({ loading: true });
    const failed = fieldModels(set(), ['city'], {}, null, viewer, { dynamic: { city: { loading: false, options: [], error: 'Down' } } })[0];
    expect(failed).toMatchObject({ optionsError: 'Down' });
    expect(failed?.loading).toBeUndefined();
  });

  it('reads searchable from the definition and the inputs of a feed from its filters', () => {
    expect(fieldModels(set({ searchable: true }), ['city'], {}, null, viewer)[0]?.dynamic?.searchable).toBe(true);
    expect(lookupInputs({ choicesLookup: { source: 'dataFeed', feed: 'f', filters: { a: 'x', b: 'x', c: 'y' }, value: 'v', label: 'l' } })).toEqual(['x', 'y']);
    expect(lookupInputs({})).toEqual([]);
  });
});

const type: RuntimeRecordType = {
  ...donationType,
  fields: [
    { key: 'donorName', label: 'Donor name', type: 'text' },
    { key: 'city', label: 'City', type: 'choice', choicesLookup: { source: 'connector', connector: 'geo', inputs: ['donorName'], value: 'id', label: 'name' } },
  ],
};
const view = { ...donationsView, create: { fields: ['donorName', 'city'] }, edit: { fields: ['donorName', 'city'] } };
const spec = resolveListSpec(type, donationWorkflow, view);
const state = (p: Record<string, string>) => parseListUrl(paramsOf(p), spec);
const opt = (value: string): FieldOptionsAnswer => ({ options: [{ value, label: value.toUpperCase() }] });

function open(data: Record<string, unknown> = { donorName: 'Asha' }) {
  const fake = fakeGateway();
  fake.gateway.get = async (_t, id) => record({ id, data });
  const s = new RecordSession(fake.gateway, spec, () => viewer, { saved: () => {}, failed: () => {} });
  const optionCalls = () => fake.calls.filter((c) => c.op === 'fieldOptions');
  return { s, fake, optionCalls };
}

describe('record session dynamic options', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('loads options when a form opens, showing loading until they arrive', async () => {
    const { s, fake, optionCalls } = open();
    let answer!: (a: FieldOptionsAnswer) => void;
    fake.onFieldOptions(() => new Promise((r) => (answer = r)));
    await s.follow(state({ create: 'new' }));
    expect(optionCalls()).toHaveLength(1);
    expect(s.fields().find((f) => f.key === 'city')).toMatchObject({ loading: true });
    answer(opt('pune'));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.fields().find((f) => f.key === 'city')).toMatchObject({ options: [{ value: 'pune', label: 'PUNE' }] });
    expect(s.fields().find((f) => f.key === 'city')?.loading).toBeUndefined();
  });

  it('keeps the held value on first load even when the options do not offer it', async () => {
    const { s, fake } = open({ donorName: 'Asha', city: 'old' });
    fake.onFieldOptions(async () => opt('pune'));
    await s.follow(state({ id: 'r1', panel: 'edit' }), record({ data: { donorName: 'Asha', city: 'old' } }));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.snapshot.values['city']).toBe('old');
  });

  it('reloads after a pause when an input changes, and clears a selection the new options do not offer', async () => {
    const { s, fake, optionCalls } = open({ donorName: 'Asha', city: 'pune' });
    fake.onFieldOptions(async (_f, rec) => opt(String(rec['donorName'] ?? '').toLowerCase() === 'asha' ? 'pune' : 'goa'));
    await s.follow(state({ id: 'r1', panel: 'edit' }), record({ data: { donorName: 'Asha', city: 'pune' } }));
    await vi.advanceTimersByTimeAsync(0);
    const first = optionCalls().length;
    s.setValues({ ...s.snapshot.values, donorName: 'Ravi' });
    expect(s.fields().find((f) => f.key === 'city')).toMatchObject({ loading: true });
    await vi.advanceTimersByTimeAsync(OPTIONS_DEBOUNCE_MS - 1);
    expect(optionCalls()).toHaveLength(first);
    await vi.advanceTimersByTimeAsync(1);
    expect(optionCalls()).toHaveLength(first + 1);
    expect(optionCalls().at(-1)!.args[2]).toMatchObject({ donorName: 'Ravi' });
    expect(s.snapshot.values['city']).toBe('');
    expect(s.fields().find((f) => f.key === 'city')?.options).toEqual([{ value: 'goa', label: 'GOA' }]);
  });

  it('keeps a selection the new options still offer', async () => {
    const { s, fake } = open({ donorName: 'Asha', city: 'pune' });
    fake.onFieldOptions(async () => opt('pune'));
    await s.follow(state({ id: 'r1', panel: 'edit' }), record({ data: { donorName: 'Asha', city: 'pune' } }));
    await vi.advanceTimersByTimeAsync(0);
    s.setValues({ ...s.snapshot.values, donorName: 'Ravi' });
    await vi.advanceTimersByTimeAsync(OPTIONS_DEBOUNCE_MS);
    expect(s.snapshot.values['city']).toBe('pune');
  });

  it('does not reload when a field that is not an input changes', async () => {
    const { s, optionCalls } = open({ donorName: 'Asha', city: 'a' });
    await s.follow(state({ id: 'r1', panel: 'edit' }), record({ data: { donorName: 'Asha', city: 'a' } }));
    await vi.advanceTimersByTimeAsync(0);
    const first = optionCalls().length;
    s.setValues({ ...s.snapshot.values, city: 'b' });
    await vi.advanceTimersByTimeAsync(OPTIONS_DEBOUNCE_MS * 2);
    expect(optionCalls()).toHaveLength(first);
  });

  it('drops an answer that arrives after a newer request was made', async () => {
    const { s, fake } = open();
    const pending: ((a: FieldOptionsAnswer) => void)[] = [];
    fake.onFieldOptions(() => new Promise((r) => pending.push(r)));
    await s.follow(state({ create: 'new' }));
    s.setValues({ ...s.snapshot.values, donorName: 'Ravi' });
    await vi.advanceTimersByTimeAsync(OPTIONS_DEBOUNCE_MS);
    expect(pending).toHaveLength(2);
    pending[1]!(opt('new'));
    await vi.advanceTimersByTimeAsync(0);
    pending[0]!(opt('stale'));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.fields().find((f) => f.key === 'city')?.options).toEqual([{ value: 'new', label: 'NEW' }]);
  });

  it('shows the error when options cannot be loaded and loads again on retry', async () => {
    const { s, fake, optionCalls } = open();
    fake.onFieldOptions(async () => ({ options: [], unavailable: 'The lookup is down.' }));
    await s.follow(state({ create: 'new' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.fields().find((f) => f.key === 'city')).toMatchObject({ optionsError: 'The lookup is down.' });
    fake.onFieldOptions(async () => opt('pune'));
    s.retryOptions('city');
    await vi.advanceTimersByTimeAsync(0);
    expect(optionCalls()).toHaveLength(2);
    const city = s.fields().find((f) => f.key === 'city');
    expect(city?.optionsError).toBeUndefined();
    expect(city?.options).toEqual([{ value: 'pune', label: 'PUNE' }]);
  });

  it('shows an error when the request itself fails', async () => {
    const { s, fake } = open();
    fake.onFieldOptions(async () => {
      throw new Error('network');
    });
    await s.follow(state({ create: 'new' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.fields().find((f) => f.key === 'city')?.optionsError).toBeTruthy();
  });

  it('reuses the options of an input set it has already loaded', async () => {
    const { s, fake, optionCalls } = open();
    fake.onFieldOptions(async (_f, rec) => opt(String(rec['donorName'] ?? 'none')));
    await s.follow(state({ create: 'new' }));
    await vi.advanceTimersByTimeAsync(0);
    s.setValues({ ...s.snapshot.values, donorName: 'a' });
    await vi.advanceTimersByTimeAsync(OPTIONS_DEBOUNCE_MS);
    s.setValues({ ...s.snapshot.values, donorName: '' });
    await vi.advanceTimersByTimeAsync(OPTIONS_DEBOUNCE_MS);
    expect(optionCalls()).toHaveLength(2);
  });
});
