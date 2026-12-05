import { describe, expect, it } from 'vitest';
import { controlOf } from '../../../../apps/onengo-console/web/src/app/organisations/onboard-fields';

describe('onboard field errors', () => {
  it('puts each organisation and administrator problem under its own control', () => {
    expect(controlOf('organisation.address.line1', [])).toBe('line1');
    expect(controlOf('organisation.contact.email', [])).toBe('email');
    expect(controlOf('organisation.address.state', [])).toBe('state');
    expect(controlOf('administrator.email', [])).toBe('adminEmail');
    expect(controlOf('financialYear.current', [])).toBe('fiscalYear');
    expect(controlOf('receiptPrefix', [])).toBe('receiptPrefix');
  });

  it('puts a module problem under the module list, whichever module it is about', () => {
    expect(controlOf('modules', [])).toBe('modules');
    expect(controlOf('modules[2]', [])).toBe('modules');
  });

  it('maps a registration back to the form row it came from, even when earlier rows were blank', () => {
    // Form rows 0 and 2 were filled in; row 1 was blank and was not sent.
    const keptRows = [0, 2];
    expect(controlOf('organisation.registrations[1].number', keptRows)).toBe('number2');
    expect(controlOf('organisation.registrations[0].type', keptRows)).toBe('type0');
  });

  it('leaves a problem with no control in the summary', () => {
    expect(controlOf('requestId', [])).toBeNull();
    expect(controlOf('organisation.registrations', [])).toBeNull();
    expect(controlOf('organisation.registrations[5].type', [0])).toBeNull();
  });
});