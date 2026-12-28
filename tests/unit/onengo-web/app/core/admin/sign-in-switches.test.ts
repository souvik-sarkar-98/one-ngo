import { describe, expect, it } from 'vitest';
import { emailTemplateValues, loadSignInSwitches, settingsSave, settingsValues, signInChange, signInSavedMessage, type SignInSwitches } from '../../../../../../apps/onengo/web/src/app/core/admin/settings';
import { memoryAdmin } from '../../../../../../apps/onengo/web/src/app/core/admin/testing';

const both = (passkeyEnabled: boolean, emailCodeEnabled: boolean): SignInSwitches => ({ passkeyEnabled, emailCodeEnabled });

describe('the sign-in switches in settings', () => {
  it('loads both saved choices', async () => {
    const { gateway, signIn } = memoryAdmin();
    expect(await loadSignInSwitches(gateway, true)).toEqual({ state: 'ready', switches: both(false, true) });
    signIn.policy = { ...signIn.policy, passkeyEnabled: true, emailCodeEnabled: false };
    expect(await loadSignInSwitches(gateway, true)).toEqual({ state: 'ready', switches: both(true, false) });
  });

  it('does not ask the server when the person may not configure sign-in, and shows a refusal the same way', async () => {
    const { gateway, calls, signIn } = memoryAdmin();
    expect(await loadSignInSwitches(gateway, false)).toEqual({ state: 'noaccess' });
    expect(calls).toEqual([]);
    signIn.denied = true;
    expect(await loadSignInSwitches(gateway, true)).toEqual({ state: 'noaccess' });
  });

  it('says so when the switches cannot be loaded', async () => {
    const { gateway } = memoryAdmin();
    expect(await loadSignInSwitches({ ...gateway, signInPolicy: () => Promise.reject(new Error('offline')) }, true)).toEqual({
      state: 'error',
      message: 'The sign-in settings could not be loaded. Reload the page to try again.',
    });
  });

  it('sends only the switches that differ from what is saved', () => {
    const saved = both(false, true);
    expect(signInChange(saved, saved)).toEqual({});
    expect(signInChange(saved, both(true, true))).toEqual({ passkeyEnabled: true });
    expect(signInChange(saved, both(false, false))).toEqual({ emailCodeEnabled: false });
    expect(signInChange(saved, both(true, false))).toEqual({ passkeyEnabled: true, emailCodeEnabled: false });
  });

  it('sends sign-in switches to the sign-in endpoint and other edits to settings, and neither when nothing changed', async () => {
    const s = await memoryAdmin().gateway.settings();
    const v = { ...settingsValues(s), ...emailTemplateValues(s) };
    const saved = both(false, true);
    expect(settingsSave(s, v, { saved, draft: saved })).toEqual({ settings: {}, signIn: {}, errors: {}, changed: [] });
    expect(settingsSave(s, v, null)).toEqual({ settings: {}, signIn: {}, errors: {}, changed: [] });
    expect(settingsSave(s, v, { saved, draft: both(true, false) })).toMatchObject({
      settings: {},
      signIn: { passkeyEnabled: true, emailCodeEnabled: false },
      changed: ['signIn'],
    });
    expect(settingsSave(s, { ...v, quotaGb: '2' }, { saved, draft: both(true, true) })).toMatchObject({
      settings: { storageQuotaBytes: 2 * 1024 ** 3 },
      signIn: { passkeyEnabled: true },
      errors: {},
      changed: ['storage', 'signIn'],
    });
  });

  it('names a problem and still records the sign-in edit, so Save can refuse both until the problem is fixed', async () => {
    const s = await memoryAdmin().gateway.settings();
    const v = { ...settingsValues(s), ...emailTemplateValues(s), apiRequestsPerMinute: '1.5' };
    const out = settingsSave(s, v, { saved: both(false, true), draft: both(false, false) });
    expect(out.errors).toEqual({ apiRequestsPerMinute: 'Enter a whole number.' });
    expect(out.signIn).toEqual({ emailCodeEnabled: false });
    expect(out.changed).toEqual(['api', 'signIn']);
  });

  it('names the one switch Save changed, and uses the general message when both changed', () => {
    expect(signInSavedMessage({ passkeyEnabled: true })).toBe('Passkey sign-in is now on.');
    expect(signInSavedMessage({ passkeyEnabled: false })).toBe('Passkey sign-in is now off. People who signed in with a passkey have been signed out.');
    expect(signInSavedMessage({ emailCodeEnabled: true })).toBe('Email code sign-in is now on.');
    expect(signInSavedMessage({ emailCodeEnabled: false })).toBe('Email code sign-in is now off. People who signed in with an email code have been signed out.');
    expect(signInSavedMessage({ passkeyEnabled: true, emailCodeEnabled: false })).toBe('Settings saved.');
    expect(signInSavedMessage({})).toBe('Settings saved.');
  });
});
