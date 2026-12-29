import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppNotification, NotificationKind, NotificationList } from '../shared/notifications.js';
import type { OfficeState, Task, TaskStatus } from '../shared/types.js';

/**
 * Server-side notification generation + persistence, in MAIN.
 * Task events come from main's own task state transitions.
 * (Pre-Paseo host/daemon notification kinds are filtered out on
 * load; they named a retired remote-host feature.)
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

/** One task may ask for many things in a row: the bell rings once in this time. */
const WAITING_AGAIN_MS = 5 * 60_000;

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
  private baselined = false;
  /** Tasks whose AI waits for the person, and when the bell last said so. */
  private waiting = new Set<string>();
  private toldWaiting = new Map<string, number>();

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, 'notifications.json');
    this.existed = existsSync(this.file);
    this.data = {
      version: 1,
      notifications: [],
      seenKeys: [],
      lastObservedAt: new Date(0).toISOString(),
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
    created.push(...this.nowWaiting(state, employeeName, now));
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
    if (first || candidates.length > 0 || created.length > 0) this.save();
    return created;
  }

  /**
   * Work that began to wait for the person since the last look. It is
   * not a status, and it is over in a moment or it stops the task until
   * someone looks, so it is told but never replayed.
   */
  private nowWaiting(state: OfficeState, names: Map<string, string>, now: Date): AppNotification[] {
    const out: AppNotification[] = [];
    const waiting = state.tasks.filter((t) => t.status === 'running' && t.waitingFor !== undefined);
    for (const task of waiting) {
      if (this.waiting.has(task.id)) continue;
      if (now.getTime() - (this.toldWaiting.get(task.id) ?? 0) < WAITING_AGAIN_MS) continue;
      this.toldWaiting.set(task.id, now.getTime());
      out.push({
        id: `ntf-${randomUUID()}`,
        kind: 'task_waiting',
        taskId: task.id,
        taskTitle: task.title.slice(0, 200),
        employeeName: names.get(task.employeeId) ?? '',
        detail: (task.waitingFor ?? '').split('\n')[0].slice(0, 240),
        at: now.toISOString(),
        readAt: null,
      });
    }
    this.waiting = new Set(waiting.map((t) => t.id));
    const running = new Set(state.tasks.filter((t) => t.status === 'running').map((t) => t.id));
    for (const id of this.toldWaiting.keys()) if (!running.has(id)) this.toldWaiting.delete(id);
    return out;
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

const KNOWN_KINDS = new Set<string>([
  'task_done',
  'task_approval',
  'task_error',
  'task_needs_verification',
  'task_needs_attention',
  'task_waiting',
]);

function isNotification(value: unknown): value is AppNotification {
  if (!value || typeof value !== 'object') return false;
  const n = value as Record<string, unknown>;
  return (
    typeof n.id === 'string' &&
    typeof n.kind === 'string' &&
    KNOWN_KINDS.has(n.kind) &&
    (typeof n.taskId === 'string' || n.taskId === null) &&
    typeof n.taskTitle === 'string' &&
    typeof n.at === 'string'
  );
}
