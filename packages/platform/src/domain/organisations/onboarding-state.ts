import type { OnboardingState } from './ports/organisation-directory.js';

/** States in which a request waits or has ended without creating an organisation: nothing may provision it. */
export const NOT_PROVISIONABLE: readonly OnboardingState[] = ['awaiting_approval', 'rejected', 'cancelled', 'expired'];

/** A request that waited past its time reads as expired even before anyone records it. */
export function effectiveOnboardingState(row: { state: OnboardingState; approval_expires_at: Date | null }, now: Date = new Date()): OnboardingState {
  return row.state === 'awaiting_approval' && row.approval_expires_at && new Date(row.approval_expires_at).getTime() <= now.getTime() ? 'expired' : row.state;
}
