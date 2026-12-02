import { describe, expect, it } from 'vitest';
import { operatorRetentionFromEnvironment, retentionPeriodsFromEnvironment } from '../../../packages/platform/src/composition/entry.js';
import { OPERATOR_RETENTION_DEFAULTS, RETENTION_DEFAULTS } from '../../../packages/platform/src/infrastructure/postgres/retention.js';

describe('short-lived data retention from the environment', () => {
  it('leaves every period to its default when nothing is set', () => {
    expect(Object.values(retentionPeriodsFromEnvironment({})).every((v) => v === undefined)).toBe(true);
    expect(Object.values(operatorRetentionFromEnvironment({ CONSOLE_SESSION_RETENTION_DAYS: ' ' })).every((v) => v === undefined)).toBe(true);
    expect(RETENTION_DEFAULTS).toEqual({
      passkeyChallengeDays: 1, notificationDays: 180, unreadNotificationDays: 365, jobDays: 90, importDays: 90, connectorDeliveryDays: 90, bindKeyIdleHours: 168,
    });
    expect(OPERATOR_RETENTION_DEFAULTS).toEqual({ loginStateDays: 1, stepUpDays: 1, sessionDays: 30, securityEventDays: 90, onboardingInputDays: 90 });
  });

  it('reads each period from its own name', () => {
    expect(retentionPeriodsFromEnvironment({
      PASSKEY_CHALLENGE_RETENTION_DAYS: '2', NOTIFICATION_RETENTION_DAYS: '30', NOTIFICATION_UNREAD_RETENTION_DAYS: '60', JOB_RETENTION_DAYS: '14',
      IMPORT_RETENTION_DAYS: '15', CONNECTOR_DELIVERY_RETENTION_DAYS: '16', TENANT_BIND_KEY_IDLE_HOURS: '48',
    })).toEqual({ passkeyChallengeDays: 2, notificationDays: 30, unreadNotificationDays: 60, jobDays: 14, importDays: 15, connectorDeliveryDays: 16, bindKeyIdleHours: 48 });
    expect(operatorRetentionFromEnvironment({
      CONSOLE_LOGIN_STATE_RETENTION_DAYS: '3', CONSOLE_STEP_UP_RETENTION_DAYS: '4', CONSOLE_SESSION_RETENTION_DAYS: '60',
      CONSOLE_SECURITY_EVENT_RETENTION_DAYS: '30', CONSOLE_ONBOARDING_INPUT_RETENTION_DAYS: '45',
    })).toEqual({ loginStateDays: 3, stepUpDays: 4, sessionDays: 60, securityEventDays: 30, onboardingInputDays: 45 });
  });

  it('refuses a value that is not a whole number, or below the floor a period has', () => {
    for (const bad of ['abc', '0', '-5', '1.5']) {
      expect(() => retentionPeriodsFromEnvironment({ JOB_RETENTION_DAYS: bad })).toThrow(/JOB_RETENTION_DAYS/);
      expect(() => operatorRetentionFromEnvironment({ CONSOLE_SESSION_RETENTION_DAYS: bad })).toThrow(/CONSOLE_SESSION_RETENTION_DAYS/);
    }
    expect(() => retentionPeriodsFromEnvironment({ TENANT_BIND_KEY_IDLE_HOURS: '23' })).toThrow(/at least 24/);
    expect(() => operatorRetentionFromEnvironment({ CONSOLE_SECURITY_EVENT_RETENTION_DAYS: '6' })).toThrow(/at least 7/);
  });
});
