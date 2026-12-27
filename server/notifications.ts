import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppNotification, NotificationKind, NotificationList } from '../shared/notifications.js';
import type { OfficeState, Task, TaskStatus } from '../shared/types.js';

/**
 * Server-side notification generation + persistence.
 *
 * Division of labour (main vs quarterd): this lives in MAIN. Task
 * events come from main's own task state transitions; quarterd host
 * events come from main's quarterd manager (server/quarterdHost.ts) —
 * its audit actions for registered/local-only (started/stopped) and
 * its status() for online/offline. quarterd itself (the tunnel
 * client / remote side) generates no notifications; it only reports
 * state and audit lines to main, exactly as it already did.
 *
 * Generation is transition-based, never a status scan that replays:
 * observe() is called on every persisted mutation (store.onSave) and
 * compares each task's status with the previous observation, so a
 * finished task whose updatedAt is later bumped (department edits pin
 * confidential history, org moves) does not notify twice. A persisted
 * dedupe-key set plus a last-observed timestamp cover restart/replay:
 * state re-observed after a restart produces nothing new, while a
 * task that changed while the app was closed (running -> interrupted
 * on load) still notifies once. First install baselines silently —
 * history the boss already lived through is not "new".
 *
 * Bounded: newest 200 notifications, 2,000 dedupe keys, one small
 * JSON file beside state.json (0600, atomic tmp+rename).
 */

export const MAX_NOTIFICATIONS = 200;
const MAX_SEEN_KEYS = 2000;
/**
 * More than this many previously-unseen finished tasks appearing in a
 * single observation is an import/restore/company switch, not work
 * completing: baseline them silently instead of flooding the bell.
 * Real completions arrive one save at a time (observe runs per save).
 */
const BURST_BASELINE = 20;

const KIND_BY_STATUS: Partial<Record<TaskStatus, NotificationKind>> = {
  done: 'task_done',
  awaiting_approval: 'task_approval',
  failed: 'task_error',
  interrupted: 'task_error',
  needs_verification: 'task_needs_verification',
  needs_attention: 'task_needs_attention',
};

interface Persisted {
  version: 1;
  notifications: AppNotification[];
  seenKeys: string[];
  /** ISO time of the last observation; restart catch-up compares to it. */
  lastObservedAt: string;
  /** Last quarterd host state main saw, so restarts do not re-notify. */
  quarterd: { mode: string; state: string; serverName: string | null } | null;
  /** Quarterd daemon up/down as last audited (owner Start/Stop). */
  daemonUp: boolean | null;
  /** Remote hosts dialing into this office: name -> online/offline. */
  remoteHosts: Record<string, string>;
}

export interface QuarterdHostSnapshot {
  mode: string;
  state: string;
  server: { name: string; url: string } | null;
}

function detailFor(task: Task, kind: NotificationKind): string {
  if (kind === 'task_error' || kind === 'task_needs_verification' || kind === 'task_needs_attention') {
    const first = (task.error ?? '').split('\n')[0]?.trim() ?? '';
    return first.slice(0, 240);
  }
  return '';
}

export class Notifications {
  private file: string;
  private data: Persisted;
  /** False when no file existed: first observation baselines silently. */
  private existed: boolean;
  private prevStatus = new Map<string, TaskStatus>();
  private seenSet = new Set<string>();
  /** First quarterd poll this run, for the boot offline grace below. */
  private firstQuarterdPollAt: number | null = null;
  private sawQuarterdOnline = false;
  private baselined = false;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, 'notifications.json');
    this.existed = existsSync(this.file);
    this.data = {
      version: 1,
      notifications: [],
      seenKeys: [],
      lastObservedAt: new Date(0).toISOString(),
      quarterd: null,
      daemonUp: null,
      remoteHosts: {},
    };
    if (this.existed) {
      try {
        const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<Persisted>;
        if (parsed && typeof parsed === 'object') {
          this.data.notifications = Array.isArray(parsed.notifications)
            ? parsed.notifications.filter(isNotification).slice(0, MAX_NOTIFICATIONS)
            : [];
          this.data.seenKeys = Array.isArray(parsed.seenKeys)
            ? parsed.seenKeys.filter((k): k is string => typeof k === 'string').slice(-MAX_SEEN_KEYS)
            : [];
          if (typeof parsed.lastObservedAt === 'string') {
            this.data.lastObservedAt = parsed.lastObservedAt;
          }
          if (typeof parsed.daemonUp === 'boolean') this.data.daemonUp = parsed.daemonUp;
          if (parsed.remoteHosts && typeof parsed.remoteHosts === 'object') {
            for (const [name, hostState] of Object.entries(parsed.remoteHosts)) {
              if (typeof hostState === 'string') this.data.remoteHosts[name.slice(0, 120)] = hostState;
            }
          }
          const q = parsed.quarterd;
          if (q && typeof q.mode === 'string' && typeof q.state === 'string') {
            this.data.quarterd = {
              mode: q.mode,
              state: q.state,
              serverName: typeof q.serverName === 'string' ? q.serverName : null,
            };
          }
        }
      } catch {
        // A corrupt notifications file must never block the office:
        // start fresh (baselined, so no flood) and overwrite on save.
        this.existed = false;
      }
    }
    this.seenSet = new Set(this.data.seenKeys);
  }

  list(): NotificationList {
    return {
      notifications: this.data.notifications,
      unread: this.data.notifications.filter((n) => !n.readAt).length,
    };
  }

  markRead(id: string): boolean {
    const found = this.data.notifications.find((n) => n.id === id);
    if (!found) return false;
    if (!found.readAt) {
      found.readAt = new Date().toISOString();
      this.save();
    }
    return true;
  }

  markAllRead(): void {
    const now = new Date().toISOString();
    let changed = false;
    for (const n of this.data.notifications) {
      if (!n.readAt) {
        n.readAt = now;
        changed = true;
      }
    }
    if (changed) this.save();
  }

  /**
   * Observe the company state after a mutation (and once at startup).
   * Returns the notifications created by this observation.
   */
  observe(state: OfficeState, now = new Date()): AppNotification[] {
    const employeeName = new Map(state.employees.map((e) => [e.id, e.name]));
    const pendingApproval = new Map(
      state.approvals.filter((a) => a.status === 'pending').map((a) => [a.taskId, a.id]),
    );
    const first = !this.baselined;
    const candidates: { task: Task; kind: NotificationKind; key: string }[] = [];

    for (const task of state.tasks) {
      const kind = KIND_BY_STATUS[task.status];
      const prev = this.prevStatus.get(task.id);
      if (!kind) continue;
      // Cheap exits before keyFor: its content hash walks the full
      // draft/result/error text, and observe() runs on every save —
      // hashing every finished task each time measured ~13 ms per
      // save at 500 long results, for tasks that cannot be news.
      if (first) {
        // Startup: only a task that changed while the app was closed
        // (updated after our last observation, e.g. interrupted on
        // load) is news; everything older is history. First install
        // (no file) baselines everything silently.
        if (!this.existed || task.updatedAt <= this.data.lastObservedAt) continue;
      } else if (prev === task.status) {
        continue; // same status as last save: an updatedAt bump, not an event
      } else if (prev === undefined && task.updatedAt <= this.data.lastObservedAt) {
        continue; // appeared already-finished with an old timestamp: import/restore
      }
      const key = this.keyFor(task, kind, pendingApproval.get(task.id));
      if (this.seenSet.has(key)) continue;
      candidates.push({ task, kind, key });
    }

    const created: AppNotification[] = [];
    if (candidates.length > BURST_BASELINE) {
      // Import/restore burst: remember the keys, notify none.
      for (const c of candidates) this.remember(c.key);
    } else {
      for (const { task, kind, key } of candidates) {
        this.remember(key);
        created.push({
          id: `ntf-${randomUUID()}`,
          kind,
          taskId: task.id,
          taskTitle: task.title.slice(0, 200),
          employeeName: employeeName.get(task.employeeId) ?? '',
          detail: detailFor(task, kind),
          at: now.toISOString(),
          readAt: null,
        });
      }
    }

    // Seed every current notifiable task's key on the baseline pass so
    // a later updatedAt bump can never look like a fresh event, then
    // track statuses for transition detection (pruned to live tasks).
    if (first) {
      for (const task of state.tasks) {
        const kind = KIND_BY_STATUS[task.status];
        if (kind) this.remember(this.keyFor(task, kind, pendingApproval.get(task.id)));
      }
    }
    this.prevStatus = new Map(state.tasks.map((t) => [t.id, t.status]));
    this.baselined = true;
    this.data.lastObservedAt = now.toISOString();
    if (created.length > 0) {
      this.data.notifications = [...created.reverse(), ...this.data.notifications].slice(
        0,
        MAX_NOTIFICATIONS,
      );
    }
    // Persist only when something durable changed (baseline keys, a
    // burst baseline, or new notifications): observe runs on every
    // state save, and rewriting this file each time is pure churn.
    // The persisted lastObservedAt may lag the in-memory one; that
    // only widens restart catch-up to tasks whose keys are not yet
    // remembered, which the dedupe set already excludes.
    if (first || candidates.length > 0) this.save();
    return created;
  }

  /**
   * Quarterd host state from main's manager (polled; the tunnel
   * client emits no online/offline event of its own). Only real
   * transitions notify, and the last state persists so a main
   * restart that finds the host still offline stays quiet, while
   * one that finds it newly offline (or back online) says so once.
   */
  observeQuarterd(status: QuarterdHostSnapshot, now = new Date()): AppNotification[] {
    if (this.firstQuarterdPollAt === null) this.firstQuarterdPollAt = now.getTime();
    if (status.state === 'online') this.sawQuarterdOnline = true;
    const prev = this.data.quarterd;
    // Boot grace: main's manager reports 'offline' until the daemon
    // it just spawned connects, so an offline reading in the first
    // minute — before any online this run — is not yet news. Keep
    // the persisted state; if it is still offline after the grace,
    // the transition notifies then, exactly once.
    if (
      status.mode === 'remote' &&
      status.state === 'offline' &&
      prev?.state === 'online' &&
      !this.sawQuarterdOnline &&
      now.getTime() - this.firstQuarterdPollAt < 60_000
    ) {
      return [];
    }
    const next = {
      mode: status.mode,
      state: status.state,
      serverName: status.server?.name ?? null,
    };
    // 'connecting' is transient (every main restart passes through
    // it): keep the last stable online/offline for comparison, so a
    // restart that reconnects does not re-notify "online", while one
    // that then fails still notifies "offline" exactly once.
    if (next.state === 'connecting') {
      next.state = prev?.state === 'online' || prev?.state === 'offline' ? prev.state : 'connecting';
    }
    if (prev && prev.mode === next.mode && prev.state === next.state && prev.serverName === next.serverName) {
      return [];
    }
    this.data.quarterd = next;
    const created: AppNotification[] = [];
    // Local-only is the quiet default: entering it is reported by the
    // audit path (host_stopped), never as "offline" here.
    if (next.mode === 'remote') {
      if (next.state === 'online' && prev?.state !== 'online') {
        // Skip the very first sighting mid-connect at install time
        // only when we have never seen quarterd at all AND it is
        // already online — that is pre-existing history, not news.
        if (prev !== null || this.existed) {
          created.push(this.hostNotification('host_online', next.serverName, now));
        }
      } else if (
        next.state === 'offline' &&
        prev !== null &&
        prev.mode === 'remote' &&
        prev.state !== 'offline'
      ) {
        created.push(this.hostNotification('host_offline', next.serverName, now));
      }
    }
    if (created.length > 0) {
      this.data.notifications = [...created, ...this.data.notifications].slice(0, MAX_NOTIFICATIONS);
    }
    this.save();
    return created;
  }

  /**
   * Quarterd audit actions from main's manager: registered = the
   * host started serving a named remote server; local-only = it
   * stopped. Deduped against the persisted host state so replaying
   * the same registration does not notify twice.
   */
  observeQuarterdAudit(action: string, detail: string, now = new Date()): AppNotification[] {
    if (action === 'quarterd.registered') {
      const serverName = /remote server "([^"]+)"/.exec(detail)?.[1] ?? null;
      const prev = this.data.quarterd;
      if (prev?.mode === 'remote' && prev.serverName === serverName && prev.state !== 'local-only') {
        return [];
      }
      this.data.quarterd = {
        mode: 'remote',
        state: prev?.mode === 'remote' ? prev.state : 'connecting',
        serverName,
      };
      return this.pushHost('host_started', serverName, now);
    }
    if (action === 'quarterd.local-only') {
      const prev = this.data.quarterd;
      // The manager also audits local-only when it was already
      // local-only; only a real stop (was serving a server) notifies.
      const wasRemote = prev?.mode === 'remote' || /was disconnected/.test(detail);
      this.data.quarterd = { mode: 'local-only', state: 'local-only', serverName: null };
      if (!wasRemote) {
        this.save();
        return [];
      }
      const serverName = /Remote server "([^"]+)"/.exec(detail)?.[1] ?? prev?.serverName ?? null;
      return this.pushHost('host_stopped', serverName, now);
    }
    // Owner pressed Start/Stop for the quarterd daemon itself
    // (main's manager audits started; the daemon audits stopped).
    if (action === 'quarterd.started') {
      if (this.data.daemonUp === true) return [];
      this.data.daemonUp = true;
      return this.pushHost('daemon_started', null, now);
    }
    if (action === 'quarterd.stopped') {
      if (this.data.daemonUp === false) return [];
      this.data.daemonUp = false;
      return this.pushHost('daemon_stopped', null, now);
    }
    // A remote host's quarterd dialing into THIS office (main as the
    // remote server): online/offline per host name, deduped so a
    // reconnect flap that repeats the same state stays quiet.
    if (action === 'remote-host.online' || action === 'remote-host.offline') {
      const name = /Remote host "([^"]+)"/.exec(detail)?.[1] ?? null;
      const hostState = action === 'remote-host.online' ? 'online' : 'offline';
      const key = name ?? '';
      if (this.data.remoteHosts[key] === hostState) return [];
      this.data.remoteHosts[key] = hostState;
      const names = Object.keys(this.data.remoteHosts);
      if (names.length > 50) {
        for (const stale of names.slice(0, names.length - 50)) delete this.data.remoteHosts[stale];
      }
      return this.pushHost(hostState === 'online' ? 'host_online' : 'host_offline', name, now);
    }
    return [];
  }

  private pushHost(
    kind:
      'host_started' | 'host_stopped' | 'daemon_started' | 'daemon_stopped' | 'host_online' | 'host_offline',
    serverName: string | null,
    now: Date,
  ): AppNotification[] {
    const created = [this.hostNotification(kind, serverName, now)];
    this.data.notifications = [...created, ...this.data.notifications].slice(0, MAX_NOTIFICATIONS);
    this.save();
    return created;
  }

  private hostNotification(kind: NotificationKind, serverName: string | null, now: Date): AppNotification {
    return {
      id: `ntf-${randomUUID()}`,
      kind,
      taskId: null,
      taskTitle: '',
      employeeName: '',
      detail: (serverName ?? '').slice(0, 120),
      at: now.toISOString(),
      readAt: null,
    };
  }

  private keyFor(task: Task, kind: NotificationKind, approvalId: string | undefined): string {
    if (kind === 'task_approval' && approvalId) return `approval:${approvalId}`;
    // updatedAt distinguishes a re-run of the same task; the content
    // hash distinguishes two finishes inside the same millisecond.
    const hash = createHash('sha256')
      .update(`${task.result ?? ''}\n${task.error ?? ''}\n${task.draft ?? ''}`)
      .digest('hex')
      .slice(0, 12);
    return `${kind}:${task.id}:${task.updatedAt}:${hash}`;
  }

  private remember(key: string): void {
    if (this.seenSet.has(key)) return;
    this.seenSet.add(key);
    this.data.seenKeys.push(key);
    if (this.data.seenKeys.length > MAX_SEEN_KEYS) {
      this.data.seenKeys = this.data.seenKeys.slice(-MAX_SEEN_KEYS);
      this.seenSet = new Set(this.data.seenKeys);
    }
  }

  private save(): void {
    try {
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(this.data)}\n`, { mode: 0o600 });
      renameSync(tmp, this.file);
      try {
        chmodSync(this.file, 0o600);
      } catch {
        /* Windows: POSIX modes unsupported; file is still local-only. */
      }
    } catch (err) {
      // Notifications must never break a task mutation: keep the
      // in-memory list and say so in the server log.
      console.error(
        `Agent Quarter could not save notifications: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

function isNotification(value: unknown): value is AppNotification {
  if (!value || typeof value !== 'object') return false;
  const n = value as Record<string, unknown>;
  return (
    typeof n.id === 'string' &&
    typeof n.kind === 'string' &&
    (typeof n.taskId === 'string' || n.taskId === null) &&
    typeof n.taskTitle === 'string' &&
    typeof n.at === 'string'
  );
}

/**
 * Poll main's quarterd manager for online/offline transitions (the
 * tunnel client has no event emitter for them). 5s is far below
 * reconnect backoff noise and costs one in-memory status read.
 */
export function watchQuarterdHost(
  notifications: Notifications,
  status: () => QuarterdHostSnapshot,
  intervalMs = 5_000,
): ReturnType<typeof setInterval> {
  const tick = () => {
    try {
      notifications.observeQuarterd(status());
    } catch {
      /* a status read must never take the office down */
    }
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return timer;
}
