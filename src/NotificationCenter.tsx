import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { AppNotification } from '../shared/notifications';
import { fetchNotifications, markAllNotificationsRead, markNotificationRead } from './api';
import { useLocaleName, useT } from './locale';
import type { Messages } from './i18n';
import './notifications.css';

/**
 * Notification center: bell with unread count in the header, panel
 * listing task + quarterd host events, click navigates (task detail /
 * approvals queue / devices drawer for host events), mark read /
 * mark all read. Read state is server-side, shared across devices.
 *
 * Browser notifications are opt-in from inside the panel with a plain
 * explanation and honest permission states (granted / denied /
 * unsupported / not asked yet). They fire from this page only — no
 * external push service — and only for events that arrive while the
 * page is open, per the boss's chosen mode (background tab only by
 * default, always, or never).
 */

type NotifyMode = 'hidden' | 'always' | 'off';
type PermissionState = 'unsupported' | 'default' | 'granted' | 'denied';

const MODE_KEY = 'aq-notify-mode';

function readMode(): NotifyMode {
  try {
    const saved = localStorage.getItem(MODE_KEY);
    return saved === 'always' || saved === 'off' ? saved : 'hidden';
  } catch {
    return 'hidden';
  }
}

function permissionState(): PermissionState {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  return Notification.permission;
}

function headline(t: Messages, n: AppNotification): string {
  switch (n.kind) {
    case 'task_done':
      return t.notifDone(n.taskTitle);
    case 'task_approval':
      return t.notifApproval(n.taskTitle);
    case 'task_error':
      return t.notifError(n.taskTitle);
    case 'task_needs_verification':
      return t.notifNeedsVerification(n.taskTitle);
    case 'task_needs_attention':
      return t.notifNeedsAttention(n.taskTitle);
    case 'host_online':
      return t.notifHostOnline(n.detail);
    case 'host_offline':
      return t.notifHostOffline(n.detail);
    case 'host_started':
      return t.notifHostStarted(n.detail);
    case 'host_stopped':
      return t.notifHostStopped(n.detail);
    case 'daemon_started':
      return t.notifDaemonStarted;
    case 'daemon_stopped':
      return t.notifDaemonStopped;
  }
}

function BellIcon() {
  return (
    <svg
      width="19"
      height="19"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6 9a6 6 0 0 1 12 0c0 5 2 6.5 2 6.5H4S6 14 6 9" />
      <path d="M10 19a2.2 2.2 0 0 0 4 0" />
    </svg>
  );
}

export function NotificationCenter({
  refreshKey,
  onOpenTask,
  onOpenApprovals,
  onOpenDevices,
}: {
  /** Changes whenever pushed task state changes; triggers a refetch. */
  refreshKey: string;
  onOpenTask: (taskId: string) => void;
  onOpenApprovals: () => void;
  onOpenDevices: () => void;
}) {
  const t = useT();
  const locale = useLocaleName();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<AppNotification[]>([]);
  const [unread, setUnread] = useState(0);
  const [permission, setPermission] = useState<PermissionState>(permissionState);
  const [mode, setMode] = useState<NotifyMode>(readMode);
  const knownIds = useRef<Set<string> | null>(null);
  const modeRef = useRef(mode);
  const tRef = useRef(t);
  // Navigation callbacks for browser-notification clicks, kept fresh.
  const navRef = useRef({ onOpenTask, onOpenApprovals, onOpenDevices });
  useEffect(() => {
    modeRef.current = mode;
    tRef.current = t;
    navRef.current = { onOpenTask, onOpenApprovals, onOpenDevices };
  }, [mode, t, onOpenTask, onOpenApprovals, onOpenDevices]);

  const navigate = useCallback((n: AppNotification) => {
    if (n.kind === 'task_approval' || n.kind === 'task_needs_verification') {
      navRef.current.onOpenApprovals();
    } else if (n.taskId) {
      navRef.current.onOpenTask(n.taskId);
    } else {
      navRef.current.onOpenDevices();
    }
  }, []);

  const fireBrowserNotification = useCallback(
    (n: AppNotification) => {
      if (permissionState() !== 'granted') return;
      if (modeRef.current === 'off') return;
      if (modeRef.current === 'hidden' && !document.hidden) return;
      try {
        const notice = new Notification(headline(tRef.current, n), {
          body: n.kind.startsWith('host') ? '' : [n.employeeName, n.detail].filter(Boolean).join(' · '),
          tag: n.id,
        });
        notice.onclick = () => {
          window.focus();
          notice.close();
          void markNotificationRead(n.id).catch(() => undefined);
          navigate(n);
        };
      } catch {
        // Some mobile browsers expose Notification but require a
        // service worker to construct one: say so honestly instead
        // of pretending pop-ups are on.
        setPermission('unsupported');
      }
    },
    [navigate],
  );

  const refresh = useCallback(async () => {
    try {
      const list = await fetchNotifications();
      if (knownIds.current === null) {
        // First load: existing unread is history, not a pop-up storm.
        knownIds.current = new Set(list.notifications.map((n) => n.id));
      } else {
        for (const n of list.notifications) {
          if (!knownIds.current.has(n.id)) {
            knownIds.current.add(n.id);
            if (!n.readAt) fireBrowserNotification(n);
          }
        }
      }
      setItems(list.notifications);
      setUnread(list.unread);
    } catch {
      /* bell keeps its last known state; next push/poll retries */
    }
  }, [fireBrowserNotification]);

  useEffect(() => {
    // Fetch on mount and whenever pushed task state changes.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
  }, [refresh, refreshKey]);

  // Fallback while the WebSocket is down, and a catch-up when the
  // boss returns to the tab (host events have no state push).
  useEffect(() => {
    const timer = setInterval(() => void refresh(), 20_000);
    const onVisible = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refresh]);

  useEffect(() => {
    if (!open) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, refresh]);

  const openItem = (n: AppNotification) => {
    setOpen(false);
    if (!n.readAt) {
      setItems((prev) =>
        prev.map((item) => (item.id === n.id ? { ...item, readAt: new Date().toISOString() } : item)),
      );
      setUnread((count) => Math.max(0, count - 1));
      void markNotificationRead(n.id)
        .then((list) => {
          setItems(list.notifications);
          setUnread(list.unread);
        })
        .catch(() => void refresh());
    }
    navigate(n);
  };

  const markAll = () => {
    void markAllNotificationsRead()
      .then((list) => {
        setItems(list.notifications);
        setUnread(list.unread);
      })
      .catch(() => void refresh());
  };

  const enableBrowser = async () => {
    if (permissionState() === 'unsupported') return;
    try {
      const result = await Notification.requestPermission();
      setPermission(result);
    } catch {
      setPermission(permissionState());
    }
  };

  const changeMode = (next: NotifyMode) => {
    setMode(next);
    try {
      localStorage.setItem(MODE_KEY, next);
    } catch {
      /* private mode: the choice still holds for this page */
    }
  };

  const timeLabel = (iso: string) =>
    new Date(iso).toLocaleString(locale === 'zh-TW' ? 'zh-TW' : 'en', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });

  return (
    <>
      <button
        type="button"
        className="ghost notif-bell"
        aria-label={unread > 0 ? `${t.notifTitle} · ${t.notifUnread(unread)}` : t.notifTitle}
        title={t.notifTitle}
        aria-expanded={open}
        onClick={() => {
          // Re-read permission on open: the boss may have changed it
          // in the browser's site settings since the last look.
          setPermission(permissionState());
          setOpen((value) => !value);
        }}
      >
        <BellIcon />
        {unread > 0 && <span className="notif-badge">{unread > 99 ? '99+' : unread}</span>}
      </button>
      {open &&
        createPortal(
          <div className="notif-overlay" onClick={() => setOpen(false)}>
            <section
              className="notif-panel"
              role="dialog"
              aria-modal="true"
              aria-label={t.notifTitle}
              onClick={(event) => event.stopPropagation()}
            >
              <header className="notif-head">
                <h2>
                  <BellIcon /> {t.notifTitle}
                  {unread > 0 && <span className="notif-head-count">{unread}</span>}
                </h2>
                <div className="notif-head-actions">
                  {unread > 0 && (
                    <button type="button" className="ghost small" onClick={markAll}>
                      {t.notifMarkAll}
                    </button>
                  )}
                  <button
                    type="button"
                    className="ghost small"
                    aria-label={t.close}
                    onClick={() => setOpen(false)}
                  >
                    ✕
                  </button>
                </div>
              </header>

              <div className="notif-list">
                {items.length === 0 ? (
                  <p className="notif-empty">{t.notifEmpty}</p>
                ) : (
                  items.map((n) => (
                    <button
                      key={n.id}
                      type="button"
                      className={`notif-item${n.readAt ? ' read' : ' unread'}`}
                      onClick={() => openItem(n)}
                    >
                      <span className={`notif-dot kind-${n.kind}`} aria-hidden="true" />
                      <span className="notif-item-main">
                        <span className="notif-item-title">{headline(t, n)}</span>
                        {!n.kind.startsWith('host') && n.detail && (
                          <span className="notif-item-detail">{n.detail}</span>
                        )}
                        <span className="notif-item-meta">
                          {[n.employeeName, timeLabel(n.at)].filter(Boolean).join(' · ')}
                        </span>
                      </span>
                      {!n.readAt && <span className="notif-unread-dot" aria-hidden="true" />}
                    </button>
                  ))
                )}
              </div>

              <footer className="notif-browser">
                <h3>{t.notifBrowserTitle}</h3>
                <p>{t.notifBrowserBody}</p>
                {permission === 'unsupported' && <p className="notif-state">{t.notifBrowserUnsupported}</p>}
                {permission === 'denied' && <p className="notif-state">{t.notifBrowserDenied}</p>}
                {permission === 'default' && (
                  <button type="button" className="primary small" onClick={() => void enableBrowser()}>
                    {t.notifBrowserEnable}
                  </button>
                )}
                {permission === 'granted' && (
                  <>
                    <p className="notif-state">{t.notifBrowserGranted}</p>
                    <label className="notif-mode">
                      <span>{t.notifModeLabel}</span>
                      <select value={mode} onChange={(event) => changeMode(event.target.value as NotifyMode)}>
                        <option value="hidden">{t.notifModeHidden}</option>
                        <option value="always">{t.notifModeAlways}</option>
                        <option value="off">{t.notifModeOff}</option>
                      </select>
                    </label>
                  </>
                )}
              </footer>
            </section>
          </div>,
          document.body,
        )}
    </>
  );
}
