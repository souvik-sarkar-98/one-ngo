import { Injectable, signal } from '@angular/core';
import type {
  OperatorAccountContract, OperatorActionContract, OperatorActivityContract, OperatorCreateRequest, OperatorDetailContract, OperatorDisableRequest,
  OperatorEnableRequest, OperatorEndSessionsRequest, OperatorGrantsRequest, OperatorHomeContract, OperatorLifecycleRequest, OperatorListContract,
  OperatorOnboardingListContract, OperatorOnboardingDecisionBody, OperatorOnboardRequest, OperatorOnboardResult, OperatorOrganisationListContract,
  OperatorProviderCheckContract, OperatorProviderPolicyRequest, OperatorProviderRequest, OperatorRelinkRequest,
  OperatorSessionContract, OperatorSignInChange, OperatorSignInContract, OperatorSignInPolicyRequest, OperatorStatusContract,
  OperatorStepUpActionContract, OperatorApprovalsContract, OperatorCloseDecisionBody, OperatorCloseRequestBody, OperatorCloseRequestContract,
  OperatorAdministratorLinkContract, OperatorCodeCheckContract, OperatorInsightContract, OperatorInvitationContract, OperatorInvitationListContract, OperatorInviteRequest,
  OperatorModulesChange, OperatorNoteContract, OperatorOnboardingOptionsContract, OperatorProfileChange, OperatorScheduleContract,
  OperatorScheduleRequest, OperatorSignInBatchRequest,
} from '@onengo/platform/contracts';
import { safeNext } from '@onengo/web-kit';
import { clearDraft } from './onboard-draft';

/** One validation problem, with the path of the value it is about (for example `organisation.contact.email`). */
export interface FieldProblem { path: string; message: string }

export class OperatorRequestError extends Error {
  constructor(message: string, readonly problems: string[] = [], readonly fields: FieldProblem[] = []) { super(message); }
}

@Injectable({ providedIn: 'root' })
export class OperatorApi {
  readonly session = signal<OperatorSessionContract | null>(null);
  private async request<T>(path: string, init: RequestInit = {}, parse: 'json' | 'text' = 'json'): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body) headers.set('content-type', 'application/json');
    if (init.method && init.method !== 'GET') {
      const csrf = this.session()?.csrfToken;
      if (csrf) headers.set('x-csrf-token', csrf);
    }
    const response = await fetch(`/op${path}`, { ...init, headers, credentials: 'same-origin' });
    if (!response.ok) {
      const body = await response.json().catch(() => ({ message: response.statusText })) as { message?: string; issues?: { path?: string; message?: string }[] };
      const issues = body.issues ?? [];
      const problems = issues.flatMap((issue) => issue.message ? [issue.message] : []);
      const fields = issues.flatMap((issue) => issue.message ? [{ path: issue.path ?? '', message: issue.message }] : []);
      throw new OperatorRequestError(body.message ?? `Request failed (${response.status}).`, problems, fields);
    }
    if (response.status === 204) return undefined as T;
    return (parse === 'text' ? response.text() : response.json()) as Promise<T>;
  }
  async loadSession(): Promise<OperatorSessionContract> {
    const value = await this.request<OperatorSessionContract>('/auth/session');
    this.session.set(value);
    return value;
  }
  can(action: OperatorActionContract): boolean { return this.session()?.actions.includes(action) === true; }
  stepUpRequired(): boolean { return this.session()?.stepUpRequired !== false; }
  signIn(next = location.pathname): void { location.assign(`/op/auth/login?next=${encodeURIComponent(safeNext(next))}`); }
  async logout(): Promise<void> {
    clearDraft();
    await this.request('/auth/logout', { method: 'POST' });
    this.session.set(null);
    location.assign('/sign-in');
  }
  organisations(query: PagedQuery & { status?: string; tag?: string } = {}): Promise<OperatorOrganisationListContract> {
    return this.request(`/organisations?${activityQuery(query)}`);
  }
  status(ref: { code?: string; requestId?: string }): Promise<OperatorStatusContract> {
    const query = new URLSearchParams(Object.entries(ref).filter((entry): entry is [string, string] => !!entry[1]));
    return this.request(`/organisations/status?${query}`);
  }
  onboard(body: OperatorOnboardRequest): Promise<OperatorOnboardResult> { return this.request('/organisations/onboard', { method: 'POST', body: JSON.stringify(body) }); }
  approveOnboarding(requestId: string, body: OperatorOnboardingDecisionBody): Promise<OperatorOnboardResult> {
    return this.request(`/onboarding/${encodeURIComponent(requestId)}/approve`, { method: 'POST', body: JSON.stringify(body) });
  }
  rejectOnboarding(requestId: string, reason: string): Promise<OperatorOnboardResult> {
    return this.request(`/onboarding/${encodeURIComponent(requestId)}/reject`, { method: 'POST', body: JSON.stringify({ reason }) });
  }
  cancelOnboarding(requestId: string): Promise<OperatorOnboardResult> {
    return this.request(`/onboarding/${encodeURIComponent(requestId)}/cancel`, { method: 'POST', body: '{}' });
  }
  retry(requestId: string): Promise<unknown> { return this.request(`/organisations/${encodeURIComponent(requestId)}/retry`, { method: 'POST', body: '{}' }); }
  lifecycle(action: OperatorStepUpActionContract, code: string, body: OperatorLifecycleRequest): Promise<unknown> {
    return this.request(`/organisations/${encodeURIComponent(code)}/${action}`, { method: 'POST', body: JSON.stringify(body) });
  }
  organisationSignIn(code: string): Promise<OperatorSignInContract> { return this.request(`/organisations/${encodeURIComponent(code)}/sign-in`); }
  saveSignInPolicy(code: string, body: OperatorSignInPolicyRequest): Promise<OperatorSignInContract> {
    return this.request(`/organisations/${encodeURIComponent(code)}/sign-in/policy`, { method: 'PUT', body: JSON.stringify(body) });
  }
  saveProvider(code: string, id: string, body: OperatorProviderRequest): Promise<OperatorSignInContract> {
    return this.request(this.providerPath(code, id), { method: 'PUT', body: JSON.stringify(body) });
  }
  removeProvider(code: string, id: string, body: OperatorSignInChange): Promise<OperatorSignInContract> {
    return this.request(this.providerPath(code, id), { method: 'DELETE', body: JSON.stringify(body) });
  }
  saveProviderPolicy(code: string, id: string, body: OperatorProviderPolicyRequest): Promise<OperatorSignInContract> {
    return this.request(`${this.providerPath(code, id)}/policy`, { method: 'PUT', body: JSON.stringify(body) });
  }
  testProvider(code: string, id: string): Promise<OperatorProviderCheckContract> {
    return this.request(`${this.providerPath(code, id)}/test`, { method: 'POST', body: '{}' });
  }
  private providerPath(code: string, id: string): string {
    return `/organisations/${encodeURIComponent(code)}/sign-in/providers/${encodeURIComponent(id)}`;
  }
  operators(query: PagedQuery & { status?: string } = {}): Promise<OperatorListContract> {
    return this.request(`/operators?${activityQuery(query)}`);
  }
  operator(id: string): Promise<OperatorDetailContract> { return this.request(`/operators/${encodeURIComponent(id)}`); }
  home(): Promise<OperatorHomeContract> { return this.request('/home'); }
  onboardingRequests(query: PagedQuery & { state?: string } = {}): Promise<OperatorOnboardingListContract> {
    return this.request(`/onboarding?${activityQuery(query)}`);
  }
  enableOperator(id: string, body: OperatorEnableRequest): Promise<OperatorAccountContract> {
    return this.request(`/operators/${encodeURIComponent(id)}/enable`, { method: 'POST', body: JSON.stringify(body) });
  }
  endOperatorSessions(id: string, body: OperatorEndSessionsRequest & { sessionId?: string }): Promise<OperatorDetailContract> {
    return this.request(`/operators/${encodeURIComponent(id)}/sessions/end`, { method: 'POST', body: JSON.stringify(body) });
  }
  createOperator(body: OperatorCreateRequest): Promise<OperatorAccountContract> {
    return this.request('/operators', { method: 'POST', body: JSON.stringify(body) });
  }
  saveGrants(id: string, body: OperatorGrantsRequest): Promise<OperatorAccountContract> {
    return this.request(`/operators/${encodeURIComponent(id)}/grants`, { method: 'PUT', body: JSON.stringify(body) });
  }
  relinkOperator(id: string, body: OperatorRelinkRequest): Promise<OperatorAccountContract> {
    return this.request(`/operators/${encodeURIComponent(id)}/login`, { method: 'PUT', body: JSON.stringify(body) });
  }
  disableOperator(id: string, body: OperatorDisableRequest): Promise<OperatorAccountContract> {
    return this.request(`/operators/${encodeURIComponent(id)}/disable`, { method: 'POST', body: JSON.stringify(body) });
  }
  activity(query: ActivityFilters & { limit?: number; offset?: number } = {}): Promise<OperatorActivityContract> {
    return this.request(`/audit?${activityQuery(query)}`);
  }
  activityCsv(query: ActivityFilters = {}): Promise<string> {
    return this.request(`/audit.csv?${activityQuery(query)}`, {}, 'text');
  }
  // ---- one organisation at a glance ----
  insight(code: string): Promise<OperatorInsightContract> { return this.request(`/organisations/${encodeURIComponent(code)}/insight`); }
  tags(): Promise<{ tags: string[] }> { return this.request('/tags'); }
  addNote(code: string, body: string): Promise<OperatorNoteContract> {
    return this.request(`/organisations/${encodeURIComponent(code)}/notes`, { method: 'POST', body: JSON.stringify({ body }) });
  }
  removeNote(code: string, id: string): Promise<void> {
    return this.request(`/organisations/${encodeURIComponent(code)}/notes/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }
  setTags(code: string, tags: string[]): Promise<{ tags: string[] }> {
    return this.request(`/organisations/${encodeURIComponent(code)}/tags`, { method: 'PUT', body: JSON.stringify({ tags }) });
  }
  schedule(code: string, body: OperatorScheduleRequest): Promise<OperatorScheduleContract> {
    return this.request(`/organisations/${encodeURIComponent(code)}/schedule`, { method: 'POST', body: JSON.stringify(body) });
  }
  cancelSchedule(code: string, id: string): Promise<OperatorScheduleContract> {
    return this.request(`/organisations/${encodeURIComponent(code)}/schedule/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }
  updateProfile(code: string, body: OperatorProfileChange): Promise<OperatorStatusContract> {
    return this.request(`/organisations/${encodeURIComponent(code)}/profile`, { method: 'PUT', body: JSON.stringify(body) });
  }
  addModules(code: string, body: OperatorModulesChange): Promise<{ added: string[] }> {
    return this.request(`/organisations/${encodeURIComponent(code)}/modules`, { method: 'POST', body: JSON.stringify(body) });
  }
  /** A one-use link for the first administrator to set their own password. The server does not keep it. */
  administratorLink(requestId: string): Promise<OperatorAdministratorLinkContract> {
    return this.request(`/organisations/${encodeURIComponent(requestId)}/administrator-link`, { method: 'POST', body: '{}' });
  }
  onboardingOptions(): Promise<OperatorOnboardingOptionsContract> { return this.request('/onboarding/options'); }
  checkCode(code: string, requestId = ''): Promise<OperatorCodeCheckContract> {
    return this.request(`/onboarding/check-code?${activityQuery({ code, requestId })}`);
  }

  // ---- closing needs a second operator ----
  approvals(): Promise<OperatorApprovalsContract> { return this.request('/approvals'); }
  requestClose(code: string, body: OperatorCloseRequestBody): Promise<OperatorCloseRequestContract> {
    return this.request(`/organisations/${encodeURIComponent(code)}/close-request`, { method: 'POST', body: JSON.stringify(body) });
  }
  approveClose(id: string, body: OperatorCloseDecisionBody): Promise<OperatorCloseRequestContract> {
    return this.request(`/approvals/${encodeURIComponent(id)}/approve`, { method: 'POST', body: JSON.stringify(body) });
  }
  rejectClose(id: string, reason: string): Promise<OperatorCloseRequestContract> {
    return this.request(`/approvals/${encodeURIComponent(id)}/reject`, { method: 'POST', body: JSON.stringify({ reason }) });
  }
  cancelClose(id: string): Promise<OperatorCloseRequestContract> {
    return this.request(`/approvals/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' });
  }

  // ---- several sign-in changes, one verification ----
  signInBatch(code: string, body: OperatorSignInBatchRequest): Promise<OperatorSignInContract> {
    return this.request(`/organisations/${encodeURIComponent(code)}/sign-in/batch`, { method: 'PUT', body: JSON.stringify(body) });
  }

  // ---- inviting operators by email ----
  invitations(): Promise<OperatorInvitationListContract> { return this.request('/operator-invitations'); }
  invite(body: OperatorInviteRequest): Promise<OperatorInvitationContract> {
    return this.request('/operator-invitations', { method: 'POST', body: JSON.stringify(body) });
  }
  revokeInvitation(id: string, stepUpId?: string): Promise<OperatorInvitationContract> {
    return this.request(`/operator-invitations/${encodeURIComponent(id)}/revoke`, { method: 'POST', body: JSON.stringify(stepUpId ? { stepUpId } : {}) });
  }
  async stepUp(action: OperatorStepUpActionContract, target: string, returnPath: string): Promise<void> {
    const result = await this.request<{ redirect: string }>('/auth/step-up', { method: 'POST', body: JSON.stringify({ action, target, returnPath }) });
    location.assign(result.redirect);
  }
}

/** The search and page every list takes. The server keeps limit within what it allows. */
export interface PagedQuery { q?: string; limit?: number; offset?: number }

/** What the Activity page can narrow by. `kind` picks operator actions (the default) or security events. */
export interface ActivityFilters {
  q?: string; action?: string; organisation?: string; operator?: string; from?: string; to?: string; kind?: 'operator' | 'security';
}

function activityQuery(query: object): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  return search.toString();
}
