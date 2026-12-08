import { Injectable, computed, inject, signal } from '@angular/core';
import type { OrganisationSettings } from '../../core/admin/admin';
import { failure } from '../../core/admin/roles';
import { allSettingsChange, emailTemplateValues, identityChange, identityValues, monthOptions, settingsTabOfField, settingsValues, sizeText, storagePercent, type SettingsTab } from '../../core/admin/settings';
import { enterPlaceholder, selectPlaceholder, t } from '../../core/i18n/i18n';
import { languageName } from '../../core/i18n/languages';
import type { FormValues } from '../../core/records/record/forms';
import { Organisation } from '../../services/organisation';
import type { CfFieldDef } from '../../ui/cf-types';
import { AdminBase } from '../admin-store';
/**
 * Organisation settings. The names and default language are on Identity; storage use and quota, API requests per minute and the financial year start are on Settings. Every change is audited.
 */
@Injectable()
export class SettingsStore extends AdminBase {
  private readonly organisation = inject(Organisation);
  readonly settings = signal<OrganisationSettings | null>(null);
  readonly values = signal<FormValues>({});
  readonly errors = signal<Record<string, string>>({});
  readonly loading = signal(true);
  readonly saving = signal(false);
  readonly error = signal('');
  readonly used = computed(() => {
    const s = this.settings();
    return s ? t('ui.admin.settings.used', { used: sizeText(s.storage.usedBytes), quota: sizeText(s.storage.quotaBytes) }) : '';
  });
  readonly percent = computed(() => (this.settings() ? storagePercent(this.settings()!.storage) : 0));
  readonly general = computed<CfFieldDef[]>(() => {
    this.i18n.locale();
    const s = this.settings();
    return [
      { key: 'name', label: t('ui.admin.settings.name'), type: 'text', required: true, readOnly: false, options: [], maxLength: 200, placeholder: enterPlaceholder('ui.admin.settings.name') },
      {
        key: 'legalName',
        label: t('ui.admin.organisation.legalName'),
        type: 'text',
        required: true,
        readOnly: false,
        options: [],
        maxLength: 200,
        hint: t('ui.admin.organisation.legalNameHint'),
        placeholder: enterPlaceholder('ui.admin.organisation.legalName'),
      },
      {
        key: 'defaultLanguage',
        label: t('ui.admin.settings.language'),
        type: 'select',
        required: true,
        readOnly: false,
        options: (s?.languages ?? []).map((l) => ({ key: l, label: languageName(l) })),
        hint: t('ui.admin.settings.languageHint'),
        placeholder: enterPlaceholder('ui.admin.settings.language'),
      },
    ];
  });
  readonly storage = computed<CfFieldDef[]>(() => {
    this.i18n.locale();
    const options = (this.settings()?.fileStoreConnectors ?? []).map((c) => ({ key: c.key, label: c.label }));
    return [
      { key: 'quotaGb', label: t('ui.admin.settings.quota'), type: 'number', required: true, readOnly: false, options: [], placeholder: enterPlaceholder('ui.admin.settings.quota') },
      {
        key: 'fileStoreConnector',
        label: t('ui.admin.settings.fileStore'),
        type: 'select',
        placeholder: selectPlaceholder('ui.admin.settings.fileStore'),
        required: false,
        readOnly: false,
        options: [{ key: '', label: t('ui.admin.settings.fileStoreNone') }, ...options],
        hint: t('ui.admin.settings.fileStoreHint'),
      },
    ];
  });
  readonly api = computed<CfFieldDef[]>(() => {
    this.i18n.locale();
    return [
      { key: 'apiRequestsPerMinute', label: t('ui.admin.settings.apiRate'), type: 'number', required: true, readOnly: false, options: [], placeholder: enterPlaceholder('ui.admin.settings.apiRate') },
      { key: 'corsOrigins', label: t('ui.admin.settings.cors'), type: 'textarea', required: false, readOnly: false, options: [], hint: t('ui.admin.settings.corsHint'), placeholder: enterPlaceholder('ui.admin.settings.cors') },
    ];
  });
  readonly mail = computed<CfFieldDef[]>(() => {
    this.i18n.locale();
    const chosen = String(this.values()['mailConnector'] ?? '');
    const options = [{ key: '', label: t('ui.admin.settings.mailNone') }, ...(this.settings()?.mailConnectors ?? []).map((c) => ({ key: c.key, label: c.label }))];
    const fields: CfFieldDef[] = [
      { key: 'mailConnector', label: t('ui.admin.settings.mailConnector'), type: 'select', required: false, readOnly: false, options, placeholder: selectPlaceholder('ui.admin.settings.mailConnector') },
    ];
    if (chosen) {
      fields.push({
        key: 'mailFrom',
        label: t('ui.admin.settings.mailFrom'),
        type: 'text',
        required: true,
        readOnly: false,
        options: [],
        hint: t('ui.admin.settings.mailFromHint'),
        placeholder: enterPlaceholder('ui.admin.settings.mailFrom'),
      });
    }
    return fields;
  });
  /** The sign-in email templates: one choice per email. A saved template that is no longer published stays visible, so it can be changed. */
  readonly emails = computed<CfFieldDef[]>(() => {
    this.i18n.locale();
    const s = this.settings();
    const options = (s?.emailTemplateOptions ?? []).map((o) => ({ key: o.key, label: o.label }));
    const choice = (key: string, label: string, saved: string | null): CfFieldDef => ({
      key,
      label,
      type: 'select',
      required: false,
      readOnly: false,
      options: [
        { key: '', label: t('ui.admin.settings.emailDefault') },
        ...options,
        ...(saved && !options.some((o) => o.key === saved) ? [{ key: saved, label: t('ui.admin.settings.emailNotPublished', { label: saved }) }] : []),
      ],
    });
    return [
      choice('signInCodeTemplate', t('ui.admin.settings.emailSignInCode'), s?.emailTemplates.sign_in_code ?? null),
      choice('passwordResetTemplate', t('ui.admin.settings.emailPasswordReset'), s?.emailTemplates.password_reset ?? null),
      choice('inviteTemplate', t('ui.admin.settings.emailInvite'), s?.emailTemplates.invite ?? null),
    ];
  });
  /** The financial year start month as people read it, for the read-only books card. */
  readonly fyMonthLabel = computed(() => {
    const s = this.settings();
    if (!s) return '';
    const month = monthOptions().find((o) => o.key === String(s.financialYearStartMonth));
    return month?.label ?? '';
  });
  readonly finance = computed<CfFieldDef[]>(() => {
    this.i18n.locale();
    const fixed = this.settings()?.financialYearFixed ?? false;
    return [
      {
        key: 'financialYearStartMonth',
        label: t('ui.admin.settings.fyStart'),
        type: 'select',
        required: true,
        readOnly: fixed,
        options: monthOptions(),
        hint: t(fixed ? 'ui.admin.settings.fyStartFixed' : 'ui.admin.settings.fyStartHint'),
        placeholder: enterPlaceholder('ui.admin.settings.fyStart'),
      },
    ];
  });

  /** The tab on show. */
  readonly tab = signal<SettingsTab>('storage');
  /** What Save would send now, from every tab. */
  private readonly pending = computed(() => {
    const s = this.settings();
    return s ? allSettingsChange(s, this.values()) : null;
  });
  /** The tabs with an edit that is not saved yet. */
  readonly edited = computed<SettingsTab[]>(() => this.pending()?.changed ?? []);
  readonly dirty = computed(() => this.edited().length > 0);

  constructor() {
    super();
    void this.load();
  }

  showTab(tab: SettingsTab): void {
    this.tab.set(tab);
  }

  /** Puts every tab back to what is saved. */
  reset(): void {
    const s = this.settings();
    if (!s || this.saving()) return;
    this.errors.set({});
    this.use(s);
  }

  /** Saves the edits from every tab in one request. A tab with a problem is shown and nothing is saved. */
  async saveAll(): Promise<void> {
    const s = this.settings();
    if (!s || this.saving()) return;
    const out = allSettingsChange(s, this.values());
    if (Object.keys(out.errors).length) {
      this.errors.set(out.errors);
      const tabs = Object.keys(out.errors).map(settingsTabOfField);
      const first = tabs.find((tab): tab is SettingsTab => tab !== null);
      if (first && !tabs.includes(this.tab())) this.tab.set(first);
      return;
    }
    this.errors.set({});
    if (!Object.keys(out.change).length) return;
    this.saving.set(true);
    try {
      this.use(await this.gateway.saveSettings(out.change));
      this.show({ ok: true, message: t('ui.admin.settings.saved') });
    } catch (e) {
      this.show({ ok: false, message: failure(e) });
    } finally {
      this.saving.set(false);
    }
  }

  async load(): Promise<void> {
    this.loading.set(true);
    try {
      this.use(await this.gateway.settings());
      this.error.set('');
    } catch (e) {
      this.error.set(failure(e));
    } finally {
      this.loading.set(false);
    }
  }

  /** Saves the Identity screen: the names and the default language. The Settings screen saves through `saveAll`. */
  async saveIdentity(): Promise<void> {
    const s = this.settings();
    if (!s || this.saving()) return;
    const out = identityChange(s, this.values());
    if ('errors' in out) return this.errors.set(out.errors);
    this.errors.set({});
    if (!Object.keys(out.change).length) return;
    this.saving.set(true);
    try {
      this.use(await this.gateway.saveSettings(out.change));
      if (out.change.name) void this.organisation.refresh();
      this.show({ ok: true, message: t('ui.admin.settings.saved') });
    } catch (e) {
      this.show({ ok: false, message: failure(e) });
    } finally {
      this.saving.set(false);
    }
  }

  private use(s: OrganisationSettings): void {
    this.settings.set(s);
    this.values.set({ ...identityValues(s), ...settingsValues(s), ...emailTemplateValues(s) });
  }
}
