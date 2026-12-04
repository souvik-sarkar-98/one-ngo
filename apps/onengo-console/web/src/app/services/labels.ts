/** Plain words for the stored values the console shows, so no screen prints a code such as `provisioning_failed`. */

const ACTIONS: Record<string, string> = {
  'onboarding.requested': 'Onboarding requested',
  'onboarding.approval_requested': 'Onboarding asked for approval',
  'onboarding.approved': 'Onboarding approved',
  'onboarding.rejected': 'Onboarding rejected',
  'onboarding.cancelled': 'Onboarding request withdrawn',
  'onboarding.expired': 'Onboarding request lapsed',
  'onboarding.step': 'Onboarding step done',
  'onboarding.retried': 'Onboarding retried',
  'onboarding.failed': 'Onboarding failed',
  'onboarding.invitation.sent': 'Administrator set-password link made',
  'onboarding.invitation.failed': 'Invitation email not sent',
  'organisation.activated': 'Organisation onboarded',
  'organisation.suspended': 'Organisation suspended',
  'organisation.reactivated': 'Organisation reactivated',
  'organisation.closed': 'Organisation closed',
  'organisation.sign_in.policy_saved': 'Sign-in policy changed',
  'organisation.sign_in.provider_saved': 'Sign-in provider saved',
  'organisation.sign_in.provider_removed': 'Sign-in provider removed',
  'organisation.sign_in.provider_policy_saved': 'Sign-in provider switched on or off',
  'operator.created': 'Operator added',
  'operator.grants': 'Operator actions changed',
  'operator.relink': 'Operator login changed',
  'operator.disabled': 'Operator disabled',
  'operator.enabled': 'Operator re-enabled',
  'operator.sessions_ended': 'Operator sessions ended',
  'operator.invited': 'Operator invited',
  'operator.invitation_revoked': 'Operator invitation revoked',
  'operator.invitation_accepted': 'Operator invitation taken',
  'organisation.close_requested': 'Close requested',
  'organisation.close_approved': 'Close approved',
  'organisation.close_rejected': 'Close rejected',
  'organisation.close_cancelled': 'Close request withdrawn',
  'organisation.note_added': 'Note added',
  'organisation.note_removed': 'Note removed',
  'organisation.tags_changed': 'Tags changed',
  'organisation.schedule_added': 'Change scheduled',
  'organisation.schedule_cancelled': 'Scheduled change cancelled',
  'organisation.schedule_ran': 'Scheduled change ran',
  'organisation.schedule_failed': 'Scheduled change failed',
  'organisation.profile.changed': 'Organisation details changed',
  'organisation.modules.added': 'Modules added',
  'security.sign_in_refused': 'Sign-in refused',
  'security.rate_limited': 'Too many sign-in requests',
};

/** The operator actions an Activity filter offers, by readable name. Security events have their own tab. */
export function actionOptions(): { value: string; label: string }[] {
  return Object.entries(ACTIONS)
    .filter(([value]) => !value.startsWith('security.'))
    .map(([value, label]) => ({ value, label }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** A readable name for an audit action. An action nobody has named yet is spelled out from its code. */
export function actionLabel(action: string): string {
  const known = ACTIONS[action];
  if (known) return known;
  const words = action.replace(/[._-]+/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : action;
}

/** How serious an action is, for the colour of its badge: `ok` happy path, `warn` takes access away, `info` a change. */
export function actionTone(action: string): 'ok' | 'warn' | 'bad' | 'info' {
  if (/closed|failed|refused|rate_limited/.test(action)) return 'bad';
  if (/suspended|disabled|removed|sessions_ended|requested|rejected|cancelled|revoked/.test(action)) return 'warn';
  if (/activated|reactivated|enabled|created|sent|approved|accepted|_ran|invited/.test(action)) return 'ok';
  return 'info';
}

const ORGANISATION_STATUS: Record<string, string> = {
  active: 'Active', suspended: 'Suspended', closed: 'Closed', provisioning: 'Setting up', provisioning_failed: 'Setup failed',
};
export const organisationStatusLabel = (status: string): string => ORGANISATION_STATUS[status] ?? status;

const ONBOARDING_STATE: Record<string, string> = {
  awaiting_approval: 'Awaiting approval', provisioning: 'In progress', provisioning_failed: 'Failed', active: 'Completed',
  rejected: 'Rejected', cancelled: 'Withdrawn', expired: 'Lapsed',
};
export const onboardingStateLabel = (state: string): string => ONBOARDING_STATE[state] ?? state;

const INVITATION: Record<string, string> = { pending: 'No link made yet', sent: 'Link made', failed: 'Email not sent' };
export const invitationLabel = (value: string): string => INVITATION[value] ?? value;

/** "3 hours ago", "yesterday", "41 days ago". Older than a year falls back to the date. */
export function ago(value: string | null, now = Date.now()): string {
  if (!value) return 'Never';
  const seconds = Math.max(0, Math.round((now - new Date(value).getTime()) / 1000));
  if (seconds < 60) return 'Just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
  const days = Math.round(hours / 24);
  if (days === 1) return 'Yesterday';
  if (days < 365) return `${days} days ago`;
  return new Date(value).toLocaleDateString();
}

/** "In 3 minutes", "in 2 hours", "in 4 days", for a time ahead; "now" once it has come. */
export function until(value: string, now = Date.now()): string {
  const seconds = Math.round((new Date(value).getTime() - now) / 1000);
  if (seconds <= 0) return 'now';
  if (seconds < 60) return 'in under a minute';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `in ${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  const days = Math.round(hours / 24);
  return `in ${days} ${days === 1 ? 'day' : 'days'}`;
}

/** What closing ends, in a sentence an operator can read before they decide. */
export function impactSentence(impact: { members: number; activeMembers: number; activeApiKeys: number; openSessions: number; lastExportAt: string | null }): string {
  const parts = [
    `${impact.activeMembers} active ${impact.activeMembers === 1 ? 'member' : 'members'} of ${impact.members}`,
    `${impact.activeApiKeys} active API ${impact.activeApiKeys === 1 ? 'key' : 'keys'}`,
    `${impact.openSessions} open ${impact.openSessions === 1 ? 'session' : 'sessions'}`,
  ];
  const exported = impact.lastExportAt ? `Data last exported ${ago(impact.lastExportAt)}.` : 'Its data has never been exported.';
  return `${parts.join(', ')}. ${exported}`;
}
