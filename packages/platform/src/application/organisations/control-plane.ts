import type { OidcProviderInput } from '../identity/oidc.js';
import type { AssuranceLevel, TenantAuthPolicy } from '../../domain/identity/ports/assurance.js';
import type { OrganisationStatus } from './lifecycle-service.js';
import type { OrganisationLifecycleService } from './lifecycle-service.js';
import type { OnboardingOutcome, OrganisationOnboardingService } from './onboarding-service.js';
import { operatorAuditActor, steppedOperatorActor, type OperatorPrincipal } from './operator-principal.js';
import type { OrganisationSignIn, OrganisationSignInService, ProviderCheck, SignInChange } from './sign-in-service.js';

/** Internal services exposed only through the authenticated operator facade. */
export interface OrganisationOperations {
  onboarding: OrganisationOnboardingService;
  lifecycle: OrganisationLifecycleService;
  signIn: OrganisationSignInService;
}

/** An organisation's sign-in, as operators see and change it. Every change needs a reason and, when enabled, a one-use step-up. */
export interface OperatorSignInControl {
  get(principal: OperatorPrincipal, code: string): Promise<OrganisationSignIn>;
  savePolicy(
    principal: OperatorPrincipal,
    code: string,
    policy: Omit<TenantAuthPolicy, 'passkeyEnabled'> & { passkeyEnabled?: boolean },
    reason: string,
    stepUpId?: string,
  ): Promise<OrganisationSignIn>;
  saveProvider(principal: OperatorPrincipal, code: string, provider: OidcProviderInput, reason: string, stepUpId?: string): Promise<OrganisationSignIn>;
  removeProvider(principal: OperatorPrincipal, code: string, providerId: string, reason: string, stepUpId?: string): Promise<OrganisationSignIn>;
  setProviderPolicy(
    principal: OperatorPrincipal,
    code: string,
    providerId: string,
    policy: { enabled: boolean; assurance: AssuranceLevel; allowedDomains?: string[] },
    reason: string,
    stepUpId?: string,
  ): Promise<OrganisationSignIn>;
  testProvider(principal: OperatorPrincipal, code: string, providerId: string): Promise<ProviderCheck>;
  /** Several changes under one step-up (when required) and one reason: all of them, or none. */
  applyBatch(principal: OperatorPrincipal, code: string, changes: readonly SignInChange[], reason: string, stepUpId?: string): Promise<OrganisationSignIn>;
}

export interface OperatorControlPlane {
  /**
   * Records a new organisation. When a second operator must approve it, the request waits and nothing is created.
   * `reason` and `stepUpId` are kept in the audit for the case where nobody else could approve.
   */
  onboard(principal: OperatorPrincipal, input: unknown, options?: { validateOnly?: boolean; reason?: string; stepUpId?: string }): Promise<OnboardingOutcome>;
  /** Whether a new organisation now needs a second operator, because two or more operators can onboard. */
  onboardingNeedsApproval(principal: OperatorPrincipal): Promise<boolean>;
  /** A different operator than the one who asked approves a waiting request. Needs a one-use step-up. */
  approveOnboarding(principal: OperatorPrincipal, requestId: string, note: string | undefined, stepUpId: string | undefined): Promise<OnboardingOutcome>;
  rejectOnboarding(principal: OperatorPrincipal, requestId: string, reason: string): Promise<OnboardingOutcome>;
  /** The operator who asked takes a waiting request back. */
  cancelOnboarding(principal: OperatorPrincipal, requestId: string): Promise<OnboardingOutcome>;
  status(principal: OperatorPrincipal, ref: { code?: string; requestId?: string }): Promise<OrganisationStatus>;
  retry(principal: OperatorPrincipal, requestId: string): Promise<OnboardingOutcome>;
  suspend(principal: OperatorPrincipal, code: string, reason: string, stepUpId?: string): Promise<OrganisationStatus>;
  reactivate(principal: OperatorPrincipal, code: string, reason?: string, stepUpId?: string): Promise<OrganisationStatus>;
  close(principal: OperatorPrincipal, code: string, reason: string, stepUpId?: string): Promise<OrganisationStatus>;
  /** The modules a new organisation can be given. */
  onboardingOptions(principal: OperatorPrincipal): Promise<Awaited<ReturnType<OrganisationOnboardingService['options']>>>;
  checkCode(principal: OperatorPrincipal, code: string, requestId?: string): Promise<{ code: string; available: boolean; reason: string | null }>;
  /** A one-use set-password link for the first administrator, for an organisation that cannot send email yet. */
  administratorLink(principal: OperatorPrincipal, requestId: string): ReturnType<OrganisationOnboardingService['issueAdministratorLink']>;
  updateProfile(principal: OperatorPrincipal, code: string, change: Parameters<OrganisationOnboardingService['updateProfile']>[2]): Promise<void>;
  addModules(principal: OperatorPrincipal, code: string, modules: unknown, reason: string): Promise<{ added: string[] }>;
  signIn: OperatorSignInControl;
}

export interface OperatorControlPlaneConfig {
  /** Require a one-use MFA step-up id on sensitive operator mutations (default true). */
  requireStepUp?: boolean;
}

/**
 * The only public facade over operator onboarding and lifecycle capabilities.
 * Each call is refused unless the principal is granted its action; when `requireStepUp`
 * is true (the default), suspend, reactivate, close, approval and sign-in changes also need a step-up id.
 */
export function operatorControlPlane(operations: OrganisationOperations, config: OperatorControlPlaneConfig = {}): OperatorControlPlane {
  const signIn = operations.signIn;
  const requireStepUp = config.requireStepUp ?? true;
  return {
    onboard: async (principal, input, options) =>
      operations.onboarding.onboard(operatorAuditActor(principal, 'onboard', options?.stepUpId), input, {
        ...(options?.validateOnly === undefined ? {} : { validateOnly: options.validateOnly }),
        ...(options?.reason === undefined ? {} : { reason: options.reason }),
      }),
    onboardingNeedsApproval: async (principal) => {
      operatorAuditActor(principal, 'onboard');
      return operations.onboarding.needsApproval();
    },
    approveOnboarding: async (principal, requestId, note, stepUpId) => operations.onboarding.approve(steppedOperatorActor(principal, 'onboard', stepUpId, requireStepUp), requestId, note),
    rejectOnboarding: async (principal, requestId, reason) => operations.onboarding.reject(operatorAuditActor(principal, 'onboard'), requestId, reason),
    cancelOnboarding: async (principal, requestId) => operations.onboarding.cancel(operatorAuditActor(principal, 'onboard'), requestId),
    status: async (principal, ref) => {
      operatorAuditActor(principal, 'status');
      return operations.lifecycle.status(ref);
    },
    retry: async (principal, requestId) => operations.onboarding.retry(operatorAuditActor(principal, 'retry'), requestId),
    suspend: async (principal, code, reason, stepUpId) => operations.lifecycle.suspend(steppedOperatorActor(principal, 'suspend', stepUpId, requireStepUp), code, reason),
    reactivate: async (principal, code, reason, stepUpId) => operations.lifecycle.reactivate(steppedOperatorActor(principal, 'reactivate', stepUpId, requireStepUp), code, reason),
    close: async (principal, code, reason, stepUpId) => operations.lifecycle.close(steppedOperatorActor(principal, 'close', stepUpId, requireStepUp), code, reason),
    onboardingOptions: async (principal) => {
      operatorAuditActor(principal, 'onboard');
      return operations.onboarding.options();
    },
    checkCode: async (principal, code, requestId) => {
      operatorAuditActor(principal, 'onboard');
      return operations.onboarding.checkCode(code, requestId);
    },
    administratorLink: async (principal, requestId) => operations.onboarding.issueAdministratorLink(operatorAuditActor(principal, 'onboard'), requestId),
    updateProfile: async (principal, code, change) => operations.onboarding.updateProfile(operatorAuditActor(principal, 'onboard'), code, change),
    addModules: async (principal, code, modules, reason) => operations.onboarding.addModules(operatorAuditActor(principal, 'onboard'), code, modules, reason),
    signIn: {
      get: async (principal, code) => {
        operatorAuditActor(principal, 'sign_in');
        return signIn.view(code);
      },
      savePolicy: async (principal, code, policy, reason, stepUpId) => signIn.savePolicy(steppedOperatorActor(principal, 'sign_in', stepUpId, requireStepUp), code, policy, reason),
      saveProvider: async (principal, code, provider, reason, stepUpId) => signIn.saveProvider(steppedOperatorActor(principal, 'sign_in', stepUpId, requireStepUp), code, provider, reason),
      removeProvider: async (principal, code, providerId, reason, stepUpId) => signIn.removeProvider(steppedOperatorActor(principal, 'sign_in', stepUpId, requireStepUp), code, providerId, reason),
      setProviderPolicy: async (principal, code, providerId, policy, reason, stepUpId) =>
        signIn.setProviderPolicy(steppedOperatorActor(principal, 'sign_in', stepUpId, requireStepUp), code, providerId, policy, reason),
      applyBatch: async (principal, code, changes, reason, stepUpId) =>
        signIn.applyBatch(steppedOperatorActor(principal, 'sign_in', stepUpId, requireStepUp), code, changes, reason),
      testProvider: async (principal, code, providerId) => {
        operatorAuditActor(principal, 'sign_in');
        return signIn.testProvider(code, providerId);
      },
    },
  };
}
