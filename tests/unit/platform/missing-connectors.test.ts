import { describe, expect, it } from 'vitest';
import { missingConnectors } from '../../../packages/platform/src/runtime/definitions/definition-service.js';

describe('missingConnectors', () => {
  it('names each connector a cross-reference issue says does not exist, once', () => {
    const issues = [
      { path: 'recordType:meeting/lookups/0/connector', message: "http connector in lookup mode 'google-calendar-create' does not exist" },
      { path: 'automation:googleCalendarUpdate/actions/0/connector', message: "http connector in send mode 'google-calendar-update' does not exist" },
      { path: 'action:x/steps/1/connector', message: "webhook connector 'ghost' does not exist" },
      { path: 'recordType:meeting/lookups/0/connector', message: "http connector in lookup mode 'google-calendar-create' does not exist" },
    ];
    expect(missingConnectors(issues)).toEqual(['google-calendar-create', 'google-calendar-update', 'ghost']);
  });

  it('ignores issues that are not about a missing connector', () => {
    const issues = [
      { path: 'listView:meetings/chips/0/statusIn', message: "unknown status 'planned'" },
      { path: 'recordType:meeting/lookups/0/connector', message: "connector 'x' is a webhook connector; choose a http connector in lookup mode" },
    ];
    expect(missingConnectors(issues)).toEqual([]);
  });
});
