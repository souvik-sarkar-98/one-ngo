import { currentTranslator, formatNumber, intlLocale, t } from '../i18n/i18n';
import { asGatewayError } from '../records/gateway/gateway';
import type { FormValues } from '../records/record/forms';
import type { AdminGateway, OrganisationSettings, SettingsChange, SignInMethodsChange } from './admin';

const GB = 1024 ** 3;

/** A size in bytes as people read it: MB below a gigabyte, GB above. */
export function sizeText(bytes: number): string {
  if (bytes >= GB) return `${formatNumber(Math.round((bytes / GB) * 10) / 10)} GB`;
  return `${formatNumber(Math.round(bytes / 1024 ** 2))} MB`;
}

/** Storage use against the quota, for the bar: 0 to 100. */
export function storagePercent(s: OrganisationSettings['storage']): number {
  return s.quotaBytes > 0 ? Math.min(100, Math.round((s.usedBytes / s.quotaBytes) * 100)) : 0;
}

/** The Identity fields: display name, legal name and default language. */
export function identityValues(s: OrganisationSettings): FormValues {
  return {
    name: s.name,
    legalName: s.legalName ?? '',
    defaultLanguage: s.defaultLanguage,
  };
}

/** The Settings fields: storage quota, API requests per minute, browser origins and the financial year start. */
export function settingsValues(s: OrganisationSettings): FormValues {
  return {
    quotaGb: String(Math.round((s.storage.quotaBytes / GB) * 100) / 100),
    apiRequestsPerMinute: String(s.apiRequestsPerMinute),
    corsOrigins: (s.corsOrigins ?? []).join('\n'),
    financialYearStartMonth: String(s.financialYearStartMonth),
    mailConnector: s.mailConnector ?? '',
    mailFrom: s.mailFrom ?? '',
    fileStoreConnector: s.fileStoreConnector ?? '',
  };
}

/** The sign-in email choices as the form holds them: a template key, or '' for the default wording. */
export function emailTemplateValues(s: OrganisationSettings): FormValues {
  return {
    signInCodeTemplate: s.emailTemplates.sign_in_code ?? '',
    passwordResetTemplate: s.emailTemplates.password_reset ?? '',
    inviteTemplate: s.emailTemplates.invite ?? '',
  };
}

/** What Save sends from Sign-in emails: all three choices, when one changed. An empty choice is the default wording. */
export function emailTemplatesChange(s: OrganisationSettings, v: FormValues): { change: SettingsChange } {
  const pick = (key: string): string | null => String(v[key] ?? '').trim() || null;
  const templates = { sign_in_code: pick('signInCodeTemplate'), password_reset: pick('passwordResetTemplate'), invite: pick('inviteTemplate') };
  const same = (Object.keys(templates) as (keyof typeof templates)[]).every((k) => templates[k] === s.emailTemplates[k]);
  return same ? { change: {} } : { change: { emailTemplates: templates } };
}

/** What Save sends from Mail: the connector and its From address, or neither. */
export function mailChange(v: FormValues): { change: SettingsChange } | { errors: Record<string, string> } {
  const connector = String(v['mailConnector'] ?? '').trim();
  const from = String(v['mailFrom'] ?? '').trim();
  if (!connector) return { change: { mailConnector: null, mailFrom: null } };
  if (!from || from.length > 320) return { errors: { mailFrom: t('ui.records.required', { field: t('ui.admin.settings.mailFrom') }) } };
  return { change: { mailConnector: connector, mailFrom: from } };
}

/** The tabs of the Settings screen. Sign-in methods is read-only except its passkey and email-code switches. */
export type SettingsTab = 'storage' | 'mail' | 'emails' | 'api' | 'books' | 'signIn';

export const SETTINGS_TABS: readonly SettingsTab[] = ['storage', 'mail', 'emails', 'api', 'books', 'signIn'];

const FIELD_TAB: Record<string, SettingsTab> = {
  quotaGb: 'storage',
  fileStoreConnector: 'storage',
  mailConnector: 'mail',
  mailFrom: 'mail',
  signInCodeTemplate: 'emails',
  passwordResetTemplate: 'emails',
  inviteTemplate: 'emails',
  apiRequestsPerMinute: 'api',
  corsOrigins: 'api',
  financialYearStartMonth: 'books',
};

const CHANGE_TAB: Record<string, SettingsTab> = {
  storageQuotaBytes: 'storage',
  fileStoreConnector: 'storage',
  mailConnector: 'mail',
  mailFrom: 'mail',
  emailTemplates: 'emails',
  apiRequestsPerMinute: 'api',
  corsOrigins: 'api',
  financialYearStartMonth: 'books',
};

/** The tab a form field is on, or null for a field that is not on the Settings screen. */
export function settingsTabOfField(key: string): SettingsTab | null {
  return FIELD_TAB[key] ?? null;
}

/**
 * Everything Save sends from the Settings tabs in one request: only the values that changed, or the problems by field.
 * `changed` names the tabs with an edit, including an edit that is not valid yet.
 */
export function allSettingsChange(s: OrganisationSettings, v: FormValues): { change: SettingsChange; errors: Record<string, string>; changed: SettingsTab[] } {
  const change: SettingsChange = {};
  const errors: Record<string, string> = {};
  const parts: ({ change: SettingsChange } | { errors: Record<string, string> })[] = [settingsChange(s, v), emailTemplatesChange(s, v)];
  const mailEdited = String(v['mailConnector'] ?? '').trim() !== (s.mailConnector ?? '') || String(v['mailFrom'] ?? '').trim() !== (s.mailFrom ?? '');
  if (mailEdited) parts.push(mailChange(v));
  for (const part of parts) {
    if ('errors' in part) Object.assign(errors, part.errors);
    else Object.assign(change, part.change);
  }
  const changed = new Set<SettingsTab>();
  for (const key of Object.keys(change)) {
    const tab = CHANGE_TAB[key];
    if (tab) changed.add(tab);
  }
  for (const key of Object.keys(errors)) {
    const tab = FIELD_TAB[key];
    if (tab) changed.add(tab);
  }
  return { change, errors, changed: SETTINGS_TABS.filter((tab) => changed.has(tab)) };
}

/** January to December in the app language, as options keyed 1 to 12. */
export function monthOptions(): { key: string; label: string }[] {
  const names = new Intl.DateTimeFormat(intlLocale(currentTranslator().locale), { month: 'long', timeZone: 'UTC' });
  return Array.from({ length: 12 }, (_, i) => ({ key: String(i + 1), label: names.format(new Date(Date.UTC(2026, i, 1))) }));
}

/** What Save sends from Identity: only the names and language that changed; or the problems, by field. */
export function identityChange(s: OrganisationSettings, v: FormValues): { change: SettingsChange } | { errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const change: SettingsChange = {};
  const name = String(v['name'] ?? '').trim();
  if (!name) errors['name'] = t('ui.records.required', { field: t('ui.admin.settings.name') });
  else if (name !== s.name) change.name = name;
  const legalName = String(v['legalName'] ?? '').trim().replace(/\s+/g, ' ');
  if (!legalName) errors['legalName'] = t('ui.records.required', { field: t('ui.admin.organisation.legalName') });
  else if (legalName.length > 200) errors['legalName'] = t('ui.admin.organisation.tooLong', { max: 200 });
  else if (legalName !== (s.legalName ?? '')) change.legalName = legalName;
  const lang = String(v['defaultLanguage'] ?? '');
  if (lang && lang !== s.defaultLanguage) change.defaultLanguage = lang;
  return Object.keys(errors).length ? { errors } : { change };
}

/** What Save sends from Settings: only the values that changed; or the problems, by field. */
export function settingsChange(s: OrganisationSettings, v: FormValues): { change: SettingsChange } | { errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const change: SettingsChange = {};
  const gb = Number(String(v['quotaGb'] ?? '').trim());
  if (!Number.isFinite(gb) || gb < 0 || String(v['quotaGb'] ?? '').trim() === '') errors['quotaGb'] = t('ui.admin.settings.number');
  else if (Math.abs(gb - s.storage.quotaBytes / GB) >= 0.005) change.storageQuotaBytes = Math.round(gb * GB);
  const rate = Number(String(v['apiRequestsPerMinute'] ?? '').trim());
  if (!Number.isInteger(rate) || rate < 1) errors['apiRequestsPerMinute'] = t('ui.admin.settings.number');
  else if (rate !== s.apiRequestsPerMinute) change.apiRequestsPerMinute = rate;
  const origins = originsOf(String(v['corsOrigins'] ?? ''));
  if ('error' in origins) errors['corsOrigins'] = origins.error;
  else if (origins.list.join('\n') !== (s.corsOrigins ?? []).join('\n')) change.corsOrigins = origins.list;
  const month = Number(v['financialYearStartMonth'] ?? s.financialYearStartMonth);
  if (!s.financialYearFixed && Number.isInteger(month) && month >= 1 && month <= 12 && month !== s.financialYearStartMonth) change.financialYearStartMonth = month;
  const store = String(v['fileStoreConnector'] ?? '').trim();
  if (store && store !== (s.fileStoreConnector ?? '')) change.fileStoreConnector = store;
  return Object.keys(errors).length ? { errors } : { change };
}

/** One exact http or https origin per line, at most ten. */
function originsOf(text: string): { list: string[] } | { error: string } {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length > 10) return { error: t('ui.admin.settings.corsInvalid') };
  const list: string[] = [];
  for (const line of lines) {
    try {
      const url = new URL(line);
      if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.origin !== line) return { error: t('ui.admin.settings.corsInvalid') };
    } catch {
      return { error: t('ui.admin.settings.corsInvalid') };
    }
    if (!list.includes(line)) list.push(line);
  }
  return { list };
}

/** The two sign-in switches the Sign-in methods tab changes. */
export interface SignInSwitches {
  passkeyEnabled: boolean;
  emailCodeEnabled: boolean;
}

/** What the Sign-in methods tab knows about its switches. */
export type SignInSwitchState =
  | { state: 'loading' }
  | { state: 'ready'; switches: SignInSwitches }
  /** The person may not configure sign-in, so the switches are not offered. */
  | { state: 'noaccess' }
  | { state: 'error'; message: string };

/** The message shown after each switch is saved, on and off. */
const SWITCH_NOTICE: Record<keyof SignInSwitches, { on: string; off: string }> = {
  passkeyEnabled: { on: 'ui.admin.settings.passkeyEnabledNotice', off: 'ui.admin.settings.passkeyDisabledNotice' },
  emailCodeEnabled: { on: 'ui.admin.settings.emailCodeEnabledNotice', off: 'ui.admin.settings.emailCodeDisabledNotice' },
};

/**
 * Reads the switches. Without `auth:configure` the server would refuse, so no request is made;
 * a refusal anyway (permissions changed since sign-in) is shown the same way.
 */
export async function loadSignInSwitches(gateway: Pick<AdminGateway, 'signInPolicy'>, mayConfigure: boolean): Promise<SignInSwitchState> {
  if (!mayConfigure) return { state: 'noaccess' };
  try {
    const policy = await gateway.signInPolicy();
    return { state: 'ready', switches: { passkeyEnabled: policy.passkeyEnabled, emailCodeEnabled: policy.emailCodeEnabled } };
  } catch (e) {
    if (asGatewayError(e, '').code === 'forbidden') return { state: 'noaccess' };
    return { state: 'error', message: t('ui.admin.settings.signInLoadError') };
  }
}

/** The switches that differ from what is saved, and only those. This is what `PATCH /api/admin/sign-in` is sent. */
export function signInChange(saved: SignInSwitches, draft: SignInSwitches): SignInMethodsChange {
  const change: SignInMethodsChange = {};
  if (draft.passkeyEnabled !== saved.passkeyEnabled) change.passkeyEnabled = draft.passkeyEnabled;
  if (draft.emailCodeEnabled !== saved.emailCodeEnabled) change.emailCodeEnabled = draft.emailCodeEnabled;
  return change;
}

/**
 * What Save sends, split by endpoint. Organisation settings go to `PUT /api/admin/settings`; the sign-in switches go to
 * `PATCH /api/admin/sign-in`. An empty part means that endpoint is not called. `signIn` is null when the switches are
 * not on the form. A problem is named in `errors` and nothing should be sent until it is fixed.
 */
export function settingsSave(
  s: OrganisationSettings,
  v: FormValues,
  signIn: { saved: SignInSwitches; draft: SignInSwitches } | null,
): { settings: SettingsChange; signIn: SignInMethodsChange; errors: Record<string, string>; changed: SettingsTab[] } {
  const out = allSettingsChange(s, v);
  const methods = signIn ? signInChange(signIn.saved, signIn.draft) : {};
  const changed = new Set(out.changed);
  if (Object.keys(methods).length) changed.add('signIn');
  return { settings: out.change, signIn: methods, errors: out.errors, changed: SETTINGS_TABS.filter((tab) => changed.has(tab)) };
}

/** The notice when Save changed only sign-in switches: one switch says what happened, and both use the general saved message. */
export function signInSavedMessage(change: SignInMethodsChange): string {
  const keys = (Object.keys(change) as (keyof SignInSwitches)[]).filter((key) => change[key] !== undefined);
  if (keys.length !== 1) return t('ui.admin.settings.saved');
  const which = keys[0]!;
  const notice = SWITCH_NOTICE[which];
  return t(change[which] ? notice.on : notice.off);
}
