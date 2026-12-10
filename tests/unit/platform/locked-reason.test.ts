import { describe, expect, it } from 'vitest';
import type { FieldDef, RecordTypeDef } from '../../../packages/platform/src/runtime/definitions/types.js';
import { whyNotEditable, type LockLabels } from '../../../packages/platform/src/runtime/records/save/locked-reason.js';

const labels = (types: Record<string, string> = {}, states: { key: string; label: string }[] = []): LockLabels => ({
  workflows: [{ body: { states } }],
  typeOf: (key) => (types[key] ? { label: types[key]! } : undefined),
});

const donor = (fields: FieldDef[]): RecordTypeDef => ({ key: 'donor', label: 'Donor', fields }) as RecordTypeDef;
const field = (over: Partial<FieldDef> & Pick<FieldDef, 'key' | 'label'>): FieldDef => ({ type: 'text', ...over });

describe('why a field cannot be changed', () => {
  const city = field({
    key: 'city',
    label: 'City',
    editableWhen: "record.donorType != 'member'",
    copyFrom: { reference: 'member', field: 'city', autoSync: true },
  });
  const type = donor([
    field({
      key: 'donorType',
      label: 'Donor type',
      type: 'choice',
      choices: [
        { value: 'individual', label: 'Individual' },
        { value: 'member', label: 'Member' },
      ],
    }),
    field({ key: 'member', label: 'Person', type: 'reference', referenceType: 'member' }),
    city,
  ]);

  it('says a member donor keeps City in step with the member', () => {
    expect(whyNotEditable(city, type, { donorType: 'member' }, labels({ member: 'Member' }))).toBe(
      'this donor is a Member, so it is kept in step with the member. Change it on the member',
    );
  });

  it('says when a copied field can be changed, when the record is not in the blocking state', () => {
    expect(whyNotEditable(city, type, { donorType: 'individual' }, labels({ member: 'Member' }))).toBe(
      'it can only be changed while Donor type is not Member',
    );
  });

  it('says a field copied once is filled from the chosen record', () => {
    const name = field({ key: 'donorName', label: 'Donor name', editableWhen: 'false', copyFrom: { reference: 'donor', field: 'name' } });
    const donation = { key: 'donation', label: 'Donation', fields: [field({ key: 'donor', label: 'Donor', type: 'reference', referenceType: 'donor' }), name] } as RecordTypeDef;
    expect(whyNotEditable(name, donation, {}, labels({ donor: 'Donor' }))).toBe('it is filled from the donor and cannot be typed here');
  });

  it('says a field kept in step can only be changed on the source record', () => {
    const name = field({ key: 'donorName', label: 'Donor name', editableWhen: 'false', copyFrom: { reference: 'donor', field: 'name', autoSync: true } });
    const donation = { key: 'donation', label: 'Donation', fields: [field({ key: 'donor', label: 'Donor', type: 'reference', referenceType: 'donor' }), name] } as RecordTypeDef;
    expect(whyNotEditable(name, donation, {}, labels({ donor: 'Donor' }))).toBe('it is kept in step with the donor. Change it on the donor');
  });

  it('names the status the field can still be changed in', () => {
    const amount = field({ key: 'amount', label: 'Amount', type: 'money', editableWhen: "status == 'draft'" });
    expect(whyNotEditable(amount, donor([amount]), {}, labels({}, [{ key: 'draft', label: 'Draft' }]))).toBe('it can only be changed while the status is Draft');
  });

  it('says a field can only be set while it is empty', () => {
    const login = field({ key: 'login', label: 'Person', type: 'person', editableWhen: 'isEmpty(record.login)' });
    expect(whyNotEditable(login, donor([login]), { login: 'u1' }, labels())).toBe('it can only be set while it is empty');
  });

  it('says only the named person can change it', () => {
    const notes = field({ key: 'notes', label: 'Notes', editableWhen: 'record.lead == user.id' });
    const form = donor([field({ key: 'lead', label: 'Lead' }), notes]);
    expect(whyNotEditable(notes, form, { lead: 'someone' }, labels())).toBe('only the person named in Lead can change it');
  });

  it('says a field cannot be changed while another is set', () => {
    const amount = field({ key: 'amount', label: 'Amount', type: 'money', editableWhen: 'record.locked != true' });
    const form = donor([field({ key: 'locked', label: 'Locked', type: 'boolean' }), amount]);
    expect(whyNotEditable(amount, form, { locked: true }, labels())).toBe('it cannot be changed while Locked is set');
  });

  it('gives a plain reason when the condition is not one it can read', () => {
    const notes = field({ key: 'notes', label: 'Notes', editableWhen: 'record.a > 1 and record.b' });
    expect(whyNotEditable(notes, donor([notes]), {}, labels())).toBe('the record is not in a state where it can be changed');
  });
});
