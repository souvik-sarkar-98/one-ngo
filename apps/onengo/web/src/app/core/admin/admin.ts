import type { ApiKeyView, ConnectorSummary, ConnectorTestRequest, ConnectorView, CreatedApiKey, DeletedPage, DeletedRecord, RestoredRecord, SettingsRequest, SignInMethodsRequest, SignInSettingsResponse } from '../contracts';
import type { ThemeTokens } from '../models';
import type { PersonItem, RoleOption } from '../people/people';

export interface RoleSummary {
  key: string;
  label: string;
  requireTwoStep: boolean;
  members: number;
}

export interface RoleMembersPage {
  role: RoleOption;
  items: PersonItem[];
  total: number;
  roles: RoleOption[];
}

export type ConnectorKind = 'sms' | 'whatsapp' | 'webhook' | 'http' | 'oauth' | 'storage' | 'email';
export type DeliveryStatus = 'pending' | 'sent' | 'failed';

/** Secrets are listed by name only; their values never reach the app. */
export type { ConnectorSummary, ConnectorTestRequest, ConnectorView, DeletedPage, DeletedRecord, RestoredRecord };

/** `message` carries what a lookup read or that an access token was renewed. */
export interface ConnectorTestResult {
  ok: boolean;
  status: number | null;
  error?: string;
  message?: string;
}

export interface SaveConnector {
  kind?: ConnectorKind;
  enabled?: boolean;
  config?: Record<string, unknown>;
  /** Only secrets being set or replaced. */
  secrets?: Record<string, string>;
}

export interface Delivery {
  id: string;
  event: string;
  recordId: string | null;
  status: DeliveryStatus;
  attempts: number;
  responseStatus: number | null;
  error: string | null;
  createdAt: string;
  lastAttemptAt: string | null;
}

export type ApiKey = ApiKeyView;

export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

export interface JobRow {
  id: string;
  kind: string;
  label?: string;
  status: JobStatus;
  progress: number;
  total: number | null;
  result: Record<string, unknown> | null;
  error: string | null;
  createdBy: string;
  createdByName?: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface JobItem {
  seq: number;
  status: 'done' | 'failed' | 'skipped';
  recordId?: string;
  message?: string;
}

export type OutboxStatus = 'pending' | 'processing' | 'done' | 'failed';

/** A background event (email, webhook, automation, payment step). It has no payload: that can hold personal data. */
export interface OutboxRow {
  id: string;
  type: string;
  status: OutboxStatus;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  availableAt: string;
  processedAt: string | null;
}

export interface AuditEntry {
  id: number;
  at: string;
  actorId: string | null;
  actorName: string | null;
  action: string;
  entity: string;
  entityId: string | null;
  area: string | null;
  recordType: string | null;
}

export interface OrganisationSettings {
  name: string;
  legalName: string | null;
  defaultLanguage: string;
  languages: string[];
  storage: { usedBytes: number; quotaBytes: number };
  apiRequestsPerMinute: number;
  /** Exact browser origins that may read this organisation's data feeds. */
  corsOrigins: string[];
  /** 1 (January) to 12. */
  financialYearStartMonth: number;
  /** A financial year is open or a receipt issued, so the start month can no longer change. */
  financialYearFixed: boolean;
  /** The HTTP connector that sends this organisation's email, or null when none is chosen. */
  mailConnector: string | null;
  /** The address that connector sends from. */
  mailFrom: string | null;
  /** Enabled HTTP connectors in send mode, plus a saved key that is no longer enabled. */
  mailConnectors: { key: string; label: string }[];
  /** The storage connector new uploads are written to, or null when none is chosen. */
  fileStoreConnector: string | null;
  /** Enabled storage connectors, plus a saved key that is no longer enabled. */
  fileStoreConnectors: { key: string; label: string }[];
  /** The message template each sign-in email uses; null keeps the default wording. */
  emailTemplates: { sign_in_code: string | null; password_reset: string | null; invite: string | null };
  /** Published message templates the organisation may choose for its sign-in emails. */
  emailTemplateOptions: { key: string; label: string }[];
}

export type SettingsChange = SettingsRequest;

/** The organisation's sign-in policy. Only the passkey and email-code switches are changed from the web app. */
export type SignInPolicy = SignInSettingsResponse;

/** The switches to change; a switch left out keeps its saved value. */
export type SignInMethodsChange = SignInMethodsRequest;

/** The published navigation order. Null items mean the app's own arrangement. */
export interface OrganisationLayout {
  items: string[] | null;
  listLayout: 'cards' | 'table';
  icons: Record<string, string> | null;
}

export interface PublishedLayout {
  items: string[];
  listLayout: 'cards' | 'table';
  icons?: Record<string, string>;
}

export interface Paged<T> {
  items: T[];
  total: number;
}

export interface JobsQuery {
  status?: JobStatus[];
  limit: number;
  offset: number;
}

export interface DeletedQuery {
  type?: string;
  q?: string;
  limit: number;
  offset: number;
}

export interface OutboxQuery {
  status?: OutboxStatus[];
  limit: number;
  offset: number;
}

export interface AuditQuery {
  person?: string;
  area?: string;
  recordType?: string;
  from?: string;
  to?: string;
  limit: number;
  offset: number;
}

/** Administration's server calls, except People; the only implementation that talks HTTP is in http-admin.ts. */
export interface AdminGateway {
  roles(): Promise<RoleSummary[]>;
  roleMembers(role: string): Promise<RoleMembersPage>;
  /** Active and invited people matching the text, to give a role to. */
  candidates(q: string): Promise<PersonItem[]>;
  addRoleMembers(role: string, userIds: string[]): Promise<void>;
  removeRoleMember(role: string, userId: string): Promise<void>;
  connectors(): Promise<ConnectorSummary[]>;
  /** The connector set up under the key, or null when there is none yet (not an error). */
  connector(key: string): Promise<ConnectorView | null>;
  saveConnector(key: string, body: SaveConnector): Promise<ConnectorView>;
  /** Switches the connector off and hides it from every choice; refused while something uses it. */
  archiveConnector(key: string): Promise<ConnectorView>;
  /** Lifts an archive. The connector comes back switched off. */
  restoreConnector(key: string): Promise<ConnectorView>;
  testConnector(key: string, input?: ConnectorTestRequest): Promise<ConnectorTestResult>;
  /** The provider address an oauth connector's Connect sends the browser to. */
  startOauth(key: string): Promise<{ url: string }>;
  deliveries(key: string): Promise<Delivery[]>;
  retryDelivery(key: string, id: string): Promise<void>;
  apiKeys(): Promise<ApiKey[]>;
  /** Published data feeds a new key can be bound to. */
  dataFeeds(): Promise<{ key: string; label: string }[]>;
  /** `{ name, role }` for a staff key, or `{ name, feed }` for a data-feed key. */
  createApiKey(input: { name: string; role?: string; feed?: string; feeds?: string[] }): Promise<CreatedApiKey>;
  revokeApiKey(id: string): Promise<void>;
  jobs(q: JobsQuery): Promise<Paged<JobRow>>;
  job(id: string): Promise<JobRow>;
  failedItems(id: string): Promise<JobItem[]>;
  cancelJob(id: string): Promise<JobRow>;
  /** Background events of the organisation, newest first (needs the same permission as jobs). */
  outbox(q: OutboxQuery): Promise<Paged<OutboxRow>>;
  audit(q: AuditQuery): Promise<Paged<AuditEntry>>;
  /** The recycle bin: deleted records, most recently deleted first. */
  deletedRecords(q: DeletedQuery): Promise<DeletedPage>;
  /** Brings a deleted record back; `version` is the version it was deleted at. */
  restoreRecord(id: string, version: number): Promise<RestoredRecord>;
  settings(): Promise<OrganisationSettings>;
  saveSettings(change: SettingsChange): Promise<OrganisationSettings>;
  /** The sign-in policy; refused unless the person may configure sign-in. */
  signInPolicy(): Promise<SignInPolicy>;
  /** Switches passkey and email-code sign-in on or off for the organisation; answers with the policy as it now is. */
  setSignInMethods(change: SignInMethodsChange): Promise<SignInPolicy>;
  saveTheme(body: ThemeTokens): Promise<ThemeTokens>;
  layout(): Promise<OrganisationLayout>;
  saveLayout(body: PublishedLayout): Promise<PublishedLayout>;
}

/** Keeps a snapshot and tells listeners about every change. */
export class Snapshots<S> {
  private readonly listeners = new Set<(s: S) => void>();
  constructor(private snap: S) {}

  get value(): S {
    return this.snap;
  }

  subscribe(fn: (s: S) => void): () => void {
    this.listeners.add(fn);
    fn(this.snap);
    return () => this.listeners.delete(fn);
  }

  set(patch: Partial<S>): void {
    this.snap = { ...this.snap, ...patch };
    for (const fn of this.listeners) fn(this.snap);
  }
}
