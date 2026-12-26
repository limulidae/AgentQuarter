/**
 * Completion notifications: the bell in the header. One record per
 * event the boss should hear about — work finished, a draft waiting
 * for approval, work that failed, an outward action that needs a
 * human check, and the quarterd host (this computer's AI agents
 * serving a remote server) coming online, going offline, being
 * registered (started), or switched back to local-only (stopped).
 * Generated server-side on transitions (server/notifications.ts),
 * persisted bounded, read state shared by every signed-in device
 * (one owner, several screens).
 */
export type NotificationKind =
  | 'task_done'
  | 'task_approval'
  | 'task_error'
  | 'task_needs_verification'
  | 'task_needs_attention'
  | 'host_online'
  | 'host_offline'
  | 'host_started'
  | 'host_stopped'
  | 'daemon_started'
  | 'daemon_stopped';

export interface AppNotification {
  id: string;
  kind: NotificationKind;
  /** Task this is about; null for quarterd host events. */
  taskId: string | null;
  /** Snapshotted at event time so the record reads after renames/deletes. */
  taskTitle: string;
  employeeName: string;
  /** Short plain detail (error first line, server name); may be empty. */
  detail: string;
  at: string;
  readAt: string | null;
}

export interface NotificationList {
  notifications: AppNotification[];
  unread: number;
}
