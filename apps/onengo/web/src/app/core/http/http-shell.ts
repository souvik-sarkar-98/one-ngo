import type { HttpLike } from './http';
import type { ShellGateway } from '../shell/shell';
import { UNREAD_LIMIT } from '../inbox/notifications';
import type { InboxNotification } from '../models';

/** Writes after which the approvals waiting for the person may have changed: decisions, withdrawals and workflow steps. */
export function changesApprovals(method: string, url: string): boolean {
  return method !== 'GET' && (/^\/api\/approvals\/[^/?]+\/(decision|withdraw)$/.test(url) || /^\/api\/records\/[^/]+\/[^/]+\/transitions\//.test(url));
}

/** Writes after which the unread notifications may have changed: marking one or all read. */
export function changesNotifications(method: string, url: string): boolean {
  return method !== 'GET' && /^\/api\/notifications(\/|\?|$)/.test(url);
}

export function httpShell(http: HttpLike): ShellGateway {
  return {
    approvalsWaiting: async () => (await http.get<{ waiting: number }>('/api/approvals/count')).waiting,
  };
}

/** The person's unread notifications, counted up to `UNREAD_LIMIT` for the bell. */
export function unreadNotifications(http: HttpLike): () => Promise<number> {
  return async () => (await http.get<InboxNotification[]>(`/api/notifications?unread=true&limit=${UNREAD_LIMIT}`)).length;
}
