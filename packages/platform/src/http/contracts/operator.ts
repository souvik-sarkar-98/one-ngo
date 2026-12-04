export const CONSOLE_ACTIONS = ['onboard', 'status', 'retry', 'suspend', 'reactivate', 'close', 'sign_in', 'operators', 'audit'] as const;
export type OperatorActionContract = (typeof CONSOLE_ACTIONS)[number];
export const CONSOLE_STEP_UP_ACTIONS = ['suspend', 'reactivate', 'close', 'sign_in', 'operators', 'onboard'] as const;
export type OperatorStepUpActionContract = (typeof CONSOLE_STEP_UP_ACTIONS)[number];

export interface OperatorSessionContract {
  authenticated: boolean;
  display?: string;
  /** The signed-in operator, so the console can keep that person from locking themselves out. */
  operatorId?: string;
  actions: OperatorActionContract[];
  csrfToken?: string;
  /** When this sign-in ends, so the console can warn before it does. A session lasts a fixed time and is not extended. */
  expiresAt?: string;
  /** Whether sensitive actions require a fresh MFA step-up. Defaults to true when omitted. */
  stepUpRequired?: boolean;
}

/**
 * Named bundles of the console actions. An operator still holds plain actions; a role is a shortcut for choosing
 * them, and an account whose actions match no role is called custom.
 */
export interface OperatorRoleTemplate {
  key: string;
  label: string;
  description: string;
  actions: readonly OperatorActionContract[];
}

export const OPERATOR_ROLE_TEMPLATES: readonly OperatorRoleTemplate[] = [
  { key: 'support', label: 'Support', description: 'Look up organisations and read activity. Changes nothing.', actions: ['status', 'audit'] },
  {
    key: 'operations', label: 'Operations', description: 'Onboard organisations, retry them, and suspend, reactivate or close them.',
    actions: ['status', 'onboard', 'retry', 'suspend', 'reactivate', 'close'],
  },
  { key: 'security', label: 'Security', description: 'Change how an organisation signs in, and read activity.', actions: ['status', 'sign_in', 'audit'] },
  { key: 'administrator', label: 'Administrator', description: 'Everything, including managing operators.', actions: CONSOLE_ACTIONS },
];

/** The role whose actions are exactly `actions`, or `undefined` for a custom set. */
export function roleOf(actions: readonly OperatorActionContract[]): OperatorRoleTemplate | undefined {
  const held = [...new Set(actions)].sort().join(',');
  return OPERATOR_ROLE_TEMPLATES.find((role) => [...role.actions].sort().join(',') === held);
}

export interface OperatorOnboardRequest {
  input: unknown;
  validateOnly: boolean;
  /** Needed, with a step-up, when only one operator can onboard and nobody else could approve. */
  reason?: string;
  stepUpId?: string;
}

/** Approving or rejecting a new organisation that is waiting. A reason is needed to reject; a step-up to approve. */
export interface OperatorOnboardingDecisionBody {
  reason?: string;
  stepUpId?: string;
}

export interface OperatorLifecycleRequest {
  reason?: string;
  stepUpId?: string;
}

export interface OperatorStepUpRequest {
  action: OperatorStepUpActionContract;
  target: string;
  returnPath: string;
}

export interface OperatorStatusContract {
  organisation: {
    id: string;
    code: string;
    displayName: string;
    legalName: string | null;
    status: string;
    region: string | null;
    createdAt: string;
    statusChangedAt: string | null;
  } | null;
  onboarding: {
    requestId: string;
    /** The organisation code the request is for, known before any organisation exists. */
    code: string;
    state: string;
    step: string;
    invitation: string;
    failure: { code: string; message: string } | null;
    requestedBy: string;
    /** The operator account that asked, so a screen can keep that person from deciding their own request. */
    requestedById: string | null;
    createdAt: string;
    completedAt: string | null;
    /** For a request that went through approval: when it lapses and what was decided. */
    approval: {
      expiresAt: string | null;
      decision: string | null;
      decidedBy: string | null;
      decidedAt: string | null;
      decisionReason: string | null;
    } | null;
  } | null;
  history: { at: string; operator: string; action: string; detail: unknown }[];
}

export interface OperatorOnboardResult {
  requestId: string;
  code: string;
  organisationId: string | null;
  /** `awaiting_approval` means recorded, with no organisation until a second operator approves. */
  status: string;
  step: string;
  invitation: string;
  failure: { code: string; message: string } | null;
  /** When a request waiting for approval lapses; null otherwise. */
  approvalExpiresAt?: string | null;
}

export interface OperatorOrganisationSummary {
  code: string;
  displayName: string;
  legalName: string | null;
  status: string;
  region: string | null;
  createdAt: string;
  /** What support has tagged the organisation with, for filtering. */
  tags: string[];
}

/** A page of a list, and how many entries match in all, so a screen can say "51–100 of 213". */
export interface OperatorPage {
  /** Entries that match the filters, over every page. */
  total: number;
  offset: number;
  limit: number;
}

export interface OperatorOrganisationListContract extends OperatorPage {
  organisations: OperatorOrganisationSummary[];
  /** Counts over every organisation, so the status chips stay right when only one page is shown. */
  counts: { all: number; active: number; suspended: number; closed: number; other: number };
}

/** One onboarding request, newest first in the list. `state` and `invitation` are the stored values. */
export interface OperatorOnboardingSummary {
  requestId: string;
  code: string;
  displayName: string | null;
  state: string;
  step: string;
  invitation: string;
  failureMessage: string | null;
  requestedBy: string;
  /** The operator account that asked, so a screen can keep that person from deciding their own request. */
  requestedById: string | null;
  /** When a request waiting for approval lapses; null for any other. */
  approvalExpiresAt: string | null;
  createdAt: string;
}

export interface OperatorOnboardingListContract extends OperatorPage {
  requests: OperatorOnboardingSummary[];
  /** Counts over every request, not only the rows returned. `awaitingApproval` counts only those that have not lapsed. */
  counts: { all: number; awaitingApproval: number; inProgress: number; failed: number; completed: number; ended: number };
}

/** Something on the Home page that needs an operator. Each kind links to the thing to fix. */
export interface OperatorAttentionItem {
  kind: 'onboarding_failed' | 'onboarding_pending' | 'suspended_long' | 'temporary_unused' | 'provider_secret_missing' | 'close_pending' | 'schedule_failed' | 'invitation_unused';
  title: string;
  detail: string;
  at: string;
  /** The organisation code, for the kinds that concern one organisation. */
  code?: string;
  requestId?: string;
  operatorId?: string;
}

/**
 * The Home page. A section is `null` when the operator lacks the action that reads it, so a look-up-only
 * operator sees counts without the operator or security sections.
 */
export interface OperatorHomeContract {
  organisations: { active: number; suspended: number; closed: number; failed: number } | null;
  attention: OperatorAttentionItem[];
  security: { refusedSignIns: number; days: number } | null;
  /** Close requests waiting for a decision, for operators who may close. */
  approvals: { pending: number; mine: number } | null;
}

export interface OperatorIdentityContract {
  issuer: string;
  subject: string;
}

export interface OperatorAccountContract {
  id: string;
  displayName: string;
  status: 'active' | 'disabled';
  createdAt: string;
  disabledAt: string | null;
  disabledReason: string | null;
  /** A temporary account may sign in once; `firstSignedInAt` is set by that sign-in. */
  temporary: boolean;
  firstSignedInAt: string | null;
  /** The newest session this operator started, whether or not it is still open. */
  lastSignInAt: string | null;
  /** Who created the account; `null` for the first operator, created outside the console. */
  createdByName: string | null;
  identities: OperatorIdentityContract[];
  actions: OperatorActionContract[];
}

export interface OperatorSessionSummary {
  id: string;
  startedAt: string;
  expiresAt: string;
  issuer: string;
}

export interface OperatorHistoryEntry {
  at: string;
  operator: string;
  action: string;
  detail: unknown;
}

/** One operator with the extra evidence the detail page shows. */
export interface OperatorDetailContract extends OperatorAccountContract {
  sessions: OperatorSessionSummary[];
  history: OperatorHistoryEntry[];
}

export interface OperatorListContract extends OperatorPage {
  operators: OperatorAccountContract[];
  /** Counts over every operator, whatever the filters, for the Active and Disabled chips. */
  counts: { active: number; disabled: number };
  /**
   * How many active operators hold the actions others depend on. Fewer than two holders of `close`
   * means no second person can approve a close, and fewer than two of `operators` means the team has
   * no spare administrator.
   */
  coverage: { operators: number; close: number };
}

export interface OperatorEnableRequest {
  reason: string;
  stepUpId?: string;
}

export interface OperatorEndSessionsRequest {
  stepUpId?: string;
}

export interface OperatorCreateRequest {
  displayName: string;
  subject: string;
  actions: OperatorActionContract[];
  stepUpId?: string;
}

export interface OperatorGrantsRequest {
  actions: OperatorActionContract[];
  stepUpId?: string;
}

export interface OperatorRelinkRequest {
  subject: string;
  stepUpId?: string;
}

export interface OperatorDisableRequest {
  reason: string;
  stepUpId?: string;
}

export interface OperatorActivityEntryContract {
  id: string;
  at: string;
  operator: string;
  action: string;
  permission: string | null;
  requestId: string | null;
  /** The organisation code the entry concerns, when it concerns one. */
  organisation: string | null;
  issuer: string | null;
  subject: string | null;
  detail: unknown;
}

export interface OperatorActivityContract {
  entries: OperatorActivityEntryContract[];
  /** Every entry that matches the filters, so the page can say how many there are beyond this one. */
  total: number;
}

/** Console sign-ins that were refused are kept as audit entries whose action starts with this. */
export const SECURITY_EVENT_PREFIX = 'security.';

export type OperatorAssuranceContract = 'aal1' | 'aal2' | 'aal3';

/** Every sign-in change carries a reason kept in the audit and, when required, a one-use step-up for `sign_in`. */
export interface OperatorSignInChange {
  reason: string;
  stepUpId?: string;
}

export interface OperatorSignInPolicyRequest extends OperatorSignInChange {
  policy: { passwordEnabled: boolean; emailCodeEnabled: boolean; minimumAssurance: OperatorAssuranceContract };
}

/** An organisation's own OpenID Connect provider. Leave `clientSecret` out to keep the stored secret. */
export interface OperatorProviderRequest extends OperatorSignInChange {
  provider: { label: string; issuer: string; clientId: string; clientSecret?: string; allowedDomains: string[] };
}

export interface OperatorProviderPolicyRequest extends OperatorSignInChange {
  policy: { enabled: boolean; assurance: OperatorAssuranceContract; allowedDomains?: string[] };
}

export interface OperatorProviderOptInContract {
  enabled: boolean;
  assurance: OperatorAssuranceContract;
  allowedDomains: string[];
  updatedAt: string | null;
}

export interface OperatorSignInContract {
  organisation: { code: string; displayName: string; status: string };
  policy: { passwordEnabled: boolean; emailCodeEnabled: boolean; minimumAssurance: OperatorAssuranceContract };
  shared: { id: string; label: string; issuer: string; allowedDomains: string[]; optIn: OperatorProviderOptInContract | null }[];
  own: {
    id: string;
    label: string;
    issuer: string;
    clientId: string;
    allowedDomains: string[];
    secretSet: boolean;
    updatedAt: string;
    optIn: OperatorProviderOptInContract | null;
  }[];
}

export interface OperatorProviderCheckContract {
  ok: boolean;
  issuer: string;
  checks: { name: string; ok: boolean; message: string }[];
}

// ---- Closing an organisation needs a second operator ----------------------------------------------------------------

/** What closing an organisation ends or strands, read when it is requested and again when it is decided. */
export interface OperatorCloseImpact {
  members: number;
  activeMembers: number;
  activeApiKeys: number;
  openSessions: number;
  lastActivityAt: string | null;
  /** When someone at the organisation last exported its data, so a close is not the first the NGO hears of it. */
  lastExportAt: string | null;
}

/** What the requester says about the organisation's data before it closes. */
export const CLOSE_EXPORT_CHOICES = ['exported', 'not_needed', 'declined'] as const;
export type OperatorCloseExportChoice = (typeof CLOSE_EXPORT_CHOICES)[number];

export type OperatorCloseRequestStatus = 'pending' | 'approved' | 'rejected' | 'cancelled' | 'expired';

export interface OperatorCloseRequestContract {
  id: string;
  code: string;
  displayName: string;
  status: OperatorCloseRequestStatus;
  reason: string;
  exportChoice: OperatorCloseExportChoice;
  impact: OperatorCloseImpact;
  requestedBy: string;
  requestedById: string;
  requestedAt: string;
  expiresAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionReason: string | null;
}

export interface OperatorApprovalsContract {
  pending: OperatorCloseRequestContract[];
  /** Decided or expired in the last 30 days, newest first. */
  recent: OperatorCloseRequestContract[];
}

export interface OperatorCloseRequestBody {
  reason: string;
  exportChoice: OperatorCloseExportChoice;
  stepUpId?: string;
}

export interface OperatorCloseDecisionBody {
  /** Required to reject; optional to approve. */
  reason?: string;
  stepUpId?: string;
}

// ---- One organisation at a glance ------------------------------------------------------------------------------------

export interface OperatorNoteContract {
  id: string;
  body: string;
  author: string;
  at: string;
}

export type OperatorScheduleAction = 'suspend' | 'reactivate';

export interface OperatorScheduleContract {
  id: string;
  code: string;
  action: OperatorScheduleAction;
  runAt: string;
  reason: string;
  scheduledBy: string;
  scheduledAt: string;
  status: 'scheduled' | 'done' | 'failed' | 'cancelled';
  /** Why a run did not happen, for `failed`. */
  failure: string | null;
  ranAt: string | null;
}

export interface OperatorScheduleRequest {
  action: OperatorScheduleAction;
  /** An ISO date and time in the future, at most a year ahead. */
  runAt: string;
  reason: string;
  stepUpId?: string;
}

export interface OperatorInsightContract {
  administrator: { name: string; email: string } | null;
  impact: OperatorCloseImpact;
  modules: string[];
  tags: string[];
  notes: OperatorNoteContract[];
  closeRequest: OperatorCloseRequestContract | null;
  /** True when closing needs a second operator: at least two active operators hold the close action. */
  closeNeedsApproval: boolean;
  schedules: OperatorScheduleContract[];
}

export interface OperatorNoteRequest { body: string }
export interface OperatorTagsRequest { tags: string[] }

/** Names and contact details an operator may correct after onboarding. Leave a field out to keep it. */
export interface OperatorProfileChange {
  displayName?: string;
  legalName?: string;
  email?: string | null;
  phone?: string | null;
  website?: string | null;
  reason: string;
}

export interface OperatorModulesChange { modules: string[]; reason: string }

// ---- Several sign-in changes, one verification ----------------------------------------------------------------------

export type OperatorSignInBatchChange =
  | { kind: 'policy'; policy: OperatorSignInPolicyRequest['policy'] }
  | { kind: 'provider'; id: string; provider: OperatorProviderRequest['provider'] }
  | { kind: 'provider_policy'; id: string; policy: OperatorProviderPolicyRequest['policy'] }
  | { kind: 'remove_provider'; id: string };

/** Up to this many changes go through one step-up and one reason. */
export const SIGN_IN_BATCH_LIMIT = 8;

export interface OperatorSignInBatchRequest extends OperatorSignInChange {
  changes: OperatorSignInBatchChange[];
}

// ---- Inviting an operator by email --------------------------------------------------------------------------------

export interface OperatorInvitationContract {
  id: string;
  email: string;
  displayName: string;
  actions: OperatorActionContract[];
  createdAt: string;
  createdBy: string;
  expiresAt: string;
  status: 'open' | 'accepted' | 'expired' | 'revoked';
  acceptedAt: string | null;
}

export interface OperatorInviteRequest {
  email: string;
  displayName: string;
  actions: OperatorActionContract[];
  stepUpId?: string;
}

export interface OperatorInvitationListContract { invitations: OperatorInvitationContract[] }

// ---- Onboarding choices -----------------------------------------------------------------------------------------------

export interface OperatorOnboardingOptionsContract {
  modules: { key: string; label: string; description: string | null; dependsOn: string[] }[];
  /** Registration types organisations commonly hold, offered as suggestions; any lowercase type is accepted. */
  registrationTypes: string[];
  /** Regions organisations already use. */
  regions: string[];
  languages: string[];
  /**
   * True when two or more operators can onboard, so a new organisation waits for a second operator. False when only
   * one can: that operator gives a reason and a fresh step-up instead, and the organisation is created at once.
   */
  approvalRequired: boolean;
}

/** Whether a code can be used for a new organisation, and if not, why. */
/** A one-use link for an organisation's first administrator to set their own password. It is shown once and not kept. */
export interface OperatorAdministratorLinkContract {
  url: string;
  expiresAt: string;
  administrator: { name: string; email: string };
}

export interface OperatorCodeCheckContract {
  code: string;
  available: boolean;
  reason: string | null;
}
