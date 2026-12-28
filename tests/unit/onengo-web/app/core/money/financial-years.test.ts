import { describe, expect, it } from 'vitest';
import { fiscalYearCloseUrl, fiscalYearReopenUrl, keyIssue, reasonIssue, statusText } from '../../../../../../apps/onengo/web/src/app/core/money/financial-years';

describe('financial years', () => {
  it('addresses a year by its label, encoded, for close and reopen', () => {
    expect(fiscalYearCloseUrl('2026-27')).toBe('/api/ledger/periods/2026-27/close');
    expect(fiscalYearReopenUrl('2026')).toBe('/api/ledger/periods/2026/reopen');
  });

  it('asks for a year to open and a reason to reopen, and accepts them once typed', () => {
    expect(keyIssue('   ')).toBe('Enter the year to open, such as 2026-27.');
    expect(keyIssue(' 2026-27 ')).toBeNull();
    expect(reasonIssue('')).toBe('Give a reason for reopening the year.');
    expect(reasonIssue('late gift')).toBeNull();
  });

  it('shows open and closed as plain words', () => {
    expect(statusText('open')).toBe('Open');
    expect(statusText('closed')).toBe('Closed');
  });
});
