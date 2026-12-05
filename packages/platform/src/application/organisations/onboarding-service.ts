import {
  duplicateRegistrations,
  isTimezone,
  knownKeys,
  organisationCode,
  parseAddress,
  parseContact,
  parseRegistration,
  type OrganisationAddress,
  type OrganisationContact,
  type RegistrationInput,
} from '../../domain/organisations/organisation.js';
import { effectiveOnboardingState, NOT_PROVISIONABLE } from '../../domain/organisations/onboarding-state.js';
import {
  type ApprovalDecision, type InvitationState, type OnboardingRow, type OnboardingState, type OperatorAuditActor, type OrganisationLifecycle, type TenantStatus,
} from '../../domain/organisations/ports/organisation-directory.js';
import { createHash } from 'node:crypto';
import type { TenantContext } from '../../domain/ports/tenant-context.js';
import { SYSTEM_ACTOR_PREFIX, systemActor } from '../../domain/system-actor.js';
import { conflict, forbidden, notFound, PlatformError, validationFailed, type FieldIssue } from '@onengo/kernel/errors';
import type { Logger } from '@onengo/kernel/ports';
import type { TransactionManager } from '../../domain/ports/transaction.js';
import { isFiscalYearKey } from '../../domain/ledger/fiscal-year.js';
import { stableStringify } from '../../runtime/definitions/definition-service.js';
import { SHIPPED_LOCALES } from '../../runtime/definitions/messages.js';
import type { ModuleManifest } from '../../runtime/definitions/types.js';
import type { FiscalYearOpener, ModuleEnabler, OnboardingIdentity } from './ports/organisation-ports.js';
import type { OnboardingStore } from './ports/onboarding-store.js';

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,99}$/;
const OPERATOR = /^[A-Za-z0-9][A-Za-z0-9._@+-]{2,119}$/;
const REGION = /^[a-z][a-z0-9-]{1,39}$/;
const MODULE_KEY = /^[a-z][a-z0-9-]{0,39}$/;
/** A receipt number is `<prefix>/<year>/<seq>`, so the prefix cannot hold `/`. */
const RECEIPT_PREFIX = /^[A-Z0-9][A-Z0-9-]{0,11}$/;
const MAX_REGISTRATIONS = 20;

/** At least this many active operators must hold Onboard before a new organisation needs a second person's approval. */
export const ONBOARDING_APPROVAL_THRESHOLD = 2;
/** How long a request waits for approval before it lapses. */
export const ONBOARDING_APPROVAL_HOURS = 7 * 24;

export const ADMINISTRATOR_ROLE = { key: 'admin', label: 'Organisation administrator', permissions: ['*'] };

/** In order; a request records the last one it finished and resumes after it. */
export const ONBOARDING_STEPS = ['requested', 'tenant', 'profile', 'administrator-role', 'modules', 'receipt-prefix', 'fiscal-year', 'administrator', 'readiness', 'active'] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

/** The validated onboarding request, as stored with it. */
export interface OnboardingPlan {
  requestId: string;
  organisation: {
    code: string;
    displayName: string;
    legalName: string;
    contact: OrganisationContact;
    address: OrganisationAddress;
    timezone: string;
    defaultLanguage: string;
    region: string;
    registrations: RegistrationInput[];
  };
  administrator: { name: string; email: string };
  modules: string[];
  financialYear: { startMonth: number; current: string };
  receiptPrefix: string | null;
}

export interface OnboardingOutcome {
  requestId: string;
  code: string;
  organisationId: string | null;
  /**
   * `valid`: checked only, nothing written. `awaiting_approval`: recorded, and no organisation exists until a second
   * operator approves. `rejected`, `cancelled` and `expired` ended a request that never made one.
   */
  status: TenantStatus | 'not_created' | 'valid' | Exclude<OnboardingState, 'provisioning' | 'provisioning_failed' | 'active'>;
  step: string;
  invitation: InvitationState;
  failure: { code: string; message: string } | null;
  /** When a request that is waiting for approval lapses; null otherwise. */
  approvalExpiresAt: string | null;
}

/** How a request that is not waiting reads in the refusal an operator sees. */
const STATE_WORDS: Record<OnboardingState, string> = {
  awaiting_approval: 'waiting for approval',
  provisioning: 'being created',
  provisioning_failed: 'failed and can be retried',
  active: 'already created',
  rejected: 'rejected',
  cancelled: 'withdrawn',
  expired: 'expired',
};

/** Finds a shipped module the deploy step has published. */
export type ShippedModules = (key: string) => Promise<ModuleManifest | undefined>;

/** Validates an internal operator audit label; never a tenant actor. */
export function operatorId(raw: string | undefined): string {
  const id = raw?.trim() ?? '';
  if (!OPERATOR.test(id)) throw validationFailed('The operator audit identity must be 3 to 120 letters, digits or . _ @ + -.');
  return id;
}

/** Test/deployment compatibility actor; serving requests use a verified OperatorPrincipal. */
export function legacyOperatorActor(raw: string | undefined, permission: string): OperatorAuditActor {
  return {
    display: operatorId(raw),
    operatorId: null,
    issuer: null,
    subject: null,
    permission,
    authTime: null,
    assurance: null,
    amr: null,
    acr: null,
    sessionId: null,
    stepUpId: null,
  };
}

const operatorActor = (operator: OperatorAuditActor | string, permission: string) =>
  typeof operator === 'string' ? legacyOperatorActor(operator, permission) : operator;

class ReadinessFailed extends PlatformError {
  constructor(readonly checks: string[]) {
    super('rule_violation', `Setup is not complete: ${checks.join(', ')}.`);
  }
}

function plainText(value: unknown, path: string, issues: FieldIssue[], max: number, label: string): string {
  const v = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  if (!v) issues.push({ path, message: `${label} is required.` });
  else if (v.length > max) issues.push({ path, message: `${label} is at most ${max} characters.` });
  return v;
}

/**
 * The only service that creates organisations. One approved request creates
 * exactly one organisation, with its profile, administrator role, modules,
 * financial year and primary administrator, in resumable steps: each step is
 * safe to run again, and the request records the last one finished. Running
 * the same request again resumes it, or returns the organisation it made.
 * Nothing here is reachable over HTTP: the operator command calls it.
 */
export class OrganisationOnboardingService {
  constructor(
    private readonly transactions: TransactionManager,
    private readonly store: OnboardingStore,
    private readonly organisations: OrganisationLifecycle,
    private readonly definitions: ModuleEnabler,
    private readonly identity: OnboardingIdentity,
    private readonly ledger: FiscalYearOpener,
    private readonly modules: ShippedModules,
    private readonly logger: Logger,
    /** Every module this installation ships and has published, for the pick-list. Without it the list is empty. */
    private readonly catalogue?: () => Promise<ModuleManifest[]>,
  ) {}

  /** Checks the whole request before anything is written; every problem comes back as a field issue. */
  async validate(input: unknown): Promise<OnboardingPlan> {
    const issues: FieldIssue[] = [];
    if (!knownKeys(input, '', ['requestId', 'organisation', 'administrator', 'modules', 'financialYear', 'receiptPrefix'], issues)) {
      throw validationFailed('The onboarding request is not valid.', issues);
    }
    const requestId = typeof input.requestId === 'string' ? input.requestId.trim() : '';
    if (!REQUEST_ID.test(requestId)) issues.push({ path: 'requestId', message: 'An approved request id of 3 to 100 letters, digits or . _ : -.' });

    const o = input.organisation;
    const org = knownKeys(o, 'organisation', ['code', 'displayName', 'legalName', 'contact', 'address', 'timezone', 'defaultLanguage', 'region', 'registrations'], issues)
      ? o
      : ({} as Record<string, unknown>);
    const code = organisationCode(org.code);
    if (!code) {
      issues.push({ path: 'organisation.code', message: 'An organisation code of 3 to 40 lowercase letters, digits or single dashes, starting with a letter; some words are reserved.' });
    }
    const displayName = plainText(org.displayName, 'organisation.displayName', issues, 120, 'The display name');
    const legalName = plainText(org.legalName, 'organisation.legalName', issues, 200, 'The legal name');
    const contact = parseContact(org.contact, 'organisation.contact', issues, true);
    const address = parseAddress(org.address, 'organisation.address', issues);
    const timezone = typeof org.timezone === 'string' ? org.timezone.trim() : '';
    if (!isTimezone(timezone)) issues.push({ path: 'organisation.timezone', message: 'A time zone such as Asia/Kolkata.' });
    const defaultLanguage = typeof org.defaultLanguage === 'string' ? org.defaultLanguage : '';
    if (!(SHIPPED_LOCALES as readonly string[]).includes(defaultLanguage)) {
      issues.push({ path: 'organisation.defaultLanguage', message: `One of ${SHIPPED_LOCALES.join(', ')}.` });
    }
    const region = typeof org.region === 'string' ? org.region.trim() : '';
    if (!REGION.test(region)) issues.push({ path: 'organisation.region', message: 'The hosting region, e.g. asia-south1.' });
    const registrations: (RegistrationInput | null)[] = [];
    if (org.registrations !== undefined) {
      if (!Array.isArray(org.registrations) || org.registrations.length > MAX_REGISTRATIONS) {
        issues.push({ path: 'organisation.registrations', message: `A list of at most ${MAX_REGISTRATIONS} registrations.` });
      } else {
        org.registrations.forEach((r, i) => registrations.push(parseRegistration(r, `organisation.registrations[${i}]`, issues)));
        issues.push(...duplicateRegistrations(registrations, 'organisation.registrations'));
      }
    }

    const a = input.administrator;
    const admin = knownKeys(a, 'administrator', ['name', 'email'], issues) ? a : ({} as Record<string, unknown>);
    const adminName = plainText(admin.name, 'administrator.name', issues, 120, 'The administrator’s name');
    const adminEmail = typeof admin.email === 'string' ? admin.email.trim().toLowerCase() : '';
    if (!EMAIL.test(adminEmail) || adminEmail.length > 254) issues.push({ path: 'administrator.email', message: 'A valid email address.' });

    const modules: string[] = [];
    const manifests: ModuleManifest[] = [];
    if (!Array.isArray(input.modules) || input.modules.length > 20) {
      issues.push({ path: 'modules', message: 'A list of shipped module keys, possibly empty.' });
    } else {
      for (const [i, key] of input.modules.entries()) {
        const manifest = typeof key === 'string' && MODULE_KEY.test(key) ? await this.modules(key) : undefined;
        if (!manifest) issues.push({ path: `modules[${i}]`, message: 'Not a module this installation ships and has published.' });
        else if (modules.includes(manifest.key)) issues.push({ path: `modules[${i}]`, message: 'Listed twice.' });
        else {
          modules.push(manifest.key);
          manifests.push(manifest);
        }
      }
      for (const [i, m] of manifests.entries()) {
        for (const dep of m.dependsOn ?? []) {
          if (!modules.includes(dep)) issues.push({ path: `modules[${i}]`, message: `Needs the module '${dep}' too.` });
        }
      }
    }

    const fy = input.financialYear;
    const year = knownKeys(fy, 'financialYear', ['startMonth', 'current'], issues) ? fy : ({} as Record<string, unknown>);
    const startMonth = year.startMonth;
    const monthOk = typeof startMonth === 'number' && Number.isInteger(startMonth) && startMonth >= 1 && startMonth <= 12;
    if (!monthOk) issues.push({ path: 'financialYear.startMonth', message: 'The month the financial year starts, 1 (January) to 12.' });
    const current = typeof year.current === 'string' ? year.current : '';
    if (monthOk && !isFiscalYearKey(current, startMonth)) {
      issues.push({ path: 'financialYear.current', message: startMonth === 1 ? 'The year to open, e.g. 2026.' : 'The year to open, e.g. 2026-27.' });
    }

    let receiptPrefix: string | null = null;
    if (input.receiptPrefix !== undefined && input.receiptPrefix !== null) {
      receiptPrefix = typeof input.receiptPrefix === 'string' ? input.receiptPrefix.trim().toUpperCase() : '';
      if (!RECEIPT_PREFIX.test(receiptPrefix)) issues.push({ path: 'receiptPrefix', message: '1 to 12 capital letters, digits or dashes, starting with a letter or digit.' });
      else if (!manifests.some((m) => m.setup?.receiptSeries?.length)) issues.push({ path: 'receiptPrefix', message: 'None of the modules issues receipts.' });
    }

    if (code && REQUEST_ID.test(requestId) && (await this.organisations.codeTaken(code, requestId))) {
      issues.push({ path: 'organisation.code', message: 'Another organisation or onboarding request already uses this code.' });
    }
    if (issues.length) throw validationFailed('The onboarding request is not valid.', issues);
    return {
      requestId,
      organisation: {
        code: code!,
        displayName,
        legalName,
        contact,
        address: address!,
        timezone,
        defaultLanguage,
        region,
        registrations: registrations as RegistrationInput[],
      },
      administrator: { name: adminName, email: adminEmail },
      modules,
      financialYear: { startMonth: startMonth as number, current },
      receiptPrefix,
    };
  }

  /**
   * Whether a new organisation must be approved by a second operator: two or more active operators hold Onboard,
   * so one can ask and another can decide. With fewer, nobody else could approve, so the request goes straight
   * through (the console then asks the one operator for a reason and a fresh step-up instead).
   */
  async needsApproval(): Promise<boolean> {
    return (await this.organisations.operatorsWith('onboard')) >= ONBOARDING_APPROVAL_THRESHOLD;
  }

  /**
   * Records the request, and either waits for a second operator or provisions it. The same request id with
   * different contents is refused. A request that waits creates nothing until another operator approves it.
   * `validateOnly` checks the request and writes nothing.
   */
  async onboard(operator: OperatorAuditActor | string, input: unknown, options: { validateOnly?: boolean; reason?: string } = {}): Promise<OnboardingOutcome> {
    const op = operatorActor(operator, 'onboard');
    const plan = await this.validate(input);
    if (options.validateOnly) {
      return { requestId: plan.requestId, code: plan.organisation.code, organisationId: null, status: 'valid', step: 'none', invitation: 'pending', failure: null, approvalExpiresAt: null };
    }
    const digest = createHash('sha256').update(stableStringify(plan)).digest('hex');
    const existing = await this.organisations.onboarding(plan.requestId);
    if (existing && existing.input_sha256 !== digest) throw conflict(`Request ${plan.requestId} was already used for a different onboarding request.`);
    if (existing) return this.run(op, existing);
    const reason = typeof options.reason === 'string' && options.reason.trim() ? options.reason.trim() : undefined;
    if (reason && reason.length > 500) throw validationFailed('The reason is at most 500 characters.', [{ path: 'reason', message: 'At most 500 characters.' }]);
    const waits = await this.needsApproval();
    const row = await this.organisations.startOnboarding({
      requestId: plan.requestId, code: plan.organisation.code, input: plan, inputSha256: digest, operator: op,
      ...(waits ? { approval: { expiresAt: new Date(Date.now() + ONBOARDING_APPROVAL_HOURS * 3_600_000) } } : {}),
      ...(reason ? { reason } : {}),
    });
    return waits ? this.outcome(row.request_id) : this.run(op, row);
  }

  /** A different operator than the one who asked agrees. Approving is what creates the organisation. */
  async approve(operator: OperatorAuditActor | string, requestId: string, note?: string): Promise<OnboardingOutcome> {
    const op = operatorActor(operator, 'onboard');
    const row = await this.decide(op, requestId, 'approved', this.optionalNote(note));
    return this.run(op, row);
  }

  /** A different operator than the one who asked turns the request down. The organisation is never created. */
  async reject(operator: OperatorAuditActor | string, requestId: string, reasonText: string): Promise<OnboardingOutcome> {
    const op = operatorActor(operator, 'onboard');
    const issues: FieldIssue[] = [];
    const reason = this.reasonOf(reasonText, issues);
    if (issues.length) throw validationFailed('Give the reason, which is kept in the audit.', issues);
    await this.decide(op, requestId, 'rejected', reason);
    return this.outcome(requestId);
  }

  /** The operator who asked takes the request back before anyone decides. */
  async cancel(operator: OperatorAuditActor | string, requestId: string): Promise<OnboardingOutcome> {
    const op = operatorActor(operator, 'onboard');
    await this.decide(op, requestId, 'cancelled', null);
    return this.outcome(requestId);
  }

  /** Resumes a failed or interrupted request. */
  async retry(operator: OperatorAuditActor | string, requestId: string): Promise<OnboardingOutcome> {
    const op = operatorActor(operator, 'retry');
    const row = REQUEST_ID.test(requestId) ? await this.organisations.onboarding(requestId) : undefined;
    if (!row) throw notFound(`There is no onboarding request ${requestId}.`);
    return this.run(op, row);
  }

  /** The choices an onboarding form offers: the modules this installation can enable. */
  async options(): Promise<{ modules: { key: string; label: string; description: string | null; dependsOn: string[] }[]; languages: string[] }> {
    const all = this.catalogue ? await this.catalogue() : [];
    return {
      languages: [...SHIPPED_LOCALES],
      modules: all
        .map((m) => ({ key: m.key, label: m.label, description: m.description ?? null, dependsOn: m.dependsOn ?? [] }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    };
  }

  /** Whether `raw` can be the code of a new organisation. `requestId` names the request that already holds it, if any. */
  async checkCode(raw: string, requestId = ''): Promise<{ code: string; available: boolean; reason: string | null }> {
    const code = organisationCode(raw);
    const shown = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!code) {
      return { code: shown, available: false, reason: 'A code of 3 to 40 lowercase letters, digits or single dashes, starting with a letter. Some words are reserved.' };
    }
    if (await this.organisations.codeTaken(code, requestId)) {
      return { code, available: false, reason: 'Another organisation or onboarding request already uses this code.' };
    }
    return { code, available: true, reason: null };
  }

  /**
   * A one-use link for the first administrator to set their own password, for the common case where a new
   * organisation has no email connector yet. It is returned to the operator and never stored or sent; the audit
   * records that one was made, not what it was. Refused once the administrator has a password.
   */
  async issueAdministratorLink(
    operator: OperatorAuditActor | string,
    requestId: string,
  ): Promise<{ path: string; expiresInMinutes: number; administrator: { name: string; email: string } }> {
    const op = operatorActor(operator, 'onboard');
    const row = REQUEST_ID.test(requestId) ? await this.organisations.onboarding(requestId) : undefined;
    if (!row) throw notFound(`There is no onboarding request ${requestId}.`);
    if (row.state !== 'active' || !row.tenant_id || !row.administrator_id) throw conflict('The organisation is not open yet. Retry the request first.');
    const org = await this.organisations.organisation(row.organisation_code);
    if (org?.status !== 'active') throw conflict('A link can be made only while the organisation is active.');
    const link = await this.identity.issueInviteLink({ tenantId: row.tenant_id, actor: systemActor('onboarding') }, row.administrator_id);
    // The request now shows a link was made. The audit entry records that, never the link.
    await this.organisations.recordInvitation(requestId, op, 'sent');
    return { path: link.path, expiresInMinutes: link.expiresInMinutes, administrator: { name: link.displayName, email: link.email } };
  }
  /**
   * Corrects an open organisation's names or contact details. A field left out keeps its value; an empty phone or
   * website clears it. The platform audit records which fields changed and why, never the values.
   */
  async updateProfile(
    operator: OperatorAuditActor | string,
    code: string,
    change: { displayName?: string; legalName?: string; email?: string | null; phone?: string | null; website?: string | null; reason: string },
  ): Promise<void> {
    const op = operatorActor(operator, 'onboard');
    const issues: FieldIssue[] = [];
    const reason = this.reasonOf(change.reason, issues);
    const names: { name?: string; legalName?: string } = {};
    if (change.displayName !== undefined) names.name = plainText(change.displayName, 'displayName', issues, 120, 'The display name');
    if (change.legalName !== undefined) names.legalName = plainText(change.legalName, 'legalName', issues, 200, 'The legal name');
    const org = await this.changeable(code);
    const before = await this.transactions.withTenant(org.id, (tx) => this.store.readProfile(tx));
    const touched = (['email', 'phone', 'website'] as const).filter((field) => change[field] !== undefined);
    const blank = (value: string | null | undefined): string | null => (typeof value === 'string' && !value.trim() ? null : value ?? null);
    const merged = {
      email: change.email !== undefined ? blank(change.email) : before.contact.email,
      phone: change.phone !== undefined ? blank(change.phone) : before.contact.phone,
      website: change.website !== undefined ? blank(change.website) : before.contact.website,
    };
    const contact = touched.length ? parseContact(merged, 'contact', issues, true) : before.contact;
    if (!touched.length && !Object.keys(names).length && !issues.length) issues.push({ path: '', message: 'Change at least one name or contact detail.' });
    if (issues.length) throw validationFailed('The organisation details are not valid.', issues);
    const actorId = `${SYSTEM_ACTOR_PREFIX}operator:${op.operatorId ?? op.display}`;
    if (touched.length) {
      await this.transactions.withTenant(org.id, async (tx) => {
        await this.store.writeProfile(tx, actorId, { contact, address: before.address, timezone: before.timezone });
        await this.store.audit(tx, {
          actorId,
          action: 'organisation.profile.changed',
          entity: 'tenant',
          entityId: org.id,
          before: { contact: before.contact },
          after: { contact },
        });
      });
    }
    if (Object.keys(names).length) await this.organisations.rename(org.id, names);
    await this.organisations.recordChange(org.id, op, 'organisation.profile.changed', {
      fields: [...(names.name ? ['displayName'] : []), ...(names.legalName ? ['legalName'] : []), ...touched],
      reason,
    });
  }

  /** Switches on more modules for an active organisation. Each needs every module it depends on, now or already on. */
  async addModules(operator: OperatorAuditActor | string, code: string, keys: unknown, reasonText: string): Promise<{ added: string[] }> {
    const op = operatorActor(operator, 'onboard');
    const issues: FieldIssue[] = [];
    const reason = this.reasonOf(reasonText, issues);
    const requested: string[] = [];
    const manifests = new Map<string, ModuleManifest>();
    if (!Array.isArray(keys) || !keys.length || keys.length > 20) issues.push({ path: 'modules', message: 'Choose between 1 and 20 modules.' });
    else {
      for (const [i, key] of keys.entries()) {
        const manifest = typeof key === 'string' && MODULE_KEY.test(key) ? await this.modules(key) : undefined;
        if (!manifest) issues.push({ path: `modules[${i}]`, message: 'Not a module this installation ships and has published.' });
        else if (requested.includes(manifest.key)) issues.push({ path: `modules[${i}]`, message: 'Listed twice.' });
        else {
          requested.push(manifest.key);
          manifests.set(manifest.key, manifest);
        }
      }
    }
    const org = await this.changeable(code);
    if (org.status !== 'active') issues.push({ path: 'modules', message: 'Modules can be added only to an active organisation.' });
    const ctx: TenantContext = { tenantId: org.id, actor: systemActor('onboarding') };
    const enabled = await this.transactions.withTenant(org.id, (tx) => this.store.enabledModules(tx));
    for (const key of requested) {
      if (enabled.includes(key)) issues.push({ path: 'modules', message: `'${key}' is already on.` });
      for (const dep of manifests.get(key)?.dependsOn ?? []) {
        if (!enabled.includes(dep) && !requested.includes(dep)) issues.push({ path: 'modules', message: `'${key}' needs the module '${dep}' too.` });
      }
    }
    if (issues.length) throw validationFailed('The modules cannot be added.', issues);
    // A module goes on after the modules it depends on.
    const added: string[] = [];
    const waiting = [...requested];
    try {
      while (waiting.length) {
        const index = waiting.findIndex((key) => (manifests.get(key)?.dependsOn ?? []).every((dep) => enabled.includes(dep) || added.includes(dep)));
        const key = waiting.splice(index === -1 ? 0 : index, 1)[0]!;
        await this.definitions.enableModule(ctx, manifests.get(key)!);
        added.push(key);
      }
    } finally {
      if (added.length) await this.organisations.recordChange(org.id, op, 'organisation.modules.added', { modules: added, reason });
    }
    return { added };
  }
  // --------------------------------------------------------------- internals

  private reasonOf(raw: unknown, issues: FieldIssue[]): string {
    const reason = typeof raw === 'string' ? raw.trim() : '';
    if (!reason) issues.push({ path: 'reason', message: 'Give the reason, which is kept in the audit.' });
    else if (reason.length > 500) issues.push({ path: 'reason', message: 'The reason is at most 500 characters.' });
    return reason;
  }

  /** An organisation that exists and is not closed, found by code. */
  private async changeable(code: string) {
    const org = await this.organisations.organisation(typeof code === 'string' ? code.trim().toLowerCase() : '');
    if (!org) throw notFound('There is no such organisation.');
    if (org.status === 'closed') throw conflict('A closed organisation cannot be changed.');
    return org;
  }

  private optionalNote(raw: unknown): string | null {
    const note = typeof raw === 'string' ? raw.trim() : '';
    if (note.length > 500) throw validationFailed('The note is at most 500 characters.', [{ path: 'reason', message: 'At most 500 characters.' }]);
    return note || null;
  }

  /** Records a decision on a waiting request and turns each way it can be refused into the error an operator reads. */
  private async decide(op: OperatorAuditActor, requestId: string, decision: ApprovalDecision, reason: string | null): Promise<OnboardingRow> {
    if (!REQUEST_ID.test(requestId)) throw notFound(`There is no onboarding request ${requestId}.`);
    const result = await this.organisations.decideApproval(requestId, op, decision, reason);
    switch (result.result) {
      case 'decided': return result.row;
      case 'not_found': throw notFound(`There is no onboarding request ${requestId}.`);
      case 'not_waiting': throw conflict(`This request is not waiting for approval; it is ${STATE_WORDS[result.state]}.`);
      case 'expired': throw conflict('This request waited past its time and has lapsed.');
      case 'same_person': throw forbidden('A new organisation must be approved by a different operator than the one who asked.');
      case 'not_requester': throw forbidden('Only the operator who asked can withdraw the request.');
    }
  }

  private async run(op: OperatorAuditActor, row: OnboardingRow): Promise<OnboardingOutcome> {
    // A request that waits for approval, or ended without one, creates nothing, however it is asked to run.
    if (NOT_PROVISIONABLE.includes(row.state)) return this.outcome(row.request_id);
    let plan = row.input as OnboardingPlan;
    if (row.state !== 'active') {
      if (row.state === 'provisioning_failed') await this.organisations.resume(row.request_id, op);
      let tenantId = row.tenant_id;
      let administratorId = row.administrator_id;
      let step = row.step as OnboardingStep;
      try {
        for (const next of ONBOARDING_STEPS.slice(ONBOARDING_STEPS.indexOf(step) + 1)) {
          step = next;
          if (next === 'tenant') {
            tenantId = await this.organisations.createTenant(row.request_id, op, {
              key: plan.organisation.code,
              name: plan.organisation.displayName,
              legalName: plan.organisation.legalName,
              region: plan.organisation.region,
              defaultLanguage: plan.organisation.defaultLanguage,
            });
            continue;
          }
          if (next === 'active') {
            await this.organisations.activate(row.request_id, op);
            this.logger.log('INFO', 'organisation activated', { requestId: row.request_id, tenantId: tenantId! });
            continue;
          }
          const ctx: TenantContext = { tenantId: tenantId!, actor: systemActor('onboarding') };
          const changes: { input?: OnboardingPlan; administratorId?: string } = {};
          if (next === 'profile') {
            await this.saveProfile(ctx, plan);
            plan = this.minimised(plan);
            changes.input = plan;
          } else if (next === 'administrator-role') await this.identity.upsertRole(ctx, ADMINISTRATOR_ROLE);
          else if (next === 'modules') await this.enableModules(ctx, plan);
          else if (next === 'receipt-prefix') await this.applyReceiptPrefix(ctx, plan);
          else if (next === 'fiscal-year') await this.openFiscalYear(ctx, plan);
          else if (next === 'administrator') administratorId = changes.administratorId = await this.addAdministrator(ctx, plan);
          else if (next === 'readiness') {
            const failing = await this.readiness(ctx, plan, administratorId!);
            if (failing.length) throw new ReadinessFailed(failing);
          }
          await this.organisations.recordStep(row.request_id, op, next, changes);
          this.logger.log('INFO', 'onboarding step finished', { requestId: row.request_id, tenantId: tenantId!, step: next });
        }
      } catch (error) {
        const code = error instanceof ReadinessFailed ? 'readiness' : error instanceof PlatformError ? error.code : 'internal';
        const message = error instanceof PlatformError ? error.message : 'Provisioning stopped unexpectedly. Retry the request; finished steps are not repeated.';
        this.logger.log('ERROR', 'Provisioning failed', { requestId: row.request_id, tenantId: tenantId ?? '', step, code }, error instanceof PlatformError ? undefined : error);
        await this.organisations.recordFailure(row.request_id, op, code, message);
        return this.outcome(row.request_id);
      }
    }
    // Nothing is emailed: a new organisation has no email connector. The operator gives the first administrator a
    // set-password link with `issueAdministratorLink`.
    return this.outcome(row.request_id);
  }

  private async outcome(requestId: string): Promise<OnboardingOutcome> {
    const row = (await this.organisations.onboarding(requestId))!;
    const tenant = row.tenant_id ? await this.organisations.organisation(row.organisation_code) : undefined;
    const state = effectiveOnboardingState(row);
    return {
      requestId,
      code: row.organisation_code,
      organisationId: row.tenant_id,
      status: state === 'awaiting_approval' || state === 'rejected' || state === 'cancelled' || state === 'expired' ? state : tenant?.status ?? 'not_created',
      step: row.step,
      invitation: row.invitation,
      failure: row.failure_code ? { code: row.failure_code, message: row.failure_message ?? '' } : null,
      approvalExpiresAt: state === 'awaiting_approval' && row.approval_expires_at ? new Date(row.approval_expires_at).toISOString() : null,
    };
  }

  /** Once saved in the organisation, the contact, address and registrations are not kept in the request as well. */
  private minimised(plan: OnboardingPlan): OnboardingPlan {
    return {
      ...plan,
      organisation: {
        ...plan.organisation,
        contact: { email: null, phone: null, website: null },
        address: { line1: '', line2: null, city: '', state: null, postalCode: '', country: plan.organisation.address.country },
        registrations: [],
      },
    };
  }

  private async saveProfile(ctx: TenantContext, plan: OnboardingPlan): Promise<void> {
    await this.transactions.withTenant(ctx.tenantId, async (tx) => {
      const o = plan.organisation;
      await this.store.writeProfile(tx, ctx.actor.id, { contact: o.contact, address: o.address, timezone: o.timezone });
      for (const r of o.registrations) await this.store.addRegistration(tx, ctx.actor.id, r);
      await this.store.audit(tx, {
        actorId: ctx.actor.id,
        action: 'organisation.profile.changed',
        entity: 'tenant',
        entityId: ctx.tenantId,
        after: { registrations: o.registrations.length },
      });
    });
  }

  private async manifest(key: string): Promise<ModuleManifest> {
    const manifest = await this.modules(key);
    if (!manifest) throw validationFailed(`The module '${key}' is no longer published by this installation.`);
    return manifest;
  }

  private async enableModules(ctx: TenantContext, plan: OnboardingPlan): Promise<void> {
    for (const key of plan.modules) await this.definitions.enableModule(ctx, await this.manifest(key));
  }

  /** The shipped files keep their prefix; the organisation's own series rows take the requested one while nothing is numbered yet. */
  private async applyReceiptPrefix(ctx: TenantContext, plan: OnboardingPlan): Promise<void> {
    if (!plan.receiptPrefix) return;
    const series: string[] = [];
    for (const key of plan.modules) series.push(...((await this.manifest(key)).setup?.receiptSeries ?? []).map((s) => s.key));
    if (!series.length) return;
    await this.transactions.withTenant(ctx.tenantId, async (tx) => {
      const changed = await this.store.setReceiptPrefix(tx, plan.receiptPrefix!, series);
      await this.store.audit(tx, {
        actorId: ctx.actor.id,
        action: 'receipt_series.prefix.set',
        entity: 'receipt',
        entityId: null,
        after: { prefix: plan.receiptPrefix, series: changed },
      });
    });
  }

  /** Sets the organisation's start month (D10) before the year opens, which fixes it. */
  private async openFiscalYear(ctx: TenantContext, plan: OnboardingPlan): Promise<void> {
    await this.transactions.withTenant(ctx.tenantId, async (tx) => {
      if (!(await this.store.fiscalYearOpened(tx, plan.financialYear.current))) await this.store.setFiscalYearStart(tx, plan.financialYear.startMonth, ctx.actor.id);
      await this.ledger.openFiscalYear(tx, ctx.actor, plan.financialYear.current);
    });
  }

  /** Creates the account or reuses the one with this email; membership and the role are only in the new organisation. */
  private async addAdministrator(ctx: TenantContext, plan: OnboardingPlan): Promise<string> {
    return this.identity.addMember(ctx, { email: plan.administrator.email, displayName: plan.administrator.name, roles: [ADMINISTRATOR_ROLE.key] });
  }

  /** What must hold before the organisation opens for sign-in; the keys of the checks that fail. */
  async readiness(ctx: TenantContext, plan: OnboardingPlan, administratorId: string): Promise<string[]> {
    const series: string[] = [];
    for (const key of plan.modules) series.push(...((await this.manifest(key)).setup?.receiptSeries ?? []).map((s) => s.key));
    const facts = await this.transactions.withTenant(ctx.tenantId, (tx) =>
      this.store.readiness(tx, {
        administratorRole: ADMINISTRATOR_ROLE.key,
        administratorId,
        modules: plan.modules.length > 0,
        series,
        fiscalYear: plan.financialYear.current,
      }),
    );
    const { tenant, profile, enabledModules, presentSeries } = facts;
    const failing: string[] = [];
    if (!tenant?.name || !tenant.legal_name) failing.push('identity');
    if (!profile?.email || !profile.address_line1 || !profile.city || !profile.postal_code || !profile.country || !profile.timezone) failing.push('profile');
    if (!facts.administratorRole?.includes('*')) failing.push('administratorRole');
    if (!facts.administrator) failing.push('administrator');
    if (enabledModules && plan.modules.some((m) => !enabledModules.includes(m))) failing.push('modules');
    if (presentSeries && presentSeries.length !== new Set(series).size) failing.push('receiptSeries');
    if (facts.fiscalYear !== 'open') failing.push('fiscalYear');
    return failing;
  }
}
