import { describe, expect, it } from 'vitest';
import {
  actionLabel, actionOptions, actionTone, ago, invitationLabel, onboardingStateLabel, organisationStatusLabel,
} from '../../../../apps/onengo-console/web/src/app/services/labels';

describe('console labels', () => {
  it('names the audit actions in plain words', () => {
    expect(actionLabel('organisation.suspended')).toBe('Organisation suspended');
    expect(actionLabel('operator.enabled')).toBe('Operator re-enabled');
    expect(actionLabel('security.sign_in_refused')).toBe('Sign-in refused');
  });

  it('spells out an action nobody has named, instead of printing the code', () => {
    expect(actionLabel('organisation.logo.changed')).toBe('Organisation logo changed');
    expect(actionLabel('custom_thing-happened')).toBe('Custom thing happened');
    expect(actionLabel('')).toBe('');
  });

  it('offers the operator actions in alphabetical order and leaves security events to their own tab', () => {
    const options = actionOptions();
    expect(options.some((option) => option.value.startsWith('security.'))).toBe(false);
    expect(options.find((option) => option.value === 'organisation.closed')?.label).toBe('Organisation closed');
    expect(options.map((option) => option.label)).toEqual([...options.map((option) => option.label)].sort((a, b) => a.localeCompare(b)));
  });

  it('colours an action by what it does to access', () => {
    expect(actionTone('organisation.closed')).toBe('bad');
    expect(actionTone('security.sign_in_refused')).toBe('bad');
    expect(actionTone('organisation.suspended')).toBe('warn');
    expect(actionTone('operator.disabled')).toBe('warn');
    expect(actionTone('organisation.reactivated')).toBe('ok');
    expect(actionTone('organisation.sign_in.policy_saved')).toBe('info');
  });

  it('turns the stored states into words', () => {
    expect(organisationStatusLabel('provisioning_failed')).toBe('Setup failed');
    expect(organisationStatusLabel('unheard-of')).toBe('unheard-of');
    expect(onboardingStateLabel('provisioning')).toBe('In progress');
    expect(onboardingStateLabel('active')).toBe('Completed');
    expect(onboardingStateLabel('awaiting_approval')).toBe('Awaiting approval');
    expect(onboardingStateLabel('expired')).toBe('Lapsed');
    expect(actionLabel('onboarding.approved')).toBe('Onboarding approved');
    expect(actionTone('onboarding.approved')).toBe('ok');
    expect(actionTone('onboarding.rejected')).toBe('warn');
    expect(invitationLabel('failed')).toBe('Email not sent');
    expect(invitationLabel('pending')).toBe('No link made yet');
  });

  it('says how long ago something happened', () => {
    const now = new Date('2026-12-01T12:00:00Z').getTime();
    const before = (seconds: number) => new Date(now - seconds * 1000).toISOString();
    expect(ago(null, now)).toBe('Never');
    expect(ago(before(20), now)).toBe('Just now');
    expect(ago(before(60), now)).toBe('1 minute ago');
    expect(ago(before(15 * 60), now)).toBe('15 minutes ago');
    expect(ago(before(3 * 3600), now)).toBe('3 hours ago');
    expect(ago(before(24 * 3600), now)).toBe('Yesterday');
    expect(ago(before(41 * 24 * 3600), now)).toBe('41 days ago');
  });
});
