import { describe, expect, it } from 'vitest';
import { stepUpMinutes } from '../../../apps/onengo-console/server/src/operators/security.js';

describe('step-up windows', () => {
  it('keeps five minutes for one change, and gives a sign-in change batch ten', () => {
    expect(stepUpMinutes('sign_in')).toBe(10);
    expect(stepUpMinutes('close')).toBe(5);
    expect(stepUpMinutes('suspend')).toBe(5);
    expect(stepUpMinutes('operators')).toBe(5);
  });
});
