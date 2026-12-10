import { describe, expect, it } from 'vitest';
import { fieldModels, type FieldSet } from '../../../../../../apps/onengo/web/src/app/core/records/record/forms';

const type = {
  key: 'donation',
  fields: [
    { key: 'method', label: 'Payment method', type: 'choice', choices: [{ value: 'upi', label: 'UPI' }, { value: 'cash', label: 'Cash' }] },
    {
      key: 'paymentProof',
      label: 'Payment proof',
      type: 'file',
      visibleWhen: "status == 'paid' and record.method != 'cash'",
      requiredWhen: "status == 'paid' and record.method != 'cash'",
    },
  ],
} as unknown as FieldSet;

const viewer = { id: 'u1', roles: [] };

describe('requiredWhen', () => {
  it('asks for proof on the move to paid, for non-cash payments only', () => {
    const required = (method: string, from: string | null) => fieldModels(type, ['paymentProof'], { method }, 'paid', viewer, { from })[0]?.required;
    expect(required('upi', 'pending')).toBe(true);
    expect(required('cash', 'pending')).toBeFalsy();
  });

  it('does not ask again when a record that is already paid is edited', () => {
    const [proof] = fieldModels(type, ['paymentProof'], { method: 'upi' }, 'paid', viewer, { from: 'paid' });
    expect(proof?.required).toBeFalsy();
  });

  it('leaves fields without requiredWhen as they were', () => {
    const [method] = fieldModels(type, ['method'], {}, 'pending', viewer, { from: 'pending' });
    expect(method?.required).toBeFalsy();
  });
});
